// The dual watchdog, restart process-group reaper, and per-project engine lock.
// A running dispatch is reaped when it outlives its step's wall timeout, or when it has shown no sign of life for its
// step's idle timeout (falling back to default limits when a dispatch omits them).
import { DEFAULT_STEP_IDLE_TIMEOUT_MS } from '@relay-v3/contract';
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import { signalProcessGroup } from '@relay-v3/storage/cdp';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
export const DEFAULT_IDLE_TIMEOUT_MS = DEFAULT_STEP_IDLE_TIMEOUT_MS;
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
  const timeoutMs = raw?.timeoutMs === null ? null : (positiveMs(raw?.timeoutMs) ?? DEFAULT_TIMEOUT_MS);
  const idleTimeoutMs = raw?.idleTimeoutMs === null ? null : (positiveMs(raw?.idleTimeoutMs) ?? DEFAULT_IDLE_TIMEOUT_MS);
  return { timeoutMs, idleTimeoutMs };
}

/** Which timeout `dispatch` has broken at `now`, if any. */
function broken(dispatch: Running, deadlines: DispatchDeadlines, now: number): Reaped['reason'] | null {
  if (deadlines.timeoutMs !== null && dispatch.createdAt + deadlines.timeoutMs <= now) return 'wall_timeout';
  const lastSign = dispatch.lastHeartbeatAt ?? dispatch.createdAt;
  if (deadlines.idleTimeoutMs !== null && lastSign + deadlines.idleTimeoutMs <= now) return 'idle_timeout';
  return null;
}

type StaleDispatch = ReturnType<EfficiencyStore['findStaleDispatches']>[number];

interface ExpiredDispatch extends StaleDispatch, DispatchDeadlines {
  readonly reason: Reaped['reason'];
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

/**
 * Whether `pid` is a Linux zombie waiting to be reaped (its leader has exited, though group children may remain). A
 * shortcut read from procfs: elsewhere (macOS) it is always false, and the group is signalled and escalated as usual.
 */
function isPidZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    return end !== -1 && stat.slice(end + 2, end + 3) === 'Z';
  } catch {
    return false;
  }
}

/**
 * Checks whether process group `pid` is still running. When the leader is a zombie, it has already exited while
 * grandchildren in `-pid` may still ignore SIGTERM: escalate `-pid` to SIGKILL immediately and stop polling it.
 */
function isGroupRunning(pid: number): boolean {
  if (isPidZombie(pid)) {
    signalProcessGroup(pid, 'SIGKILL', false);
    return false;
  }
  return signalProcessGroup(pid, 0);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reaps any surviving runner process groups recorded in `active_processes` from a crashed engine: sends SIGTERM to
 * each process group (`-pid`), waits up to `graceMs` for them to exit, escalates survivors to SIGKILL, and removes the
 * stale rows from `active_processes`.
 */
export async function reapActiveProcesses(conn: SqlConnection, graceMs = 2_000): Promise<number> {
  const rows = conn.prepare('SELECT pid FROM active_processes').all() as { pid: number }[];
  if (rows.length === 0) return 0;
  const pids = rows.map((row) => row.pid);
  const survivors = pids.filter((pid) => pid > 1 && pid !== process.pid && signalProcessGroup(pid, 'SIGTERM'));
  if (survivors.length > 0) {
    const deadline = Date.now() + graceMs;
    let remaining = survivors.filter(isGroupRunning);
    while (remaining.length > 0 && Date.now() < deadline) {
      await delay(Math.min(REAP_POLL_MS, Math.max(1, deadline - Date.now())));
      remaining = remaining.filter(isGroupRunning);
    }
    for (const pid of remaining) signalProcessGroup(pid, 'SIGKILL');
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
