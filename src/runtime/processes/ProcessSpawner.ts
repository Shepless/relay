import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';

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
      cwd: spec.cwd,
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

export class NodeProcessInspector implements ProcessInspector {
  inspect(pid: number): { startedAt: number; command: string } | undefined {
    if (process.platform === 'win32') {
      return undefined; // not supported yet: a process on Windows is never taken for an orphan
    }
    const ps = spawnSync('ps', ['-o', 'lstart=', '-o', 'stat=', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
    const line = ps.status === 0 ? ps.stdout.trim() : '';
    // lstart is five fields: "Thu Nov 19 08:28:56 2026"
    const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\S+)\s+(.*)$/s.exec(line);
    if (!match || match[2].startsWith('Z')) {
      return undefined; // gone, or a zombie: exited and only waiting to be reaped
    }
    const startedAt = Date.parse(match[1]);
    return Number.isNaN(startedAt) ? undefined : { startedAt, command: match[3] };
  }

  groupAlive(pid: number): boolean {
    if (process.platform === 'win32') {
      return false;
    }
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, signal);
      return true;
    } catch {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
  }
}
