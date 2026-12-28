// What the local preview adapters (web-process, console) share: a bounded line ring, a per-project lane, vetted folders,
// distinct free ports, and the one way a child's whole process group is started, drained and ended.
import type { ChildProcess } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { problemArgs } from '../ws/project-served';
import { PreviewError } from './errors';

/** The longest line kept whole: a longer one (or output with no newline at all) is cut into lines of this size. */
const LINE_MAX = 32_768;
/** How long a process group has to exit after SIGTERM before it is killed, and to be gone after SIGKILL. */
const STOP_MS = 5_000;
const KILL_MS = 2_000;
const GROUP_POLL_MS = 25;
/** How long a failure waits for the output a dead child left in its pipes: a grandchild holding them open must not stall it. */
const DRAIN_MS = 150;
const FAILURE_LINES = 5;
const PORT_ATTEMPTS = 5;

/** How a child ended: its exit code (null when killed by a signal or never spawned) and why, in words. */
export interface Exit {
  readonly code: number | null;
  readonly reason: string;
  /** The signal that ended it, when one did. */
  readonly signal?: NodeJS.Signals;
  /** Set when it never started. */
  readonly unstarted?: true;
}

/** The newest `max` lines pushed, in constant time per push whatever the output rate. */
export class Ring {
  private readonly slots: string[] = [];
  private oldest = 0;

  constructor(private readonly max: number) {}

  push(line: string): void {
    if (this.slots.length < this.max) {
      this.slots.push(line);
      return;
    }
    this.slots[this.oldest] = line;
    this.oldest = (this.oldest + 1) % this.max;
  }

  /** The newest `count` lines (all of them by default), oldest first. */
  tail(count = this.max): string[] {
    const ordered = [...this.slots.slice(this.oldest), ...this.slots.slice(0, this.oldest)];
    return count >= ordered.length ? ordered : ordered.slice(ordered.length - Math.max(count, 0));
  }

  clear(): void {
    this.slots.length = 0;
    this.oldest = 0;
  }
}

/** Runs one project's work at a time, in the order it was queued, so a launch and a stop never overlap. */
export class Lanes {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.tails.get(projectId) ?? Promise.resolve()).then(work);
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(projectId, settled);
    void settled.then(() => {
      if (this.tails.get(projectId) === settled) this.tails.delete(projectId);
    });
    return turn;
  }

  /** The projects with work queued or running. */
  busy(): string[] {
    return [...this.tails.keys()];
  }
}

/** Stops each project with `stop`, all of them even when some fail, then reports the failures together. */
export async function stopEach(projects: Iterable<string>, stop: (projectId: string) => Promise<unknown>): Promise<void> {
  const results = await Promise.allSettled([...new Set(projects)].map(stop));
  const failed = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failed.length > 0) throw new AggregateError(failed, 'Some previews could not be stopped');
}

/**
 * The server's environment as a product should see it: without its own `RELAY_*` (incl. `RELAY_DOCKER_TOKEN`) and `UPDATER_*` settings (tokens among
 * them), and without the container's `NODE_ENV=production`, which would turn off a dev server's dev mode and make
 * `npm install` skip devDependencies. A `NODE_ENV` the preview config sets itself is spread over this by the caller.
 */
export function productEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key, value]) => {
      const name = key.toUpperCase();
      return !name.startsWith('RELAY_') && !name.startsWith('UPDATER_') && !(key === 'NODE_ENV' && value === 'production');
    }),
  );
}

const within = (root: string, path: string): boolean => {
  const way = relative(root, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
};

/**
 * `cwd` (relative to `folder`, default its root) as the real folder to run in. Refused unless it exists, is a directory
 * and stays inside `folder` both as written and once symlinks are followed.
 */
export function vettedFolder(folder: string, cwd: string | undefined): string {
  const label = cwd ?? '.';
  const outside = new PreviewError('invalid', `The folder ${label} is outside the project`);
  if (!within(folder, resolve(folder, label))) throw outside;
  let inside: string;
  try {
    const root = realpathSync(folder);
    inside = realpathSync(resolve(root, label));
    if (!within(root, inside)) throw outside;
    if (!statSync(inside).isDirectory()) throw new PreviewError('invalid', `The folder ${label} is not a directory`);
  } catch (error) {
    if (error instanceof PreviewError) throw error;
    throw new PreviewError('invalid', ...problemArgs('preview_folder_unusable', { folder: label }, error instanceof Error ? error.message : String(error)));
  }
  return inside;
}

function bound(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: typeof address === 'object' && address !== null ? address.port : 0 });
    });
  });
}

/**
 * `count` distinct loopback ports nothing listens on, none in `exclude`. All are bound at once, so the operating system
 * cannot hand the same one out twice, and every temporary socket is closed before this returns.
 */
export async function freePorts(count: number, exclude: ReadonlySet<number>): Promise<number[]> {
  for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
    const settled = await Promise.allSettled(Array.from({ length: count }, bound));
    const opened = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    try {
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      const ports = opened.map(({ port }) => port);
      if (!ports.some((port) => exclude.has(port))) return ports;
    } finally {
      await Promise.all(opened.map(({ server }) => new Promise((done) => server.close(done))));
    }
  }
  throw new PreviewError('failed', 'No free port could be found for the preview');
}

/** Why a process ended, with the last lines it printed when it printed any. */
export function failureText(reason: string, lines: readonly string[]): string {
  const last = lines.filter((line) => line.trim() !== '').slice(-FAILURE_LINES);
  return last.length === 0 ? reason : `${reason}: ${last.join(' / ')}`;
}

/**
 * Resolves once the child's output pipes have closed, so its last lines are in the log; at most `DRAIN_MS` after the call,
 * because 'exit' comes before them and a grandchild may hold the pipes open for good.
 */
function drainStdio(child: ChildProcess, timeoutMs = DRAIN_MS): Promise<void> {
  const open = [child.stdout, child.stderr].some((stream) => stream !== null && !stream.destroyed);
  if (!open) return Promise.resolve();
  return new Promise((done) => {
    const finish = (): void => {
      clearTimeout(timer);
      child.off('close', finish);
      child.off('error', finish);
      done();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once('close', finish);
    child.once('error', finish);
  });
}

/**
 * Resolves once the child exited, or failed to spawn (a folder that vanished), and its output is in: never rejects.
 * Node emits 'exit' before the pipes have delivered their last lines, so whoever sees the exit (a status read, a failure
 * report) would otherwise miss what a crashing child said last.
 */
export async function exitOf(child: ChildProcess): Promise<Exit> {
  const exit = await new Promise<Exit>((done) => {
    child.once('exit', (code, signal) => done({ code, reason: code === null ? `was ended by ${signal ?? 'a signal'}` : `exited with ${code}`, ...(signal ? { signal } : {}) }));
    child.once('error', (error) => done({ code: null, reason: `could not be started (${error.message})`, unstarted: true }));
  });
  await drainStdio(child);
  return exit;
}

/** Calls `onLine` for each line the child prints, cut at `LINE_MAX`, ANSI codes kept; a last line with no newline is kept too. */
export function collectLines(child: ChildProcess, onLine: (line: string, stream: 'stdout' | 'stderr') => void): void {
  const sources = [
    [child.stdout, 'stdout'],
    [child.stderr, 'stderr'],
  ] as const;
  for (const [stream, name] of sources) {
    if (!stream) continue;
    const emit = (text: string): void => {
      const line = text.endsWith('\r') ? text.slice(0, -1) : text;
      for (let at = 0; at === 0 || at < line.length; at += LINE_MAX) onLine(line.slice(at, at + LINE_MAX), name);
    };
    let partial = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) emit(line);
      while (partial.length >= LINE_MAX) {
        onLine(partial.slice(0, LINE_MAX), name);
        partial = partial.slice(LINE_MAX);
      }
    });
    stream.on('end', () => {
      if (partial !== '') emit(partial);
    });
  }
}

/** Whether any process is still in the child's process group, which outlives the child while what it started runs. */
function groupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(-pid, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Waits up to `ms` for the whole group to be gone. */
async function groupGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (groupExists(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(GROUP_POLL_MS);
  }
  return true;
}

/**
 * Ends the child's whole process group, even when the child itself has already exited and left what it started running:
 * asked to stop, then killed if the group is not gone within `STOP_MS`. Resolves once `exited` has too.
 */
export async function endGroup(child: ChildProcess, exited: Promise<Exit>): Promise<void> {
  const pid = child.pid;
  if (pid !== undefined && groupExists(pid)) {
    signalGroup(pid, 'SIGTERM');
    if (!(await groupGone(pid, STOP_MS))) {
      signalGroup(pid, 'SIGKILL');
      await groupGone(pid, KILL_MS);
    }
  }
  await exited;
}
