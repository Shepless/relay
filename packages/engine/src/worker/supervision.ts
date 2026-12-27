// The process groups this worker has running, noted in its home so that a later start can end any a hard crash left
// behind. A note is only ever acted on once the group is proven to be the one noted: a process ID alone may be anyone's.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Where the notes live in the worker's home. */
export const SUPERVISED = 'supervised';
const GRACE_MS = 2_000;
const GONE_WAIT_MS = 5_000;
const POLL_MS = 20;
const COMMAND_TIMEOUT_MS = 5_000;

/** What the operating system says about processes. Each throws when it cannot tell. */
export interface ProcessSystem {
  /** When `pid` started, comparable only for equality; null when there is no such process. */
  started(pid: number): string | null;
  /** The processes still running in group `pgid`. */
  members(pgid: number): number[];
  /** The working folders of those of `pids` that can be read. */
  folders(pids: readonly number[]): string[];
}

/** `/proc/<pid>/stat` after the `(comm)`: state is first, the group third and the start time twentieth. */
function procStat(root: string, pid: number): { state: string; pgid: number; started: string } | null {
  let text: string;
  try {
    text = readFileSync(join(root, String(pid), 'stat'), 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ESRCH') return null;
    throw error;
  }
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { state: fields[0]!, pgid: Number(fields[2]), started: fields[19]! };
}

const running = (state: string): boolean => !state.startsWith('Z') && !state.startsWith('X');

export function linuxSystem(root = '/proc'): ProcessSystem {
  return {
    started(pid) {
      const found = procStat(root, pid);
      // start times count from boot, so the boot is part of the identity
      return found && `${readFileSync(join(root, 'sys/kernel/random/boot_id'), 'utf8').trim()}:${found.started}`;
    },
    members: (pgid) => readdirSync(root).filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
      const found = procStat(root, pid);
      return found !== null && found.pgid === pgid && running(found.state);
    }),
    folders: (pids) => pids.flatMap((pid) => {
      try {
        return [readlinkSync(join(root, String(pid), 'cwd'))];
      } catch {
        return []; // gone, or another user's
      }
    }),
  };
}

type Exec = (file: string, args: readonly string[]) => string;

const execText: Exec = (file, args) => execFileSync(file, [...args], {
  encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'], env: { LC_ALL: 'C', TZ: 'UTC' },
});

/** macOS has no `/proc`: the system's own `ps` and `lsof`, by full path as a service's PATH may lack them. */
export function darwinSystem(exec: Exec = execText): ProcessSystem {
  /** Both programs exit 1 when nothing (or not everything) asked for exists. */
  const ask: Exec = (file, args) => {
    try {
      return exec(file, args);
    } catch (error) {
      const { status, stdout } = error as { status?: number; stdout?: string };
      if (status === 1) return stdout ?? '';
      throw error;
    }
  };
  return {
    started: (pid) => ask('/bin/ps', ['-o', 'lstart=', '-p', String(pid)]).trim() || null,
    members: (pgid) => ask('/bin/ps', ['-A', '-o', 'pid=,pgid=,state=']).split('\n').flatMap((line) => {
      const [pid, group, state] = line.trim().split(/\s+/);
      return Number(group) === pgid && state && running(state) ? [Number(pid)] : [];
    }),
    folders: (pids) => (pids.length === 0 ? [] : ask('/usr/sbin/lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')])
      .split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1))),
  };
}

export const hostSystem = (platform: NodeJS.Platform = process.platform): ProcessSystem =>
  (platform === 'linux' ? linuxSystem() : darwinSystem());

/** Notes the group led by `pid`, working in `dir`; the answer ends whatever is left of it and drops the note. */
export type Supervise = (pid: number | undefined, dir: string) => () => void;

interface Note {
  readonly pgid: number;
  readonly started: string | null;
  /** The real folder the group was started in. */
  readonly dir: string;
}

export interface SupervisionOptions {
  readonly system?: ProcessSystem;
  readonly report?: (message: string, error: unknown) => void;
  readonly graceMs?: number;
}

const signal = (pgid: number, name: NodeJS.Signals): void => {
  try {
    process.kill(-pgid, name);
  } catch {
    // ESRCH: every member has already exited
  }
};

function readNote(file: string): Note | null {
  try {
    const note = JSON.parse(readFileSync(file, 'utf8')) as Note;
    // 0 and 1 would signal this worker's own group, or every process there is
    return Number.isInteger(note.pgid) && note.pgid > 1 && typeof note.dir === 'string' && note.dir !== '' ? note : null;
  } catch {
    return null;
  }
}

/** Needs the claim on `home`: every note found by `sweep` then belongs to a worker that is gone. */
export function createSupervision(home: string, { system = hostSystem(), report = console.error, graceMs = GRACE_MS }: SupervisionOptions = {}) {
  const folder = join(home, SUPERVISED);
  /** This run's groups, by note file. */
  const active = new Map<string, number>();

  /** Whether the group still running under the note's ID is the one that was noted. */
  const isNoted = ({ pgid, started, dir }: Note): boolean => {
    const leader = system.started(pgid);
    // a process ID is not reused while its group lives, so another process under it means the noted group is gone
    if (leader !== null && started !== null) return leader === started;
    // the leader has gone: a survivor still working inside the noted folder shows whose group this is
    return system.folders(system.members(pgid)).some((at) => at === dir || at.startsWith(`${dir}${sep}`));
  };

  const gone = async (pgid: number, waitMs: number): Promise<boolean> => {
    const deadline = performance.now() + waitMs;
    while (system.members(pgid).length > 0) {
      if (performance.now() >= deadline) return false;
      await delay(POLL_MS);
    }
    return true;
  };

  const end = async (pgid: number): Promise<void> => {
    signal(pgid, 'SIGTERM');
    if (await gone(pgid, graceMs)) return;
    signal(pgid, 'SIGKILL');
    if (!(await gone(pgid, GONE_WAIT_MS))) throw new Error(`Process group ${pgid} from a Relay job would not stop`);
  };

  const track: Supervise = (pid, dir) => {
    if (pid === undefined) return () => undefined;
    const file = join(folder, `${pid}-${randomUUID()}.json`);
    active.set(file, pid);
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      let started: string | null = null;
      try {
        started = system.started(pid);
      } catch (error) {
        report(`relay-worker: could not identify process ${pid}:`, error);
      }
      writeFileSync(`${file}.next`, JSON.stringify({ pgid: pid, started, dir: realpathSync(dir) } satisfies Note), { mode: 0o600, flush: true });
      renameSync(`${file}.next`, file);
    } catch (error) {
      // the job goes on: only the cleanup after a crash is lost
      report(`relay-worker: could not note process ${pid}:`, error);
    }
    return () => {
      if (!active.delete(file)) return;
      signal(pid, 'SIGKILL');
      rmSync(file, { force: true });
    };
  };

  return {
    track,
    /** Ends what an earlier run left behind. Throws, keeping the note, when that cannot be done or told. */
    async sweep(): Promise<void> {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      for (const name of readdirSync(folder)) {
        const file = join(folder, name);
        const note = name.endsWith('.json') ? readNote(file) : null;
        if (note && system.members(note.pgid).length > 0 && isNoted(note)) await end(note.pgid);
        rmSync(file, { force: true });
      }
    },
    /** Ends every group still running, on an orderly shutdown. */
    async stop(): Promise<void> {
      await Promise.all([...active].map(async ([file, pgid]) => {
        await end(pgid);
        active.delete(file);
        rmSync(file, { force: true });
      }));
    },
    /** For a process that is exiting now: kills without waiting; the notes stay for the next start to confirm. */
    abandon: (): void => active.forEach((pgid) => signal(pgid, 'SIGKILL')),
  };
}
