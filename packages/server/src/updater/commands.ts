// How `relay-updater` runs Docker: one function, swapped for a script in tests. Only `node:*` modules may be imported here.
import { execFile, spawn } from 'node:child_process';

interface CommandResult {
  readonly code: number;
  readonly output: string;
}

/**
 * Runs `cmd args` with a time limit and `extraEnv` added to the runner's environment; resolves with its exit code and
 * combined output, never rejecting on a non-zero exit.
 */
export type RunCommand = (cmd: string, args: readonly string[], timeoutMs: number, extraEnv?: Readonly<Record<string, string>>) => Promise<CommandResult>;

/** The most output a command hands back. */
const MAX_OUTPUT = 4 * 1024 * 1024;

/** Runs commands with exactly `env` (plus each call's `extraEnv`) as their environment. */
export function commandRunner(env: NodeJS.ProcessEnv): RunCommand {
  return (cmd, args, timeoutMs, extraEnv) =>
    new Promise((resolve) => {
      execFile(cmd, [...args], { env: { ...env, ...extraEnv }, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, encoding: 'utf8' }, (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        const output = `${stdout}${stderr}${error && typeof error.code !== 'number' ? error.message : ''}`;
        resolve({ code, output });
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
/** How long a cancelled or timed-out command has between `SIGTERM` and `SIGKILL`. */
const KILL_GRACE_MS = 10_000;

/** A running command: its outcome, its output so far (the rolling tail), and a way to stop it. */
export interface SpawnedCommand {
  readonly done: Promise<CommandResult & { readonly cancelled: boolean; readonly timedOut: boolean }>;
  tail(): string;
  /** Sends `SIGTERM`, then `SIGKILL` if it has not exited after a grace period. */
  cancel(): void;
}

/** Starts `cmd args` (never through a shell) with `extraEnv` added to the runner's environment. */
export type SpawnCommand = (cmd: string, args: readonly string[], options: { readonly timeoutMs: number; readonly extraEnv?: Readonly<Record<string, string>> }) => SpawnedCommand;

/** Trims `buf` to at most its last `limit` bytes without cutting into the middle of a UTF-8 character. */
export function trimTailBytes(buf: Buffer, limit: number = TAIL_BYTES): Buffer {
  if (buf.length <= limit) return buf;
  let start = buf.length - limit;
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++;
  return buf.subarray(start);
}

/** A byte buffer that keeps only its last `limit` bytes. */
export function rollingTail(limit: number = TAIL_BYTES): { push(chunk: Buffer): void; text(): string } {
  let kept: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      kept = chunk.length >= limit
        ? Buffer.from(trimTailBytes(chunk, limit))
        : trimTailBytes(Buffer.concat([kept, chunk]), limit);
    },
    text: () => kept.toString('utf8'),
  };
}

/** Streams commands with exactly `env` (plus each call's `extraEnv`) as their environment. */
export function commandSpawner(env: NodeJS.ProcessEnv): SpawnCommand {
  return (cmd, args, { timeoutMs, extraEnv }) => {
    const tail = rollingTail();
    const child = spawn(cmd, [...args], { env: { ...env, ...extraEnv }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let cancelled = false;
    let timedOut = false;
    let killer: NodeJS.Timeout | undefined;
    const sendSignal = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill(signal);
      } catch {
        // Process exited between the liveness check and kill().
      }
    };
    const stop = (): void => {
      if (child.exitCode !== null || child.signalCode !== null || killer) return;
      sendSignal('SIGTERM');
      killer = setTimeout(() => sendSignal('SIGKILL'), KILL_GRACE_MS);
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
      let settled = false;
      const finish = (code: number, note: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killer);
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
