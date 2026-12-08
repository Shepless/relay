// The one way a slice's lifecycle row changes: the contract's transition allowlist, checked inside the caller's
// `BEGIN IMMEDIATE`, with its audit event written in the same transaction.
import { assertTransition, type HoldCode, type HoldKind, type LifecycleState, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** Why a held slice waits, as `pipeline.slice` shows it. */
export type HoldReason = NonNullable<RpcOutput<'pipeline.slice'>['holdReason']>;
/** A hold's structured detail, keyed by its unified code, for a screen to act on. */
export type HoldDetail = NonNullable<RpcOutput<'pipeline.slice'>['holdDetail']>;

/** A wait on a slice: its code, a plain sentence for the owner, and the detail a screen can act on. */
export interface UnifiedHold {
  readonly code: HoldCode;
  readonly reason: string;
  readonly detail?: HoldDetail | null;
}

/** Expand phase only: the split shape callers not yet moved to `UnifiedHold` still write (removed in M40/01m). */
interface LegacyHold {
  readonly kind: HoldKind;
  readonly reason: HoldReason | null;
}

/** Any wait a move may put a slice under; once every caller writes `UnifiedHold`, the two names become one. */
export type Hold = UnifiedHold | LegacyHold;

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
const UPDATE_SLICE = `UPDATE slices SET state = ?, current_step = ?, hold_code = ?, hold_message = ?, hold_since = ?,
    hold_detail_json = ?, hold_kind = ?, hold_reason = ?, updated_at = ?
  WHERE id = ?`;
const INSERT_EVENT = `INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, from_state, to_state, data_json, at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

/** The one plain sentence each structured hold is told to the owner in. */
function sentenceOf(detail: HoldDetail): string {
  switch (detail.code) {
    case 'no_model':
      return detail.missingSlots.length === 0
        ? `No model is listed for the ${detail.stepName} step`
        : `None of the models listed for the ${detail.stepName} step can run now`;
    case 'no_reviewer':
      return `Every reviewer listed for the ${detail.stepName} step is from the builder's own family (${detail.builderFamily})`;
    case 'quota':
      return `Every runner that can do this step is out of quota (${detail.runners.join(', ')})`;
    case 'needs_decision':
      return detail.summary.trim() || 'A decision is needed before the slice can go on';
    case 'escalation_exhausted':
      return `The ${detail.stepName} step failed after ${detail.attempts} attempts`;
    case 'baseline_failing':
      return detail.summary.trim() || 'The main branch fails its checks';
    case 'check_did_not_run':
      return `The check for the ${detail.stepName} step did not run`;
    case 'merge_failed':
      return 'The slice could not be merged';
  }
}

/** The hold `detail` describes, told in its one sentence. */
export const holdOf = (detail: HoldDetail): UnifiedHold => ({ code: detail.code, reason: sentenceOf(detail), detail });

const LEGACY_CODES: Readonly<Partial<Record<HoldReason['code'], HoldDetail['code']>>> = {
  no_available_model: 'no_model', no_cross_family_reviewer: 'no_reviewer', quota_exhausted: 'quota',
};
const UNIFIED_CODES: Readonly<Partial<Record<HoldCode, HoldReason['code']>>> = {
  no_model: 'no_available_model', no_reviewer: 'no_cross_family_reviewer', quota: 'quota_exhausted',
};
/** Unified codes whose detail the legacy `hold_reason` has a shape for. */
const LEGACY_SHAPED: ReadonlySet<HoldCode> = new Set(['no_model', 'no_reviewer', 'quota', 'needs_decision', 'escalation_exhausted', 'baseline_failing']);

/** The unified hold a legacy one stands for, by the rules of migration 007; a scheduled retry is no hold. */
function fromLegacy({ kind, reason }: LegacyHold): UnifiedHold | null {
  if (kind === 'retrying') return null;
  if (kind === 'stopped') return { code: 'stopped', reason: 'Stopped by the owner' };
  if (reason === null || reason.code === 'owner_requested') {
    if (kind === 'usage') return { code: 'quota', reason: 'Every runner that can do this step is out of quota' };
    if (kind === 'baseline') return { code: 'baseline_failing', reason: 'The main branch fails its checks' };
    return { code: 'owner_requested', reason: reason?.message.trim() || "Held at the owner's request" };
  }
  return holdOf({ ...reason, code: LEGACY_CODES[reason.code] ?? reason.code } as HoldDetail);
}

/** The legacy `hold_kind` and `hold_reason` mirroring `hold`, for view readers not yet on the unified columns. */
function toLegacy(hold: UnifiedHold): LegacyHold {
  if (hold.code === 'stopped') return { kind: 'stopped', reason: null };
  const kind: HoldKind = hold.code === 'quota' ? 'usage' : hold.code === 'baseline_failing' ? 'baseline' : 'owner';
  if (hold.code === 'owner_requested') return { kind, reason: { code: 'owner_requested', message: hold.reason } };
  const shaped = hold.detail && LEGACY_SHAPED.has(hold.code);
  return { kind, reason: shaped ? ({ ...hold.detail, code: UNIFIED_CODES[hold.code] ?? hold.code } as HoldReason) : null };
}

type UnifiedColumns = [string | null, string | null, number | null, string | null];
type HoldRow = [...UnifiedColumns, string | null, string | null];

/** `given` in both shapes: the unified hold it is (null for a scheduled retry) and its legacy mirror. */
const bothShapes = (given: Hold): [UnifiedHold | null, LegacyHold] =>
  'kind' in given ? [fromLegacy(given), given] : [given, toLegacy(given)];

/** The unified hold columns, then the legacy mirror; all null when the slice waits on nothing. */
function holdColumns(given: Hold | null, at: number): HoldRow {
  if (!given) return [null, null, null, null, null, null];
  const [hold, mirror] = bothShapes(given);
  const unified: UnifiedColumns = hold ? [hold.code, hold.reason, at, hold.detail ? JSON.stringify(hold.detail) : null] : [null, null, null, null];
  return [...unified, mirror.kind, mirror.reason ? JSON.stringify(mirror.reason) : null];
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
  conn.prepare(UPDATE_SLICE).run(to, step, ...holdColumns(move.hold ?? null, move.at), move.at, move.sliceId);
  const data = move.data === undefined ? null : JSON.stringify(move.data);
  conn.prepare(INSERT_EVENT).run(
    move.sliceId, move.runId ?? null, move.dispatchId ?? null, move.event,
    row.state, to, data, move.at,
  );
  return to;
}
