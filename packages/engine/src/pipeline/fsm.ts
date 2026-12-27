// The one way a slice's lifecycle row changes: the contract's transition allowlist, checked inside the caller's
// `BEGIN IMMEDIATE`, with its audit event written in the same transaction.
import { assertTransition, describeProblem, ownerLabel, problem, type HoldCode, type LifecycleState, type RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

/** A hold's structured detail, keyed by its unified code, for a screen to act on. */
export type HoldDetail = NonNullable<RpcOutput<'pipeline.slice'>['holdDetail']>;

/** A wait on a slice: its code, a plain sentence for the owner, and the detail a screen can act on. */
export interface UnifiedHold {
  readonly code: HoldCode;
  readonly reason: string;
  readonly detail?: HoldDetail | null;
}

/** Any wait a move may put a slice under. */
export type Hold = UnifiedHold;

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
    hold_detail_json = ?, updated_at = ?
  WHERE id = ?`;
const INSERT_EVENT = `INSERT INTO pipeline_events (slice_id, run_id, dispatch_id, kind, from_state, to_state, data_json, at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

/** A step's name as the owner reads it: "Plan review", never `plan-review`. */
export const stepLabel = (stepName: string): string => ownerLabel('step', stepName);

const toolName = (runner: string): string => ownerLabel('aiTool', runner);

const stepNameOf = (detail: HoldDetail): string => ('stepName' in detail ? detail.stepName : '');

/** A shared reason's sentence followed by what the owner can do about it: the text a hold is stored with. */
export const told = (...args: Parameters<typeof describeProblem>): string => {
  const { body, nextStep } = describeProblem(...args);
  return nextStep === undefined ? body : `${body} ${nextStep}`;
};

/** The one plain sentence each structured hold is told to the owner in; no step slug, family or runner key appears raw. */
function sentenceOf(detail: HoldDetail): string {
  const step = stepLabel(stepNameOf(detail));
  switch (detail.code) {
    case 'no_model':
      return detail.missingSlots.length === 0
        ? told('step_needs_model', { step })
        : `None of the AI models chosen for the “${step}” step can run right now.`;
    case 'no_reviewer':
      return `Every reviewer chosen for the “${step}” step comes from the same AI family as the builder (${toolName(detail.builderFamily)}), so none can give an independent review.`;
    case 'quota':
      return `Every AI tool that can do this step has hit its usage limit (${detail.runners.map(toolName).join(', ')}).`;
    case 'needs_decision':
      return detail.summary.trim() || 'A decision is needed before the slice can go on.';
    case 'escalation_exhausted':
      return told('step_failed_repeatedly', { step, attempts: detail.attempts });
    case 'baseline_failing':
      return detail.summary.trim() || 'The main branch fails its checks, so new work can’t be checked against it.';
    case 'check_did_not_run':
      return `The check for the “${step}” step didn’t run.`;
    case 'merge_failed':
      return told('merge_clash');
  }
}

/** The hold `detail` describes, told in its one sentence. */
export const holdOf = (detail: HoldDetail): UnifiedHold => ({ code: detail.code, reason: sentenceOf(detail), detail });

/** The hold columns `given` is written to; all null when the slice waits on nothing. */
function holdColumns(given: Hold | null, at: number): [string | null, string | null, number | null, string | null] {
  if (!given) return [null, null, null, null];
  return [given.code, given.reason, at, given.detail ? JSON.stringify(given.detail) : null];
}

/**
 * Applies `move` and returns the slice's state after it. Must run inside `conn.transaction()` (it throws outside
 * one), so the move, its event and whatever runtime the caller writes beside it commit or roll back together.
 * Throws when the slice does not exist, is not in `move.from`, or the move is not in the allowlist.
 */
export function writeMove(conn: SqlConnection, move: Move): LifecycleState {
  conn.changed('slices', move.sliceId);
  const row = conn.prepare(SELECT_SLICE).get(move.sliceId) as { state: LifecycleState; step: string | null } | undefined;
  if (!row) throw problem('slice_gone', undefined, `No slice ${move.sliceId}`);
  if (move.from !== undefined && row.state !== move.from) {
    throw problem('slice_changed', undefined, `Slice ${move.sliceId} is ${row.state}, not ${move.from}: ${move.event} does not apply`);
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

/** A move's news: the slice is now held, or done. */
export type Outcome = 'completed' | 'held';

/** Writes down a slice's outcome inside the transaction that makes it; answers what to do once that committed. */
export type Report = (sliceId: string, outcome: Outcome) => () => void;

/**
 * `conn.transaction()` for moves whose news is told: each hold or completion in `heard` that `work` writes is reported
 * inside the same transaction, so the move and its report commit or roll back together.
 */
export function commitMoves<T>(
  conn: SqlConnection, report: Report, heard: readonly Outcome[], work: (write: (move: Move) => LifecycleState) => T,
): T {
  const after: (() => void)[] = [];
  const result = conn.transaction(() => work((move) => {
    const to = writeMove(conn, move);
    const outcome = move.hold ? 'held' : move.to === 'completed' ? 'completed' : null;
    if (outcome && heard.includes(outcome)) after.push(report(move.sliceId, outcome));
    return to;
  }));
  for (const run of after) run();
  return result;
}
