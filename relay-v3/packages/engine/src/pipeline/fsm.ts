// The one way a slice's lifecycle row changes: the contract's transition allowlist, checked inside the caller's
// `BEGIN IMMEDIATE`, with its audit event written in the same transaction.
import { assertTransition, type HoldKind, type LifecycleState, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** Why a held slice waits, as `pipeline.slice` shows it. */
export type HoldReason = NonNullable<RpcOutput<'pipeline.slice'>['holdReason']>;

/** A wait on a slice: its kind, and for an owner hold the reason a screen can act on. */
export interface Hold {
  readonly kind: HoldKind;
  readonly reason: HoldReason | null;
}

/** One change to a slice's lifecycle row, and the event that records it. */
export interface Move {
  readonly sliceId: string;
  /** The `pipeline_events.kind` this move is recorded as. */
  readonly event: string;
  readonly at: number;
  /** The state the slice must be in for the move to apply; omitted, any state the allowlist accepts. */
  readonly from?: LifecycleState;
  /** The new state; omitted, the slice keeps its state. */
  readonly to?: LifecycleState;
  /** The new current step; omitted, it is kept. */
  readonly step?: string | null;
  /** The wait the slice is under after the move; omitted or null, any wait is cleared. */
  readonly hold?: Hold | null;
  readonly runId?: string | null;
  readonly dispatchId?: string | null;
  readonly data?: unknown;
}

const SELECT_SLICE = 'SELECT state, current_step AS step FROM slices WHERE id = ?';
const UPDATE_SLICE = `UPDATE slices SET state = ?, current_step = ?, hold_kind = ?, hold_reason = ?, updated_at = ?
  WHERE id = ?`;
const INSERT_EVENT = `INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, from_state, to_state, data_json, at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

/** `hold_kind` and `hold_reason` for `hold`: both null when the slice waits on nothing. */
function holdColumns(hold: Hold | null): [string | null, string | null] {
  if (!hold) return [null, null];
  return [hold.kind, hold.reason ? JSON.stringify(hold.reason) : null];
}

/**
 * Applies `move` and returns the slice's state after it. Must run inside `conn.transaction()` (it throws outside
 * one), so the move, its event and whatever runtime the caller writes beside it commit or roll back together.
 * Throws when the slice does not exist, is not in `move.from`, or the move is not in the allowlist.
 */
export function writeMove(conn: SqlConnection, move: Move): LifecycleState {
  conn.changed('slices', move.sliceId);
  const row = conn.prepare(SELECT_SLICE).get(move.sliceId) as { state: LifecycleState; step: string | null } | undefined;
  if (!row) throw new Error(`No slice ${move.sliceId}`);
  if (move.from !== undefined && row.state !== move.from) {
    throw new Error(`Slice ${move.sliceId} is ${row.state}, not ${move.from}: ${move.event} does not apply`);
  }
  const to = move.to ?? row.state;
  if (to !== row.state) assertTransition(row.state, to);
  const step = move.step === undefined ? row.step : move.step;
  conn.prepare(UPDATE_SLICE).run(to, step, ...holdColumns(move.hold ?? null), move.at, move.sliceId);
  const data = move.data === undefined ? null : JSON.stringify(move.data);
  conn.prepare(INSERT_EVENT).run(
    move.sliceId, move.runId ?? null, move.dispatchId ?? null, move.event,
    row.state, to, data, move.at,
  );
  return to;
}
