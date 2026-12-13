import type { SqlConnection } from '@relay-v3/storage';

interface ActiveDispatchRow {
  readonly runId: string;
  readonly sliceId: string | null;
  readonly step: string;
  readonly runner: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly startedAt: number;
  readonly rowId: number;
}

// INDEXED BY: `step_dispatches_heartbeat` is an equally partial index the planner otherwise may pick; both hold only open rows.
// No ORDER BY: it would add a temp B-tree on a result of a handful of rows; callers pick per run in memory.
const ACTIVE_DISPATCHES = `SELECT d.run_id AS runId, r.slice_id AS sliceId, d.step_name AS step, d.runner_kind AS runner,
  d.model_id AS model, d.effort, d.created_at AS startedAt, d.rowid AS rowId
  FROM step_dispatches AS d INDEXED BY step_dispatches_active JOIN runs AS r ON r.id = d.run_id
  WHERE d.ended_at IS NULL`;

/** Reads every dispatch still running in one statement over the partial index `step_dispatches_active`. */
export function readActiveDispatches(conn: Pick<SqlConnection, 'prepare'>): ActiveDispatchRow[] {
  return conn.prepare(ACTIVE_DISPATCHES).all() as unknown as ActiveDispatchRow[];
}
