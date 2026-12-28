import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SandboxCapability } from '@relay-v3/contract';
import { effectivePolicy, LANDLOCK_PL, realSandboxHost, sandboxCommand, type SandboxHost } from './launcher';

const PROBE_TIMEOUT_MS = 5000;
/** Landlock ABI 3 added the right to truncate files; on ABI 2 a boxed job can still empty a file it can only read. */
const FULL_ABI = 3;
const MIN_ABI = 2;
/** Only a short answer (the ABI number) is ever read back. */
const MAX_STDOUT = 64;

/** How a command ends: its exit code, or null when it could not start or was killed at the time limit; and the start of what it printed. */
interface RunResult { readonly code: number | null; readonly stdout: string }
export type BoxRun = (file: string, args: readonly string[], env: Readonly<Record<string, string>>, timeoutMs: number) => Promise<RunResult>;

/** Runs a command to its end or kills it at `timeoutMs`, never blocking the event loop; `spawnChild` is swapped only in tests. */
export const boundedRun = (spawnChild: typeof spawn = spawn): BoxRun => (file, args, env, timeoutMs) => new Promise((done) => {
  const child = spawnChild(file, [...args], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  let killed = false;
  const timer = setTimeout(() => {
    killed = true;
    child.kill('SIGKILL');
  }, timeoutMs);
  const finish = (code: number | null): void => {
    clearTimeout(timer);
    child.stdout?.removeAllListeners('data');
    done({ code: killed ? null : code, stdout });
  };
  child.stdout?.on('data', (chunk: Buffer | string) => { stdout = (stdout + String(chunk)).slice(0, MAX_STDOUT); });
  child.once('error', () => finish(null));
  child.once('close', (code: number | null) => finish(code));
});

interface SandboxProbeEnv {
  readonly host?: SandboxHost;
  readonly run?: BoxRun;
  /** Where the throwaway folder goes: not a temp folder, because those are always writable and would prove nothing. */
  readonly home?: string;
  readonly timeoutMs?: number;
}

const unavailable = (problem: string): SandboxCapability => ({ level: 'unavailable', problem });
const LATE = 'The safety box check did not finish in time.';

// Exit codes say which promise broke: 11 the allowed folder was not writable, 12 the protected file was readable, 13 writable.
// Errors go to /dev/null first and on their own, so a failed redirect ends the check instead of passing for a denial. Reading
// and writing use only shell built-ins, so a missing or unrunnable program cannot pass for a denial either: the protected
// file is known to be readable outside the box and ends in a newline, so `read` fails only if the box refused to open it.
const CHECK = 'exec 2>/dev/null || exit 14; echo ok > "$1/allowed/o" || exit 11; (read -r x < "$1/protected/secret") && exit 12; (echo x > "$1/protected/g") && exit 13; exit 0';
const VERDICTS: Readonly<Record<number, string>> = {
  11: 'The safety box blocked even the folder a job may write to, so jobs could not work inside it.',
  12: 'The safety box did not hide a protected folder from a job.',
  13: 'The safety box let a job write into a protected folder.',
};
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** `left` is read just before the boxed job starts, so slow setup can never hand it time past the probe's deadline. */
async function enforced(root: string, host: SandboxHost, run: BoxRun, left: () => number): Promise<string | null> {
  await mkdir(join(root, 'allowed'));
  await mkdir(join(root, 'protected'));
  const secret = join(root, 'protected', 'secret');
  await writeFile(secret, 's\n');
  await readFile(secret);
  const policy = effectivePolicy({ protect: [root], read: [], write: [join(root, 'allowed')] }, host);
  const command = sandboxCommand(policy, '/bin/sh', ['-c', CHECK, 'sh', root], { PATH: '/usr/bin:/bin' }, host);
  if (command === null) return 'This computer has no way to start the safety box.';
  const timeoutMs = left();
  if (timeoutMs === 0) return LATE;
  const { code } = await run(command.file, command.args, command.env, timeoutMs);
  if (code === null) return LATE;
  if (code !== 0) return VERDICTS[code] ?? 'The safety box could not start a job on this computer.';
  if (await exists(join(root, 'protected', 'g'))) return VERDICTS[13] ?? null;
  const written = await readFile(join(root, 'allowed', 'o'), 'utf8').catch(() => '');
  return written === 'ok\n' ? null : VERDICTS[11] ?? null;
}

type Launcher = { readonly abi: number } | { readonly problem: string };

/** Whether this OS has a launcher, and on Linux the kernel's Landlock ABI, asked once and within the probe's budget. */
async function findLauncher(host: SandboxHost, run: BoxRun, timeoutMs: number): Promise<Launcher> {
  if (host.platform === 'darwin') return host.systemBinary('sandbox-exec') === null ? { problem: 'This Mac has no sandbox-exec, which the safety box needs.' } : { abi: 0 };
  if (host.platform !== 'linux') return { problem: 'The safety box is only available on Linux and macOS.' };
  const perl = host.systemBinary('perl');
  if (perl === null) return { problem: 'The safety box needs Perl, which is not installed here.' };
  const { code, stdout } = await run(perl, ['-e', LANDLOCK_PL, '--', '--abi'], {}, timeoutMs);
  if (code === null) return { problem: LATE };
  const abi = code === 0 ? Number(stdout) || 0 : 0;
  return abi >= MIN_ABI ? { abi } : { problem: 'This Linux kernel is too old to enforce the safety box (it needs Landlock, kernel 5.19 or newer, switched on).' };
}

function availableOn(host: SandboxHost, abi: number): SandboxCapability {
  if (host.platform === 'darwin') return { level: 'available', mechanism: 'seatbelt' };
  return { level: 'available', mechanism: 'landlock', ...(abi < FULL_ABI ? { note: 'This Linux kernel is a little old: a job that can only read a file could still empty it. Everything else is enforced.' } : {}) };
}

/**
 * Whether this machine can really enforce the safety box: a throwaway boxed job must write where it is allowed and be
 * refused a protected folder. Always `available` or `unavailable`; the whole check shares one time limit, and the
 * folder is removed on every outcome.
 */
export async function probeSandbox({ host = realSandboxHost, run = boundedRun(), home = homedir(), timeoutMs = PROBE_TIMEOUT_MS }: SandboxProbeEnv = {}): Promise<SandboxCapability> {
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(0, deadline - Date.now());
  const launcher = await findLauncher(host, run, left());
  if ('problem' in launcher) return unavailable(launcher.problem);
  // the launcher asks the host for the ABI again; this answers from the one query above
  const known: SandboxHost = { ...host, landlockAbi: () => launcher.abi };
  let made: string | null = null;
  try {
    made = await mkdtemp(join(home, '.relay-sandbox-probe-'));
    const failure = await enforced(await realpath(made), known, run, left);
    if (failure !== null) return unavailable(failure);
  } catch (error) {
    return unavailable(`The safety box check could not run here: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
  } finally {
    if (made !== null) await rm(made, { recursive: true, force: true, maxRetries: 3 });
  }
  return availableOn(host, launcher.abi);
}
