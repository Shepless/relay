import type { FoundBrowser } from '../browser/agentBrowser';
import { workingFolder } from './workingFolder';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';

export { NodeProcessInspector } from './NodeProcessInspector';

/** A child process the runtime started. */
export interface ChildHandle {
  pid: number;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Resolves when the process's exit has been observed. */
  exited: Promise<{ code: number | null; signal: string | null }>;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** 'login' runs it through the user's login shell so their PATH applies. */
  shell?: 'login' | 'none';
}

/** Starts processes. Replaced in tests. */
export interface ProcessSpawner {
  /** Throws when the process cannot be started. */
  spawn(spec: SpawnSpec): ChildHandle;
}

/** Looks at and signals processes by pid. Replaced in tests. */
export interface ProcessInspector {
  /** The process's own start time and command line, or undefined when no such process is alive. */
  inspect(pid: number): { startedAt: number; command: string } | undefined;
  /** True while any process of the group led by `pid` is alive (helpers can outlive their leader). */
  groupAlive(pid: number): boolean;
  /** Signals the process's whole group (the process itself where groups do not apply). False when nothing was there to signal. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
  /**
   * The processes started under this one that left its group (a headless browser an agent's tool started in a group
   * of its own), each with its start time: ended with it, since a signal to the group does not reach them.
   */
  strays?(pid: number): { pid: number; startedAt: number }[];
  /** Non-blocking variant of `strays`, used by async callers. */
  straysAsync?(pid: number): Promise<{ pid: number; startedAt: number }[]>;
  /** Signals one process, not its group. */
  killOne?(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
  /**
   * The browsers agents started with their profile, or the profile root in their environment, under Relay's browser
   * folder `home` (`browsersIn`), wherever they now are in the process tree; and, given `copies` (Relay's copies, `<relay home>/worktrees`), those whose parent is
   * gone that run inside it, with where they run (`orphanBrowsersIn`, `cwd`).
   */
  browsers?(home: string, copies?: string): FoundBrowser[];
  /** Non-blocking variant of `browsers`, used by async callers. */
  browsersAsync?(home: string, copies?: string): Promise<FoundBrowser[]>;
  /**
   * Whether the live process carries this Relay home in its environment (`STARTED_BY`, which every process Relay starts
   * is given: `homedSpawner`). True when it does; false when its environment was read and names another home;
   * undefined when that cannot be told (its environment cannot be read, or names no home): never taken for this home's.
   */
  carriesHome?(pid: number, home: string): boolean | undefined;
}

/**
 * The variable that names the Relay home that started a process. Not `RELAY_HOME`, which says where a Relay keeps its
 * own things: given that, a Relay an agent starts with only `HOME` moved (a throwaway one) would take the owner's
 * home for its own, and end the owner's agents as its own at its start.
 */
export const STARTED_BY = 'RELAY_STARTED_BY';

/**
 * The one way Relay starts a process: given `STARTED_BY`, the Relay home that started it, in its environment. At the
 * next start a process is ended only when it still carries that home (`ProcessRegistry.reconcile`), so a Relay
 * started on a copy of another home's store never ends that home's processes by their pids (2026-12-01).
 */
export function homedSpawner(spawner: ProcessSpawner, home: string): ProcessSpawner {
  return { spawn: (spec) => spawner.spawn({ ...spec, env: { ...(spec.env ?? {}), [STARTED_BY]: home } }) };
}

/** Whether an environment, as `KEY=value` entries, names this home: true, false (another), or undefined (none). */
export function homeIn(entries: string[], home: string): boolean | undefined {
  const named = entries.filter((entry) => entry.startsWith(`${STARTED_BY}=`)).map((entry) => entry.slice(STARTED_BY.length + 1));
  return named.length ? named.at(-1) === home : undefined;
}

function shellEscape(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** The user's shell when it is POSIX-like, and whether it takes `-l`; else bash or sh. */
function loginShell(): { shell: string; login: boolean } {
  const user = process.env.SHELL;
  const base = user?.split('/').pop() ?? '';
  if (user && ['zsh', 'bash', 'ksh'].includes(base)) {
    return { shell: user, login: true };
  }
  if (user && ['fish', 'sh', 'dash'].includes(base)) {
    return { shell: user, login: false };
  }
  for (const bash of ['/bin/bash', '/usr/bin/bash']) {
    if (existsSync(bash)) {
      return { shell: bash, login: true };
    }
  }
  return { shell: '/bin/sh', login: false };
}

export class NodeProcessSpawner implements ProcessSpawner {
  spawn(spec: SpawnSpec): ChildHandle {
    const env = { ...process.env, ...(spec.env ?? {}) };
    const windows = process.platform === 'win32';
    let command = spec.command;
    let args = spec.args;
    if (spec.shell === 'login' && !windows) {
      const { shell, login } = loginShell();
      const line = [spec.command, ...spec.args].map(shellEscape).join(' ');
      command = shell;
      // exec: the shell is replaced by the runner, so the recorded pid is the runner's own
      args = login ? ['-l', '-c', `exec ${line}`] : ['-c', `exec ${line}`];
    }
    const child = spawn(command, args, {
      // (never the home folder, a guarded folder or none: the one rule, `workingFolder`)
      cwd: workingFolder(spec.cwd),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Its own process group: closing it closes everything it started
      detached: !windows,
      shell: windows && spec.shell === 'login',
    });
    if (child.pid === undefined) {
      // (the 'error' event carries the cause; without a listener it would be thrown later, unhandled)
      child.on('error', () => undefined);
      throw new Error(`could not start ${spec.command}`);
    }
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on('close', (code, signal) => resolve({ code, signal }));
      child.on('error', () => undefined);
    });
    return { pid: child.pid, stdin: child.stdin as Writable, stdout: child.stdout as Readable, stderr: child.stderr as Readable, exited };
  }
}
