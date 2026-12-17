// Shared detached child-process helper: no shell, own process group, private temp cwd removed on exit, and
// group-wide SIGTERM→SIGKILL teardown. Used by interactive auth flows and local-command MCP probes.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeEnv, validateLaunch } from './launch';

const KILL_GRACE_MS = 2_000;

/** A detached child process with piped stdio and a single settled exit promise. */
export interface DetachedProcess {
  readonly pid: number | undefined;
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  kill(signal?: NodeJS.Signals): void;
}

/** Spawns `command` in a fresh temp folder (prefixed `tempPrefix`), detached so its whole process group can be torn down. */
export function spawnDetached(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  tempPrefix = 'relay-detached-',
): DetachedProcess {
  validateLaunch({ command, args, env });
  const cwd = mkdtempSync(join(tmpdir(), tempPrefix));
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    rmSync(cwd, { recursive: true, force: true });
  };
  const child = spawn(command, [...args], {
    cwd,
    shell: false,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: sanitizeEnv(process.env, env),
  });
  // Prevent unhandled EPIPE errors from crashing relay-server if the child closes stdin before a write lands.
  child.stdin?.on('error', () => undefined);
  let hasExited = false;
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (hasExited) return;
      hasExited = true;
      cleanup();
      resolve({ code, signal });
    };
    child.once('close', finish);
    child.once('error', () => finish(null, null));
  });
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: (signal = 'SIGTERM') => {
      if (hasExited) return;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // no process group to signal (it already exited, or this is Windows): signal the child itself, a no-op once gone
        child.kill(signal);
      }
    },
  };
}

/** Sends SIGTERM to a detached process group, escalating to SIGKILL after `graceMs`. */
export async function killDetached(proc: DetachedProcess, graceMs = KILL_GRACE_MS): Promise<void> {
  proc.kill('SIGTERM');
  const timer = setTimeout(() => proc.kill('SIGKILL'), graceMs);
  timer.unref();
  try {
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }
}
