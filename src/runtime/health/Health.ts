import * as fs from 'node:fs';
import { isWorking, type Activity } from '../activity';
import type { HealthFinding } from '../../shared/contracts/health';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import { diskFinding, type DiskReading } from './diskUse';

export { diskReader } from './diskUse';

const MINUTE = 60_000;
/** Right after a start, work cut off by the last close is still being picked up: nothing is judged stuck before this. */
const SETTLING = 3 * MINUTE;
/** An agent silent this long in the middle of a reply may be hung. */
const SILENT = 15 * MINUTE;
/** A task or a build with nobody working on it this long is stuck. */
const UNATTENDED = 5 * MINUTE;
/** A job left marked as under way, with nothing at work in it, for this long. */
const FORGOTTEN = 60 * MINUTE;
/** The same warning this many times since the last look is worth saying. */
const REPEATED = 3;
/** The engine kept nine requests in ten waiting longer than this (ms) in the last minute: a warning; past BLOCKED_BAD, a problem. */
const BLOCKED = 250;
const BLOCKED_BAD = 1000;

export interface HealthDeps {
  journal: JournalStore;
  store: OrchestrationStore;
  worktrees: Worktrees | undefined;
  activity: Activity;
  isLive(sessionId: string): boolean;
  /** Whether a process is still there (a pid can be checked without touching the process). */
  pidAlive?(pid: number): boolean;
  /** Whether anything a process started (its group) is still alive, when that can be told. */
  groupAlive?(pid: number): boolean;
  /** The last look at the disk (never waited for), when Relay reads it. */
  disk?(now: number): DiskReading | undefined;
  /** When this Relay started. */
  startedAt: number;
}

/**
 * Relay watching itself for the kinds of trouble it has had: work stuck in a running state with
 * nothing behind it, agents silent mid-reply, jobs never closed, copies of a project left behind,
 * processes Relay thinks are running that are gone, and warnings that keep coming back. It reads the
 * store and nothing else; what it finds is ids, counts and times, never what anyone wrote.
 */
export class Health {
  /** Warnings and errors logged since the last look, by event name. */
  /** Lost processes already reported: each is said once. */
  private readonly lost = new Set<string>();
  private readonly warned = new Map<string, number>();
  /** What the host noticed itself (a screen that broke, a slow screen), since the last look. */
  private readonly noticed: HealthFinding[] = [];
  /** How long the engine's thread kept requests waiting in the last minute (`src/app/engine/loopDelay.ts`), in ms. */
  private loopDelay: { p90: number; max: number } | undefined;

  /** (what it reads is made after the log it watches: it is asked for when needed) */
  constructor(private readonly given: () => HealthDeps) {}

  private get deps(): HealthDeps {
    return this.given();
  }

  /** The runtime's log, passed through, with its warnings counted. */
  watch(log: RuntimeLog): RuntimeLog {
    return {
      info: (event, facts) => log.info(event, facts),
      warn: (event, facts) => {
        this.warned.set(event, (this.warned.get(event) ?? 0) + 1);
        log.warn(event, facts);
      },
    };
  }

  /** Something the host saw for itself. */
  note(finding: Omit<HealthFinding, 'at'>, now: number): void {
    const same = this.noticed.find((entry) => entry.kind === finding.kind && entry.what === finding.what);
    if (same) {
      same.count += finding.count;
      same.at = now;
      same.ids = [...new Set([...same.ids, ...finding.ids])].slice(0, 10);
    } else {
      this.noticed.push({ ...finding, at: now });
    }
  }

  /** The engine's last minute's reading of its own thread. */
  blocked(reading: { p90: number; max: number }): void {
    this.loopDelay = reading;
  }

  /** Looks now. What was noted and warned since the last look is reported once, then forgotten. */
  check(now: number): HealthFinding[] {
    const found: HealthFinding[] = [];
    const add = (kind: HealthFinding['kind'], severity: HealthFinding['severity'], what: string, ids: string[]) => {
      if (ids.length) {
        found.push({ kind, severity, what, count: ids.length, ids: ids.slice(0, 10).map(short), at: now });
      }
    };
    const { journal, store } = this.deps;
    const settled = now - this.deps.startedAt > SETTLING;
    const sessions = journal.listSessions();
    const byId = new Map(sessions.map((session) => [session.id, session]));

    if (settled) {
      // Replies under way: one whose chat has no agent running is lost; one whose agent has said nothing for a long time may be hung
      const orphaned: string[] = [];
      const silent: string[] = [];
      for (const session of sessions.filter((candidate) => candidate.state === 'working' || candidate.state === 'starting')) {
        const running = journal.listTurns(session.id).filter((turn) => turn.state === 'running');
        if (!running.length) {
          continue;
        }
        if (!this.deps.isLive(session.id)) {
          orphaned.push(session.id);
        } else if (now - session.updatedAt > SILENT) {
          silent.push(session.id);
        }
      }
      add('lost_reply', 'problem', 'A reply is marked as under way, but no agent is running for it.', orphaned);
      add('silent_agent', 'warning', 'An agent has been in the middle of a reply without doing anything for 15 minutes or more.', silent);

      // Tasks: given to an agent whose chat is no longer running
      const unattended: string[] = [];
      const runs = store.listRuns();
      for (const run of runs.filter((candidate) => candidate.state === 'active')) {
        for (const dispatch of store.listRunDispatches(run.id)) {
          if (isWorking(dispatch) && dispatch.state !== 'stopping' && now - dispatch.updatedAt > UNATTENDED && dispatch.sessionId && !this.deps.isLive(dispatch.sessionId) && byId.get(dispatch.sessionId)?.state !== 'working') {
            unattended.push(dispatch.id);
          }
        }
      }
      add('unattended_task', 'problem', 'A task is marked as given to an agent whose chat is no longer running.', unattended);

      // Builds: running, with no agent at work in them and no tests running
      const stalled: string[] = [];
      for (const loop of store.listLoops().filter((candidate) => candidate.state === 'running' && now - candidate.createdAt > UNATTENDED)) {
        const busy = this.deps.activity.working(loop.runId).length > 0 || this.deps.activity.testing(loop.runId);
        const lastMoved = Math.max(loop.createdAt, ...store.listRunDispatches(loop.runId).map((dispatch) => dispatch.updatedAt), ...store.listChecks(loop.runId).map((check) => check.endedAt ?? check.startedAt));
        if (!busy && now - lastMoved > UNATTENDED) {
          stalled.push(loop.id);
        }
      }
      add('stalled_build', 'problem', 'A build is marked as running, but no agent is working on it and no tests are running.', stalled);

      // Jobs left open: nothing at work in them for an hour, and their chat finished or closed
      const forgotten = runs
        .filter((run) => run.state === 'active' && now - run.updatedAt > FORGOTTEN)
        .filter((run) => !this.deps.activity.busy(run.id))
        .filter((run) => {
          const chat = byId.get(run.coordinatorSessionId);
          return !chat || !!chat.doneAt || chat.state === 'stopped' || chat.state === 'failed';
        })
        .map((run) => run.id);
      add('open_job', 'warning', 'A job is still marked as under way, though nothing has worked on it for an hour and its chat is finished.', forgotten);
    }

    // Copies of the project: one whose job is over, or whose folder is gone
    if (this.deps.worktrees) {
      const leftover: string[] = [];
      const missing: string[] = [];
      for (const copy of this.deps.worktrees.list().filter((candidate) => candidate.state === 'ready')) {
        const run = copy.runId ? store.getRun(copy.runId) : undefined;
        if (!fs.existsSync(copy.path)) {
          missing.push(copy.id);
        } else if (run && run.state !== 'active' && now - run.updatedAt > FORGOTTEN) {
          leftover.push(copy.id);
        }
      }
      add('missing_copy', 'problem', 'A job\'s copy of the project is recorded as ready, but its folder is gone.', missing);
      add('leftover_copy', 'warning', 'A finished job\'s copy of the project is still on disk.', leftover);
    }

    // Processes Relay thinks are running that are not there
    if (this.deps.pidAlive) {
      // (a command that put its work in the background and ended, as a project's "start" often does, is not lost while
      // what it started is still there: the record stands for all of it)
      // Said once for each: the same lost process is not reported again at every check. (Its record is left as it
      // is: closing records is the registry's work, which knows which processes are provably its own)
      const gone = store
        .listProcesses({ state: 'running' })
        .filter((record) => !this.lost.has(record.id) && !this.deps.pidAlive?.(record.pid) && !this.deps.groupAlive?.(record.pid))
        .map((record) => record.id);
      add('lost_process', 'warning', 'Relay has a record of an agent process as running, but it is no longer there.', gone);
      for (const id of gone) {
        this.lost.add(id);
      }
    }

    // The disk Relay lives on is filling up
    const disk = diskFinding(this.deps.disk?.(now));
    if (disk) {
      add('disk_filling', disk.severity, disk.what, ['disk']);
    }

    // The engine's thread kept requests waiting
    if (this.loopDelay && this.loopDelay.p90 > BLOCKED) {
      const { p90, max } = this.loopDelay;
      add('engine_blocked', p90 > BLOCKED_BAD ? 'problem' : 'warning', `Relay's engine kept requests waiting: ${p90} ms for nine in ten, ${max} ms at worst, in the last minute.`, ['engine.loop_delay']);
    }

    // Warnings that keep coming back
    for (const [event, count] of this.warned) {
      if (count >= REPEATED) {
        found.push({ kind: 'repeated_warning', severity: 'warning', what: `Logged ${count} times: ${event}.`, count, ids: [event], at: now });
      }
    }
    this.warned.clear();
    found.push(...this.noticed.splice(0));
    return found;
  }
}

/** Ids as the log shows them: the first part only. */
const short = (id: string) => (/^[0-9a-f]{8}-/.test(id) ? id.slice(0, 8) : id);

/** Whether a process id is in use. Signal 0 only asks; it does nothing to the process. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // (another user's process is there, just not ours to signal)
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
