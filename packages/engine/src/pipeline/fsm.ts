// The one way a slice's lifecycle row changes: the contract's transition allowlist, checked inside the caller's
// `BEGIN IMMEDIATE`, with its audit event written in the same transaction.
import { assertTransition, describeProblem, ownerLabel, problem, type HoldCode, type LifecycleState, type RpcOutput, type Workflow } from '@relay-v3/contract';
import { BlobStore, DomainEventsStore, type SqlConnection } from '@relay-v3/storage';
import { auditTargets } from '../events/listeners';
import { tmpdir } from 'node:os';
import { checksSignOffHold, isChecksSignOff } from './acceptance-gate';
import { readSliceDelivery } from './delivery-target';
import { joinBatches, recordOutcome } from './outcomes';

/** A hold's structured detail, keyed by its unified code, for a screen to act on. */
type ProjectedDetail = NonNullable<RpcOutput<'pipeline.slice'>['holdDetail']>;
type SignOff = Omit<Extract<ProjectedDetail, { code: 'owner_requested' }>, 'expectedHold'>;
export type HoldDetail = Exclude<ProjectedDetail, { code: 'owner_requested' }> | SignOff;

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

interface Prior {
  state: LifecycleState;
  step: string | null;
  hold: HoldCode | null;
  milestone: string | null;
  batch: string | null;
}

const SELECT_SLICE = `SELECT state, current_step AS step, hold_code AS hold,
  milestone_id AS milestone, batch_id AS batch FROM slices WHERE id = ?`;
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

const summaryOr = (summary: string, fallback: string): string => summary.trim() || fallback;

function exhaustionReason(detail: Extract<HoldDetail, { code: 'escalation_exhausted' }>, step: string): string {
  if (!detail.repeatedClass) {
    if (detail.findings?.length && !detail.budgetCapReached) return `The reviewer requested changes in “${step}”. Ask Lead to help fix the issues.`;
    return told('step_failed_repeatedly', { step, attempts: detail.attempts });
  }
  const cause = detail.repeatedClass.lane === 'check'
    ? 'The same check failed three times in a row.'
    : 'The same issue blocked three reviews in a row.';
  return `${cause} Ask Lead to find the root cause before trying again.`;
}

/** The one plain sentence each structured hold is told to the owner in; no step slug, family or runner key appears raw. */
function sentenceOf(detail: HoldDetail): string {
  const step = stepLabel(stepNameOf(detail));
  switch (detail.code) {
    case 'owner_requested':
      return checksSignOffHold(detail.checks.map(({ text }) => text).join('; ')).reason;
    case 'no_model':
      return detail.missingSlots.length === 0
        ? told('step_needs_model', { step })
        : `None of the AI models chosen for the “${step}” step can run right now.`;
    case 'no_reviewer':
      return `The builder used ${toolName(detail.builderFamily)}. Edit the workflow to choose a different AI tool for “${step}” so it can review the changes independently.`;
    case 'quota':
      return `Every AI tool that can do this step has hit its usage limit (${detail.runners.map(toolName).join(', ')}).`;
    case 'needs_decision':
      return summaryOr(detail.summary, 'A decision is needed before the slice can go on.');
    case 'escalation_exhausted':
      return exhaustionReason(detail, step);
    case 'baseline_failing':
      return summaryOr(detail.summary, 'The main branch fails its checks, so new work can’t be checked against it.');
    case 'check_did_not_run':
      return `The check for the “${step}” step didn’t run.`;
    case 'merge_failed':
      return told('merge_clash');
  }
}

/** The hold `detail` describes, told in its one sentence. */
export const holdOf = (detail: HoldDetail): UnifiedHold => ({ code: detail.code, reason: sentenceOf(detail), detail });

const OUTSTANDING_CHECKS = `SELECT check_key AS checkId, text, proof, ruled_reason AS reason, ruled_by AS ruledBy, ruled_at AS ruledAt,
    CASE WHEN ruled_by IS NULL AND ruled_at IS NULL AND ruled_reason IS NULL THEN 'unruled' ELSE 'failed' END AS status
  FROM acceptance_checks WHERE slice_id = ? AND met = 0 ORDER BY position, id`;

const SIGN_OFF_PLAN = `SELECT r.pipeline_json AS workflow, settings.target_branch AS branch
  FROM pipeline_runtime AS p JOIN runs AS r ON r.id = p.run_id JOIN project_settings AS settings ON settings.id = 1
  WHERE p.slice_id = ?`;

function signOffDestination(conn: SqlConnection, sliceId: string): SignOff['destination'] {
  const plan = conn.prepare(SIGN_OFF_PLAN).get(sliceId) as { workflow: string; branch: string | null } | undefined;
  if (!plan) throw new Error('Cannot capture check sign-off without a running workflow');
  const workflow = JSON.parse(plan.workflow) as Workflow;
  if (!workflow.steps.some((step) => step.enabled && step.step_type === 'merge')) return { mode: 'no_merge' };
  const delivery = readSliceDelivery(conn, sliceId);
  if (!delivery) throw new Error('Missing delivery settings for check sign-off');
  const { prFix, target, autoMerge } = delivery;
  if (prFix) return { mode: 'pr_fix', number: prFix.number, branch: prFix.branch };
  if (target.mode === 'milestone_branch') {
    const { id, code, branchName } = target.milestone;
    return { mode: target.mode, milestoneId: id, code, branch: branchName };
  }
  const { branch } = plan;
  return target.mode === 'direct' ? { mode: target.mode, branch } : { mode: target.mode, branch, autoMerge };
}

/** Both gates arrive with a compatibility message. Snapshot the rows inside the move, never by parsing that message. */
function snapshotHold(conn: SqlConnection, sliceId: string, hold: Hold | null): Hold | null {
  if (hold?.code !== 'owner_requested' || hold.detail || !isChecksSignOff(hold.reason)) return hold;
  const detail = snapshotSignOff(conn, sliceId);
  return detail.checks.length ? holdOf(detail) : hold;
}

export function snapshotSignOff(conn: SqlConnection, sliceId: string): SignOff {
  const rows = conn.prepare(OUTSTANDING_CHECKS).all(sliceId) as SignOff['checks'][number][];
  return { code: 'owner_requested', kind: 'checks_sign_off', checks: rows.map((row) => ({ ...row })), destination: signOffDestination(conn, sliceId) };
}

/** The hold columns `given` is written to; all null when the slice waits on nothing. */
function holdColumns(given: Hold | null, at: number): [string | null, string | null, number | null, string | null] {
  if (!given) return [null, null, null, null];
  return [given.code, given.reason, at, given.detail ? JSON.stringify(given.detail) : null];
}

/**
 * Applies `move` and returns both sides of the transition. Must run inside `conn.transaction()` (it throws outside
 * one), so the move, its event and whatever runtime the caller writes beside it commit or roll back together.
 * Throws when the slice does not exist, is not in `move.from`, or the move is not in the allowlist.
 */
function applyMove(conn: SqlConnection, move: Move) {
  conn.changed('slices', move.sliceId);
  const row = conn.prepare(SELECT_SLICE).get(move.sliceId) as Prior | undefined;
  if (!row) throw problem('slice_gone', undefined, `No slice ${move.sliceId}`);
  if (move.from !== undefined && row.state !== move.from) {
    throw problem('slice_changed', undefined, `Slice ${move.sliceId} is ${row.state}, not ${move.from}: ${move.event} does not apply`);
  }
  const to = move.to ?? row.state;
  if (to !== row.state) assertTransition(row.state, to);
  const step = move.step === undefined ? row.step : move.step;
  const hold = snapshotHold(conn, move.sliceId, move.hold ?? null);
  conn.prepare(UPDATE_SLICE).run(to, step, ...holdColumns(hold, move.at), move.at, move.sliceId);
  const data = move.data === undefined ? null : JSON.stringify(move.data);
  conn.prepare(INSERT_EVENT).run(
    move.sliceId, move.runId ?? null, move.dispatchId ?? null, move.event,
    row.state, to, data, move.at,
  );
  return { row, to };
}

/** A row in a multi-slice queue or resume. Join the whole set after assigning its final queue origins. */
export function writeMove(conn: SqlConnection, move: Move): LifecycleState {
  return applyMove(conn, move).to;
}

interface MoveContext {
  readonly blobs?: Pick<BlobStore, 'put'>;
  readonly target?: string;
}

type PrepareTargets = (conn: SqlConnection, candidates: Set<string>, at: number) => { readonly reached: readonly string[] };
type Blobs = MoveContext['blobs'];

/** A runner settles one slice per write. Dispatch and step changes alone have no domain effect. */
export function settleMove(conn: SqlConnection, move: Move, context: MoveContext, prepareTargets: PrepareTargets): LifecycleState {
  const { blobs } = context;
  const { row, to } = applyMove(conn, move);
  const { sliceId, at, hold } = move;
  if (row.state === to && row.hold === (hold ? hold.code : null)) return to;

  if (hold && hold.code !== row.hold) {
    const generation = conn.prepare('SELECT wait_generation FROM slices WHERE id = ?').get(sliceId)!.wait_generation;
    events(conn, blobs).record({ kind: 'slice.held', scope: hold.code, subject: sliceId,
      occurrence: String(generation), occurredAt: at, schemaVersion: 1, payload: {} }, []);
    recordOutcome(conn, sliceId, 'held', at, blobs);
  } else if (to === 'completed' && row.state !== to) {
    complete(conn, move, row, context, prepareTargets);
  } else if (to === 'planned') {
    recordOutcome(conn, sliceId, 'put back', at, blobs);
  }
  if (row.hold && !hold && resumesBatch(to)) {
    joinBatches(conn, [sliceId], at, 'resume');
  }
  return to;
}

function resumesBatch(state: LifecycleState): boolean {
  return state === 'active' || state === 'queued' || state === 'completed';
}

// Inline facts only. Large closing reports are stored by recordOutcome.
function events(conn: SqlConnection, blobs: Blobs): DomainEventsStore {
  return new DomainEventsStore(conn, blobs instanceof BlobStore ? blobs : new BlobStore(tmpdir(), 0));
}

// recordOutcome owns the standalone Quick fact and its Lead receipt. Attach the audit
// to that same occurrence before the completion transaction can commit.
function subscribeQuick(conn: SqlConnection, sliceId: string, runId: string): void {
  const [audit] = auditTargets(conn, 'after_merge');
  if (!audit) return;
  conn.prepare(`INSERT INTO event_deliveries (event_id, listener, destination, config_revision, due_at)
    SELECT event_id, ?, ?, ?, occurred_at FROM domain_events
    WHERE kind = 'slice.completed' AND subject = ? AND occurrence = ?`)
    .run(audit.listener, audit.destination, audit.configRevision, sliceId, runId);
}

function closedTogether(conn: SqlConnection, batch: string, milestone: string, runId: string): boolean {
  return !conn.prepare('SELECT 1 FROM slices WHERE batch_id = ? LIMIT 1').get(batch)
    && conn.prepare("SELECT 1 FROM domain_events WHERE kind = 'milestone.completed' AND subject = ? AND occurrence = ?").get(milestone, runId) !== undefined;
}

function complete(conn: SqlConnection, { sliceId, at, runId }: Move, { milestone, batch }: Prior, { blobs, target }: MoveContext, prepareTargets: PrepareTargets): void {
  if (!runId) throw new Error('A completion needs its run');
  const store = events(conn, blobs);
  const grouped = batch !== null && conn.prepare('SELECT 1 FROM slices WHERE batch_id = ? AND id <> ? LIMIT 1').get(batch, sliceId) !== undefined;
  // A standalone Quick's completion is itself the summary captured by recordOutcome.
  if (milestone || grouped) {
    store.record({ kind: 'slice.completed', scope: milestone ? 'milestone' : 'batch', subject: sliceId,
      occurrence: runId, occurredAt: at, schemaVersion: 1, payload: { milestone, batch } }, auditTargets(conn, 'after_merge'));
  }
  const reached = milestone && prepareTargets(conn, new Set([milestone]), at).reached.length > 0;
  recordOutcome(conn, sliceId, 'completed', at, blobs);
  if (!milestone) {
    if (!grouped) subscribeQuick(conn, sliceId, runId);
    return;
  }

  // A simultaneous close combines the two sections in the milestone's mail. Keep the batch fact independently.
  if (grouped && closedTogether(conn, batch, milestone, runId)) {
    store.record({ kind: 'batch.completed', subject: batch, occurrence: batch, occurredAt: at,
      schemaVersion: 1, payload: { milestone, runId } }, []);
  }
  if (reached) {
    store.record({ kind: 'milestone.target_reached', subject: milestone, occurrence: runId, occurredAt: at,
      schemaVersion: 1, payload: { target } }, auditTargets(conn, 'milestone_completed'));
  }
}
