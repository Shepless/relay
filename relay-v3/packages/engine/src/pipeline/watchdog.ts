// The dual watchdog, restart process-group reaper, and per-project engine lock.
// A running dispatch is reaped when it outlives its step's wall timeout, or when it has shown no sign of life for its
// step's idle timeout (falling back to default limits when a dispatch omits them).
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { groupMembers, signalProcessGroup } from '../acp/spawn';
import { killCommand } from '../sandbox/launch';
import { processIdentity, type ProcessIdentity } from '../sandbox/relay-sandbox';
import { RuntimeStore, type DispatchDeadlines } from './runtime';

/** A dispatch the watchdog ended, and which timeout it broke. */
export interface Reaped {
  readonly id: string;
  readonly runId: string;
  readonly reason: 'wall_timeout' | 'idle_timeout';
}

/** An exclusive per-project lock held by one running engine. */
export interface ProjectLock {
  readonly path: string;
  release(): void;
}

const DEFAULT_TIMEOUT_MS = 60 * 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const REAP_POLL_MS = 25;
const LOCK_FILE = 'engine.lock';

const REASONS: Readonly<Record<Reaped['reason'], string>> = {
  wall_timeout: 'Wall timeout reached',
  idle_timeout: 'No sign of life within the idle timeout',
};

interface Running {
  readonly createdAt: number;
  readonly lastHeartbeatAt: number | null;
}

const positiveMs = (value: unknown): number | null =>
  (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

/** Normalizes a dispatch's stored deadlines, applying fallback limits when omitted. */
export function effectiveDeadlines(raw: Partial<DispatchDeadlines> | undefined): DispatchDeadlines {
  const timeoutMs = positiveMs(raw?.timeoutMs) ?? DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = raw?.idleTimeoutMs === null ? null : (positiveMs(raw?.idleTimeoutMs) ?? DEFAULT_IDLE_TIMEOUT_MS);
  return { timeoutMs, idleTimeoutMs };
}

/** Which timeout `dispatch` has broken at `now`, if any. */
function broken(dispatch: Running, deadlines: DispatchDeadlines, now: number): Reaped['reason'] | null {
  if (dispatch.createdAt + deadlines.timeoutMs <= now) return 'wall_timeout';
  const lastSign = dispatch.lastHeartbeatAt ?? dispatch.createdAt;
  if (deadlines.idleTimeoutMs !== null && lastSign + deadlines.idleTimeoutMs <= now) return 'idle_timeout';
  return null;
}

type StaleDispatch = ReturnType<EfficiencyStore['findStaleDispatches']>[number];

interface ExpiredDispatch extends StaleDispatch {
  readonly reason: Reaped['reason'];
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number | null;
}

/** Finds every running dispatch that has broken its step's wall or idle timeout at `now`, without modifying state. */
export function findExpiredDispatches(conn: SqlConnection, now: number): ExpiredDispatch[] {
  // Every running dispatch whose last sign of life is at or before now: each is then judged by its own deadlines.
  const running = new EfficiencyStore(conn).findStaleDispatches(now + 1);
  if (running.length === 0) return [];
  const deadlines = new RuntimeStore(conn).deadlines(running.map((dispatch) => dispatch.id));
  const expired: ExpiredDispatch[] = [];
  for (const dispatch of running) {
    const limits = effectiveDeadlines(deadlines.get(dispatch.id));
    const reason = broken(dispatch, limits, now);
    if (reason) expired.push({ ...dispatch, reason, timeoutMs: limits.timeoutMs, idleTimeoutMs: limits.idleTimeoutMs });
  }
  return expired;
}

/**
 * One sweep at `now`: reads the running dispatches through `findStaleDispatches` (the heartbeat index, which holds
 * running dispatches only) and their deadlines in one more query, then ends each that broke one as `timed_out`
 * (at most 4 queries).
 * Returns them so the caller aborts their processes (`WorkflowRunner.abort` / `Releases.abort`); their steps then settle as failures.
 */
export function sweepStaleDispatches(conn: SqlConnection, now: number): Reaped[] {
  const expired = findExpiredDispatches(conn, now);
  if (expired.length === 0) return [];
  const store = new RuntimeStore(conn);
  const reaped: Reaped[] = expired.map(({ id, runId, reason }) => ({ id, runId, reason }));
  // One statement per timeout, each atomic on its own: a dispatch a crash leaves unreaped is reaped by the next sweep.
  for (const reason of ['wall_timeout', 'idle_timeout'] as const) {
    const ids = reaped.filter((dispatch) => dispatch.reason === reason).map((dispatch) => dispatch.id);
    store.endDispatches(ids, 'timed_out', REASONS[reason], now);
  }
  return reaped;
}

/** Whether `pid` is a Linux zombie waiting to be reaped (its leader has exited, though group children may remain). */
function isPidZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    return end !== -1 && stat.slice(end + 2, end + 3) === 'Z';
  } catch {
    return false;
  }
}

/** What signalling process group `pgid` did: sent, refused (another UID's group: Option B's `relay-agent`), or none left. */
export type GroupSignal = 'sent' | 'refused' | 'gone';

/** How a group is signalled as Relay's own UID (tests stand in a group of another UID). */
export type GroupSender = (pgid: number, signal: NodeJS.Signals | 0) => GroupSignal;

/** Signals group `pgid` as Relay's own UID: what it did, EPERM told apart from no such group. */
export function signalGroup(pgid: number, signal: NodeJS.Signals | 0): GroupSignal {
  try {
    process.kill(-pgid, signal);
    return 'sent';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? 'refused' : 'gone';
  }
}

/**
 * Signals a crashed engine's Option B runner group (UID 1001, `relay-agent`), which Relay's own UID may not signal
 * (EPERM): through `sudo -n -u relay-agent relay-sandbox kill`, which rechecks pid, pgid and start time itself.
 * Resolves true when it was signalled.
 */
export type AgentGroupKill = (pgid: number, signal: NodeJS.Signals) => Promise<boolean>;

/** Runs a planned `{ file, args }` and resolves its exit code (-1 when it could not run). */
export type ExecCode = (file: string, args: readonly string[]) => Promise<number>;

const execCode: ExecCode = (file, args) => new Promise((resolve) => {
  execFile(file, [...args], { timeout: 10_000 }, (error) => resolve(error ? (typeof error.code === 'number' ? error.code : -1) : 0));
});

/**
 * The Option B reaper for `helper`: whom in group `pgid` to name to `relay-sandbox kill` (its leader when it is still
 * there and leads it, else a surviving member: a pgid is never reused while its group has members), only one that
 * started before this engine did (a crashed engine's runner, never a pid reused since), run as `relay-agent` through
 * sudo's argv form (`killCommand`, never a shell). False when there is no one to name, or sudo or the helper refuse.
 */
export function agentGroupKill(
  helper: string, run: ExecCode = execCode, identityOf: (pid: number) => ProcessIdentity | null = processIdentity,
  members: (pgid: number) => readonly ProcessIdentity[] = groupMembers, self: ProcessIdentity | null = processIdentity(process.pid),
): AgentGroupKill {
  const before = (identity: ProcessIdentity): boolean => {
    if (self === null) return true;
    try {
      return BigInt(identity.starttime) <= BigInt(self.starttime);
    } catch {
      return false;
    }
  };
  return async (pgid, signal) => {
    const leader = identityOf(pgid);
    const target = leader !== null && leader.pgid === pgid ? leader : members(pgid).find((member) => member.pgid === pgid) ?? null;
    if (target === null || !before(target)) return false;
    const { file, args } = killCommand({ helper, optionB: true }, target, osConstants.signals[signal]);
    return (await run(file, args)) === 0;
  };
}

/** Sends `signal` to group `pgid`, through `agentKill` when Relay's UID is refused; true when it reached the group. */
async function signalSurvivor(pgid: number, signal: NodeJS.Signals, agentKill: AgentGroupKill | null, send: GroupSender): Promise<boolean> {
  const sent = send(pgid, signal);
  if (sent === 'sent') return true;
  if (sent === 'gone') return signalProcessGroup(pgid, signal); // no group: the leader alone, if it is still there
  return agentKill === null ? false : agentKill(pgid, signal).catch(() => false);
}

/**
 * Checks whether process group `pid` is still running (another UID's group counts: it is alive, only not ours to
 * signal). When the leader is a zombie, it has already exited while grandchildren in `-pid` may still ignore SIGTERM:
 * escalate `-pid` to SIGKILL immediately and stop polling it.
 */
async function checkSurvivor(pid: number, agentKill: AgentGroupKill | null, send: GroupSender): Promise<boolean> {
  if (isPidZombie(pid)) {
    await signalSurvivor(pid, 'SIGKILL', agentKill, send);
    return false;
  }
  const alive = send(pid, 0);
  return alive === 'sent' || (alive === 'refused' && agentKill !== null);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function stillRunning(pids: readonly number[], agentKill: AgentGroupKill | null, send: GroupSender): Promise<number[]> {
  const alive = await Promise.all(pids.map((pid) => checkSurvivor(pid, agentKill, send)));
  return pids.filter((_, i) => alive[i]);
}

/**
 * Reaps any surviving runner process groups recorded in `active_processes` from a crashed engine: sends SIGTERM to
 * each process group (`-pid`), waits up to `graceMs` for them to exit, escalates survivors to SIGKILL, and removes the
 * stale rows from `active_processes`. An Option B group (UID 1001), which Relay's UID gets EPERM signalling, is
 * signalled through `agentKill` (`agentGroupKill`: `sudo -n -u relay-agent relay-sandbox kill`), so it never outlives
 * the crash.
 */
export async function reapActiveProcesses(
  conn: SqlConnection, graceMs = 2_000, agentKill: AgentGroupKill | null = null, send: GroupSender = signalGroup,
): Promise<number> {
  const rows = conn.prepare('SELECT pid FROM active_processes').all() as { pid: number }[];
  if (rows.length === 0) return 0;
  const pids = rows.map((row) => row.pid);
  const candidates = pids.filter((pid) => pid > 1 && pid !== process.pid);
  const signalled = await Promise.all(candidates.map((pid) => signalSurvivor(pid, 'SIGTERM', agentKill, send)));
  const survivors = candidates.filter((_, i) => signalled[i]);
  if (survivors.length > 0) {
    const deadline = Date.now() + graceMs;
    let remaining = await stillRunning(survivors, agentKill, send);
    while (remaining.length > 0 && Date.now() < deadline) {
      await delay(Math.min(REAP_POLL_MS, Math.max(1, deadline - Date.now())));
      remaining = await stillRunning(remaining, agentKill, send);
    }
    await Promise.all(remaining.map((pid) => signalSurvivor(pid, 'SIGKILL', agentKill, send)));
  }
  conn.transaction(() => {
    conn.prepare('DELETE FROM active_processes WHERE pid IN (SELECT value FROM json_each(?))').run(JSON.stringify(pids));
    for (const pid of pids) conn.changed('active_processes', pid);
  });
  return pids.length;
}

/** Whether OS process `pid` exists and is not a zombie (including owned by another user, which throws EPERM). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (isPidZombie(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Reads the PID written in `lockPath`, or null if missing/unreadable/empty. */
function readLockPid(lockPath: string): number | null {
  try {
    const text = readFileSync(lockPath, 'utf8').trim();
    if (text === '') return null;
    const pid = Number.parseInt(text, 10);
    return Number.isInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Serializes stale `engine.lock` removal behind an exclusive secondary lock (`engine.lock.reclaim`) and re-checks the
 * holder PID before unlinking so two engines racing on a dead lock cannot unlink each other's newly acquired lock.
 */
function tryReclaimStaleLock(tempPath: string, lockPath: string, reclaimPath: string): boolean {
  try {
    linkSync(tempPath, reclaimPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const reclaimHolder = readLockPid(reclaimPath);
    if (reclaimHolder === null || !isPidAlive(reclaimHolder)) rmSync(reclaimPath, { force: true });
    return false;
  }
  try {
    const current = readLockPid(lockPath);
    if (current !== null && isPidAlive(current)) return false;
    rmSync(lockPath, { force: true });
    return true;
  } finally {
    rmSync(reclaimPath, { force: true });
  }
}

/** Attempts atomic lock acquisition by hard-linking `tempPath` (inode `myIno`) onto `lockPath`; null on EEXIST. */
function tryLinkLock(tempPath: string, lockPath: string, myIno: number): ProjectLock | null {
  try {
    linkSync(tempPath, lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  let released = false;
  return {
    path: lockPath,
    release(): void {
      if (released) return;
      released = true;
      try {
        if (statSync(lockPath).ino === myIno) rmSync(lockPath, { force: true });
      } catch {
        // Lock already removed.
      }
    },
  };
}

/** Error describing why acquiring `lockPath` timed out: either a live holder PID or generic contention. */
function lockTimeoutError(projectDir: string, lockPath: string): Error {
  const current = readLockPid(lockPath);
  if (current !== null && isPidAlive(current)) {
    return new Error(`Project ${projectDir} is already locked by running engine pid ${current} (${lockPath})`);
  }
  return new Error(`Timed out acquiring project lock for ${projectDir} (${lockPath})`);
}

/**
 * Acquires an exclusive per-project lock file (`engine.lock`) via atomic `linkSync` from a pre-populated temp file so
 * `engine.lock` is never observed empty. If another live engine holds the lock, waits up to `waitMs` and throws cleanly.
 * Stale locks whose PID is dead or zombie are reclaimed behind a secondary lock and retried within `waitMs`.
 */
export async function acquireProjectLock(projectDir: string, options: { waitMs?: number; pollMs?: number } = {}): Promise<ProjectLock> {
  mkdirSync(projectDir, { recursive: true });
  const lockPath = join(projectDir, LOCK_FILE);
  const reclaimPath = join(projectDir, `${LOCK_FILE}.reclaim`);
  const waitMs = options.waitMs ?? 2_000;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + waitMs;
  const tempPath = join(projectDir, `.${LOCK_FILE}.${process.pid}.${randomUUID()}`);
  writeFileSync(tempPath, `${process.pid}\n`);
  const myIno = statSync(tempPath).ino;
  let attempts = 0;

  try {
    for (;;) {
      attempts += 1;
      const lock = tryLinkLock(tempPath, lockPath, myIno);
      if (lock) return lock;

      const holder = readLockPid(lockPath);
      if ((holder === null || !isPidAlive(holder)) && tryReclaimStaleLock(tempPath, lockPath, reclaimPath) && attempts === 1) {
        continue;
      }
      if (Date.now() >= deadline) throw lockTimeoutError(projectDir, lockPath);
      await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    }
  } finally {
    rmSync(tempPath, { force: true });
  }
}
