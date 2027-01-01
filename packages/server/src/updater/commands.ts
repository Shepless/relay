// How `relay-docker` runs Docker: one function, swapped for a script in tests. Only `node:*` modules may be imported here.
import { spawn } from 'node:child_process';

interface CommandResult {
  readonly code: number;
  readonly output: string;
}

/**
 * Runs `cmd args` with a time limit and `extraEnv` added to the runner's environment; resolves with its exit code and
 * combined output, never rejecting on a non-zero exit.
 */
export type RunCommand = (cmd: string, args: readonly string[], timeoutMs: number, extraEnv?: Readonly<Record<string, string>>) => Promise<CommandResult>;

/** The most output a command hands back: the end of a longer one, never a reason to stop it. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** How long a cancelled or timed-out command has between `SIGTERM` and `SIGKILL`. */
const KILL_GRACE_MS = 10_000;

/**
 * Signals a detached child's whole process group (it leads one), so `npm` or `docker` helpers die with it; relay-docker
 * imports `node:*` only, so this cannot be `signalProcessGroup` from `@relay-v3/storage`. With `fallback` it signals the
 * child alone when the group is gone; the final reap passes `false` because the leader is already reaped and its PID may be reused.
 */
function signalGroup(pid: number, signal: NodeJS.Signals, fallback = true): void {
  try {
    process.kill(-pid, signal);
  } catch {
    if (!fallback) return;
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

/** How long a command ran for, as the owner reads it. */
function duration(ms: number): string {
  const [count, unit] = ms >= 60_000 ? [Math.round(ms / 60_000), 'minute'] : [Math.max(1, Math.round(ms / 1_000)), 'second'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** What a command that outran its limit says: the one wording `dockerTrouble` reads back. */
export const tookTooLong = (what: string, ms: number): string => `${what} took more than ${duration(ms)}, so Relay stopped waiting`;

const UNREACHABLE = /cannot connect to the docker daemon|failed to connect to the docker api|error during connect|connect to the docker daemon socket|docker daemon is not running|spawn docker ENOENT/i;

/** What Docker's own output says went wrong, when it is one of the two things the owner can act on. */
export function dockerTrouble(output: string): { readonly kind: 'unreachable' } | { readonly kind: 'timeout'; readonly waited: string } | null {
  const waited = /docker took more than (\d+ (?:minute|second)s?)/i.exec(output)?.[1];
  if (waited !== undefined) return { kind: 'timeout', waited };
  return UNREACHABLE.test(output) ? { kind: 'unreachable' } : null;
}

/**
 * Runs commands with exactly `env` (plus each call's `extraEnv`) as their environment, each in its own process group:
 * past its timeout the group gets `SIGTERM`, then `SIGKILL` after a grace period, so no grandchild outlives the call.
 */
export function commandRunner(env: NodeJS.ProcessEnv, graceMs: number = KILL_GRACE_MS): RunCommand {
  return (cmd, args, timeoutMs, extraEnv) =>
    new Promise((resolve) => {
      // `execFile` drops `detached`, so the group leader is made with `spawn`.
      const child = spawn(cmd, [...args], { env: { ...env, ...extraEnv }, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const tail = rollingTail(MAX_OUTPUT);
      let size = 0;
      let timedOut = false;
      let killer: NodeJS.Timeout | undefined;
      const stop = (): void => {
        if (child.pid === undefined || killer) return;
        const pid = child.pid;
        signalGroup(pid, 'SIGTERM');
        killer = setTimeout(() => signalGroup(pid, 'SIGKILL'), graceMs);
        killer.unref();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      timer.unref();
      const collect = (chunk: Buffer): void => {
        size += chunk.length;
        tail.push(chunk);
      };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      let settled = false;
      const finish = (code: number, note: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killer);
        if (child.pid !== undefined && timedOut) signalGroup(child.pid, 'SIGKILL', false); // reap anything that outlived the leader
        const cut = size > MAX_OUTPUT ? '[earlier output left out]\n' : '';
        resolve({ code, output: `${cut}${tail.text()}${note}` });
      };
      child.once('error', (error) => finish(1, error.message));
      child.once('close', (code, signal) => {
        const why = timedOut ? tookTooLong(cmd, timeoutMs) : signal ? `${cmd} stopped by ${signal}` : '';
        finish(timedOut ? 1 : (code ?? 1), why); // a command that trapped SIGTERM and exited 0 still failed
      });
    });
}

/** Runs commands with this process's own environment. */
export const runCommand: RunCommand = commandRunner(process.env);

/** Runs a command that must succeed: its trimmed output, or an error naming the command and what it said. */
export async function must(run: RunCommand, cmd: string, args: readonly string[], timeoutMs: number, extraEnv?: Readonly<Record<string, string>>): Promise<string> {
  const { code, output } = await run(cmd, args, timeoutMs, extraEnv);
  if (code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed (${code}): ${output.trim().slice(-500)}`);
  return output.trim();
}

/** How much of a streamed command's output is kept: its last 8 KB. */
export const TAIL_BYTES = 8 * 1024;

/** A running command: its outcome, its output so far (the rolling tail), and a way to stop it. */
export interface SpawnedCommand {
  readonly done: Promise<CommandResult & { readonly cancelled: boolean; readonly timedOut: boolean }>;
  tail(): string;
  /** Sends `SIGTERM` to its whole process group, then `SIGKILL` if it has not exited after a grace period. */
  cancel(): void;
}

/** How a streamed command is started. */
interface SpawnOptions {
  readonly timeoutMs: number;
  /** Added to the runner's environment. */
  readonly extraEnv?: Readonly<Record<string, string>>;
  /** Variables of the runner's own environment this command must not see (applied before `extraEnv`). */
  readonly omitEnv?: readonly string[];
  /** The directory the command runs in; the runner's own by default. */
  readonly cwd?: string;
}

/** Starts `cmd args` (never through a shell, unless `cmd` is one) in its own process group. */
export type SpawnCommand = (cmd: string, args: readonly string[], options: SpawnOptions) => SpawnedCommand;

/** Trims `buf` to at most its last `limit` bytes without cutting into the middle of a UTF-8 character. */
export function trimTailBytes(buf: Buffer, limit: number = TAIL_BYTES): Buffer {
  if (buf.length <= limit) return buf;
  let start = buf.length - limit;
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start);
}

/** A byte buffer that keeps only its last `limit` bytes. */
export function rollingTail(limit: number = TAIL_BYTES): { push(chunk: Buffer): void; text(): string } {
  // Whole chunks, joined only when read, so a chunk costs the same however much is kept.
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      const part = chunk.length > limit ? Buffer.from(chunk.subarray(chunk.length - limit - 1)) : chunk;
      chunks.push(part);
      size += part.length;
      while (size - (chunks[0]?.length ?? 0) > limit) size -= chunks.shift()!.length;
    },
    text: () => trimTailBytes(Buffer.concat(chunks), limit).toString('utf8'),
  };
}

/**
 * Streams commands with exactly `env` (less each call's `omitEnv`, plus its `extraEnv`) as their environment, each in
 * its own process group: a cancel or timeout signals the group, so a shell's subprocesses die with it.
 */
export function commandSpawner(env: NodeJS.ProcessEnv, graceMs: number = KILL_GRACE_MS): SpawnCommand {
  return (cmd, args, { timeoutMs, extraEnv, omitEnv = [], cwd }) => {
    const tail = rollingTail();
    const childEnv = { ...env };
    for (const name of omitEnv) delete childEnv[name];
    const child = spawn(cmd, [...args], { env: { ...childEnv, ...extraEnv }, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'], ...(cwd === undefined ? {} : { cwd }) });
    let cancelled = false;
    let timedOut = false;
    let killer: NodeJS.Timeout | undefined;
    let settled = false;
    // Gated on `close`, not the leader's exit: a grandchild can hold the pipes open after the leader is gone, and the
    // group must still be signalled then. A reaped leader's PID may be reused, so it is only signalled directly while alive.
    const stop = (): void => {
      if (child.pid === undefined || settled || killer) return;
      const pid = child.pid;
      signalGroup(pid, 'SIGTERM', child.exitCode === null && child.signalCode === null);
      killer = setTimeout(() => signalGroup(pid, 'SIGKILL', child.exitCode === null && child.signalCode === null), graceMs);
      killer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => tail.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => tail.push(chunk));
    const done = new Promise<CommandResult & { cancelled: boolean; timedOut: boolean }>((resolve) => {
      const finish = (code: number, note: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killer);
        if (child.pid !== undefined && (timedOut || cancelled)) signalGroup(child.pid, 'SIGKILL', false); // reap anything that outlived the leader
        if (note !== '') tail.push(Buffer.from(note));
        resolve({ code, output: tail.text(), cancelled, timedOut });
      };
      child.once('error', (error) => finish(127, `${error.message}\n`));
      child.once('close', (code, signal) => finish(code ?? 1, signal ? `${cmd} stopped by ${signal}\n` : ''));
    });
    return {
      done,
      tail: () => tail.text(),
      cancel: () => {
        cancelled = true;
        stop();
      },
    };
  };
}
