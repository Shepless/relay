import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SandboxCapability } from '@relay-v3/contract';
import { effectivePolicy, realSandboxHost, sandboxCommand, type SandboxHost } from './launcher';

const PROBE_TIMEOUT_MS = 5000;
/** Landlock ABI 3 added the right to truncate files; on ABI 2 a boxed job can still empty a file it can only read. */
const FULL_ABI = 3;

/** How a boxed command ends: its exit code, or null when it could not start or was killed at the time limit. */
export type BoxRun = (file: string, args: readonly string[], env: Readonly<Record<string, string>>, timeoutMs: number) => Promise<number | null>;

const execBoxed: BoxRun = (file, args, env, timeoutMs) => new Promise((done) => {
  execFile(file, [...args], { env, timeout: timeoutMs, killSignal: 'SIGKILL' }, (error) => {
    done(!error ? 0 : typeof error.code === 'number' ? error.code : null);
  });
});

interface SandboxProbeEnv {
  readonly host?: SandboxHost;
  readonly run?: BoxRun;
  /** Where the throwaway folder goes: not a temp folder, because those are always writable and would prove nothing. */
  readonly home?: string;
  readonly timeoutMs?: number;
}

const unavailable = (problem: string): SandboxCapability => ({ level: 'unavailable', problem });

// Exit codes say which promise broke: 11 the allowed folder was not writable, 12 the protected one was readable, 13 writable.
const CHECK = 'echo ok > "$1/allowed/o" || exit 11; cat "$1/protected/secret" >/dev/null 2>&1 && exit 12; (echo x > "$1/protected/g") 2>/dev/null && exit 13; exit 0';
const VERDICTS: Readonly<Record<number, string>> = {
  11: 'The safety box blocked even the folder a job may write to, so jobs could not work inside it.',
  12: 'The safety box did not hide a protected folder from a job.',
  13: 'The safety box let a job write into a protected folder.',
};

async function enforced(root: string, host: SandboxHost, run: BoxRun, timeoutMs: number): Promise<string | null> {
  await mkdir(join(root, 'allowed'));
  await mkdir(join(root, 'protected'));
  await writeFile(join(root, 'protected', 'secret'), 's');
  const policy = effectivePolicy({ protect: [root], read: [], write: [join(root, 'allowed')] }, host);
  const command = sandboxCommand(policy, '/bin/sh', ['-c', CHECK, 'sh', root], { PATH: '/usr/bin:/bin' }, host);
  if (command === null) return 'This computer has no way to start the safety box.';
  const code = await run(command.file, command.args, command.env, timeoutMs);
  if (code === null) return 'The safety box check did not finish in time.';
  if (code !== 0) return VERDICTS[code] ?? 'The safety box could not start a job on this computer.';
  const written = await readFile(join(root, 'allowed', 'o'), 'utf8').catch(() => '');
  return written === 'ok\n' ? null : VERDICTS[11] ?? null;
}

function unsupportedReason(host: SandboxHost): string | null {
  if (host.platform === 'darwin') return host.systemBinary('sandbox-exec') === null ? 'This Mac has no sandbox-exec, which the safety box needs.' : null;
  if (host.platform !== 'linux') return 'The safety box is only available on Linux and macOS.';
  const perl = host.systemBinary('perl');
  if (perl === null) return 'The safety box needs Perl, which is not installed here.';
  const abi = host.landlockAbi(perl);
  return abi >= 2 ? null : 'This Linux kernel is too old to enforce the safety box (it needs Landlock, kernel 5.19 or newer, switched on).';
}

function availableOn(host: SandboxHost): SandboxCapability {
  if (host.platform === 'darwin') return { level: 'available', mechanism: 'seatbelt' };
  const perl = host.systemBinary('perl');
  const older = perl !== null && host.landlockAbi(perl) < FULL_ABI;
  return { level: 'available', mechanism: 'landlock', ...(older ? { note: 'This Linux kernel is a little old: a job that can only read a file could still empty it. Everything else is enforced.' } : {}) };
}

/**
 * Whether this machine can really enforce the safety box: a throwaway boxed job must write where it is allowed and be
 * refused a protected folder. Always `available` or `unavailable`; the folder is removed on every outcome.
 */
export async function probeSandbox({ host = realSandboxHost, run = execBoxed, home = homedir(), timeoutMs = PROBE_TIMEOUT_MS }: SandboxProbeEnv = {}): Promise<SandboxCapability> {
  const early = unsupportedReason(host);
  if (early !== null) return unavailable(early);
  let made: string | null = null;
  try {
    made = await mkdtemp(join(home, '.relay-sandbox-probe-'));
    const root = await realpath(made);
    const failure = await enforced(root, host, run, timeoutMs);
    if (failure !== null) return unavailable(failure);
  } catch (error) {
    return unavailable(`The safety box check could not run here: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
  } finally {
    if (made !== null) await rm(made, { recursive: true, force: true, maxRetries: 3 });
  }
  return availableOn(host);
}
