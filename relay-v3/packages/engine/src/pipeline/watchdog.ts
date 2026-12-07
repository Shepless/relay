// The dual watchdog: a running dispatch is reaped when it outlives its step's wall timeout, or when it has shown no
// sign of life for its step's idle timeout. A long build that keeps beating inside its wall timeout is left alone.
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';
import { RuntimeStore, type DispatchDeadlines } from './runtime';

/** A dispatch the watchdog ended, and which timeout it broke. */
export interface Reaped {
  readonly id: string;
  readonly runId: string;
  readonly reason: 'wall_timeout' | 'idle_timeout';
}

const REASONS: Readonly<Record<Reaped['reason'], string>> = {
  wall_timeout: 'Wall timeout reached',
  idle_timeout: 'No sign of life within the idle timeout',
};

interface Running {
  readonly createdAt: number;
  readonly lastHeartbeatAt: number | null;
}

/** Which timeout `dispatch` has broken at `now`, if any. */
function broken(dispatch: Running, deadlines: DispatchDeadlines, now: number): Reaped['reason'] | null {
  if (dispatch.createdAt + deadlines.timeoutMs <= now) return 'wall_timeout';
  const lastSign = dispatch.lastHeartbeatAt ?? dispatch.createdAt;
  if (deadlines.idleTimeoutMs !== null && lastSign + deadlines.idleTimeoutMs <= now) return 'idle_timeout';
  return null;
}

/**
 * One sweep at `now`: reads the running dispatches through `findStaleDispatches` (the heartbeat index, which holds
 * running dispatches only) and their deadlines in one more query, then ends each that broke one as `timed_out`
 * (at most 4 queries).
 * Returns them so the caller aborts their processes (`WorkflowRunner.abort`); their steps then settle as failures.
 */
export function sweepStaleDispatches(conn: SqlConnection, now: number): Reaped[] {
  // Every running dispatch whose last sign of life is at or before now: each is then judged by its own deadlines.
  const running = new EfficiencyStore(conn).findStaleDispatches(now + 1);
  if (running.length === 0) return [];
  const store = new RuntimeStore(conn);
  const deadlines = store.deadlines(running.map((dispatch) => dispatch.id));
  const reaped: Reaped[] = [];
  for (const dispatch of running) {
    const limits = deadlines.get(dispatch.id);
    const reason = limits ? broken(dispatch, limits, now) : null;
    if (reason) reaped.push({ id: dispatch.id, runId: dispatch.runId, reason });
  }
  if (reaped.length === 0) return [];
  // One statement per timeout, each atomic on its own: a dispatch a crash leaves unreaped is reaped by the next sweep.
  for (const reason of ['wall_timeout', 'idle_timeout'] as const) {
    const ids = reaped.filter((dispatch) => dispatch.reason === reason).map((dispatch) => dispatch.id);
    store.endDispatches(ids, 'timed_out', REASONS[reason], now);
  }
  return reaped;
}
