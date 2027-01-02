// What the pipeline needs after a crash, read and written in `project.db`: the slice's `pipeline_runtime` row, its
// run (with the workflow snapshot it started on) and its step dispatches. Every write here runs inside the caller's
// `BEGIN IMMEDIATE`, beside the lifecycle move it belongs to; nothing the runner needs lives only in memory.
import { isId, type DispatchHandoffKind, type DispatchId, type HoldCode, type StoredDispatchCostSource, type LifecycleState, type ReviewVerdict, type SliceHold, type StepFailureKind, type StepSlotConfig, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { EfficiencyStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { approves, type CheckRuling, type LookClosely } from './dual-review';
import { MERGE_REPAIR_STEP_NAMES } from '@relay-v3/contract';
import type { HoldDetail } from './fsm';
import type { RepairLane } from './policy';

/**
 * A route a step was dispatched on, kept so a retry or repair moves on to the next model in its fallback list;
 * `executionFailed` when its runner could not run the step at all (a review with no verdict): never dispatched again.
 */
export interface TriedRoute {
  readonly step: string;
  readonly route: StepSlotConfig;
  readonly executionFailed?: true;
}

/** The durable counters of one slice in flight. */
export interface Counters {
  /** Retries used on the current step; back to 0 when the step changes. */
  readonly retryCount: number;
  /** Every failed dispatch of the slice, across runs. */
  readonly failureCount: number;
  readonly lastRetryAt: number | null;
  /** While a retry backs off: when it may be dispatched. */
  readonly nextRetryAt: number | null;
  readonly triedRoutes: readonly TriedRoute[];
  /** The one replan, once it has run. */
  readonly replanDispatchId: string | null;
  /** The slice's place in the merge queue, from reaching its merge step until it merges. */
  readonly mergeQueueSeq: number | null;
  /** Merge-conflict resolutions run since the owner last retried. */
  readonly conflictResolutions: number;
  /** Post-rebase repairs run since the owner last retried. */
  readonly rebaseRepairs: number;
  /** Repairs of failed checks run since the owner last retried. */
  readonly checkRepairs: number;
  /** Repairs of review findings run since the owner last retried. */
  readonly reviewRepairs: number;
  /** The lane of the repair last scheduled, or null before any. */
  readonly repairLane: RepairLane | null;
  readonly settled: Readonly<Record<RepairLane, readonly string[]>>;
}

/** One slice in flight: its lifecycle row, its counters and the workflow snapshot its run started on. */
export interface SliceRuntime extends Counters {
  readonly sliceId: string;
  /** Null for a standalone quick task. */
  readonly milestoneId: string | null;
  readonly state: LifecycleState;
  readonly currentStep: string | null;
  /** The slice's one active hold, or null while nothing holds it. */
  readonly hold: SliceHold | null;
  readonly holdDetail: HoldDetail | null;
  readonly runId: string;
  readonly workflow: Workflow;
}

/** What a finished dispatch ran on and spent. */
export interface DispatchEnd {
  readonly outcome: 'succeeded' | 'failed';
  readonly route: StepSlotConfig | null;
  readonly verdict: ReviewVerdict | null;
  readonly error: string | null;
  /** What the step said it did (its last output, or why it failed). */
  readonly summary: string | null;
  /** A reviewer's findings, kept for the repair that applies them. */
  readonly findings: readonly string[] | null;
  /** How a failed dispatch failed, when its adapter knew. */
  readonly failureKind?: StepFailureKind | null;
  /** The commit a build or repair left its worktree on, and that worktree. */
  readonly headCommit: string | null;
  readonly worktreeId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Where `costUsd` came from; a positive cost given without one is the runner's own (reported). */
  readonly costSource?: StoredDispatchCostSource | null;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly activeMs?: number;
  readonly waitMs?: number;
  readonly heldMs?: number;
  readonly telemetryQuality?: 'full' | 'partial' | null;
}

interface SettledRollup {
  readonly runId: string; readonly inputTokens: number; readonly outputTokens: number;
  readonly cacheReadTokens: number; readonly cacheWriteTokens: number; readonly thoughtTokens: number;
  readonly costUsd: number; readonly activeMs: number; readonly waitMs: number; readonly heldMs: number;
}

/** What a step has spent across its dispatches in a run since its last retry: the budget a cap is checked against. */
export interface Spend {
  readonly dispatches: number;
  readonly tokens: number;
  readonly costUsd: number;
}

/** One milestone decision, as a reviewer is shown it. */
/** A dispatch as it ended elsewhere (the watchdog reaped it, say), with a merge's live phase and what its check ran on. */
export interface DispatchState {
  readonly outcome: string | null;
  readonly error: string | null;
  readonly mergePhase: string | null;
  readonly checked: number | null;
  readonly basis: 'as_built' | 'rebased' | null;
}

export interface Decision {
  readonly n: number;
  readonly sentence: string;
  readonly reason: string;
}

/**
 * Where a dispatch sits in a parallel round, kept in `config_json` (no table): `round` ties the lanes that ran side by side,
 * `lane` is the lane's 0-based slot, and `firstTry` is false for a fallback a crashed lane was reopened on.
 */
export interface LaneTag {
  readonly round: string;
  readonly lane: number;
  readonly firstTry: boolean;
}

/** The deadlines a dispatch carries in `config_json`, so the watchdog judges it without its workflow. */
export interface DispatchDeadlines {
  readonly timeoutMs: number | null;
  readonly idleTimeoutMs: number | null;
}

const SELECT_RUNTIME = `SELECT s.id AS sliceId, s.milestone_id AS milestoneId, s.state, s.current_step AS currentStep,
    s.hold_code AS holdCode, s.hold_message AS holdMessage, s.hold_since AS holdSince, s.hold_detail_json AS holdDetailJson,
    p.run_id AS runId, p.retry_count AS retryCount, p.failure_count AS failureCount,
    p.last_retry_at AS lastRetryAt, p.next_retry_at AS nextRetryAt, p.tried_routes_json AS triedRoutes,
    p.replan_dispatch_id AS replanDispatchId, p.merge_queue_seq AS mergeQueueSeq, p.conflict_resolutions AS conflictResolutions,
    p.rebase_repairs AS rebaseRepairs, p.check_repairs AS checkRepairs, p.review_repairs AS reviewRepairs, p.repair_lane AS repairLane,
    p.settled_check_json AS settledCheck, p.settled_review_json AS settledReview, r.pipeline_json AS workflow
  FROM slices AS s JOIN pipeline_runtime AS p ON p.slice_id = s.id JOIN runs AS r ON r.id = p.run_id
  WHERE s.id = ?`;

/** `SELECT_RUNTIME`'s row: the hold in its four columns, the JSON columns as text. */
type RuntimeRow = Omit<SliceRuntime, 'hold' | 'holdDetail' | 'triedRoutes' | 'workflow' | 'settled'> & {
  settledCheck: string;
  settledReview: string;
  holdCode: HoldCode | null;
  holdMessage: string | null;
  holdSince: number | null;
  holdDetailJson: string | null;
  triedRoutes: string;
  workflow: string;
};

/** The run is Lead's to hear about when a Lead session queued its slice. */
const INSERT_RUN = `INSERT INTO runs (id, slice_id, lead_session_id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind,
    slice_kind, created_at, updated_at)
  SELECT ?, id, queued_by_session_id, title, ?, 'active', ?, ?, ?, slice_kind, ?, ? FROM slices WHERE id = ?`;

/** A new run keeps the slice's failure count and its replan; everything scoped to a run (merge recoveries too) starts over. */
const UPSERT_RUNTIME = `INSERT INTO pipeline_runtime (slice_id, run_id, updated_at) VALUES (?, ?, ?)
  ON CONFLICT (slice_id) DO UPDATE SET run_id = excluded.run_id, retry_count = 0, tried_routes_json = '[]',
    last_retry_at = NULL, next_retry_at = NULL, merge_queue_seq = NULL, conflict_resolutions = 0, rebase_repairs = 0,
    check_repairs = 0, review_repairs = 0, repair_lane = NULL, settled_check_json = '[]', settled_review_json = '[]', updated_at = excluded.updated_at`;

const UPDATE_COUNTERS = `UPDATE pipeline_runtime SET retry_count = ?, failure_count = ?, last_retry_at = ?, next_retry_at = ?,
    tried_routes_json = ?, replan_dispatch_id = ?, merge_queue_seq = ?, conflict_resolutions = ?, rebase_repairs = ?,
    check_repairs = ?, review_repairs = ?, repair_lane = ?, settled_check_json = ?, settled_review_json = ?, updated_at = ?
  WHERE slice_id = ?`;

const END_RUN = 'UPDATE runs SET state = ?, updated_at = ?, ended_at = ? WHERE id = ?';
const REOPEN_RUN = "UPDATE runs SET state = 'active', updated_at = ?1, ended_at = NULL WHERE id = ?2 AND ended_at IS NOT NULL";

const NEXT_ATTEMPT = 'SELECT coalesce(max(attempt), 0) + 1 AS n FROM step_dispatches WHERE run_id = ? AND step_name = ?';

/** The step's rounds so far in the run, numbered as `annotateParallelDispatches` does: an untagged dispatch is a round of its own. */
const ROUND_COUNT = `SELECT count(DISTINCT coalesce(json_extract(config_json, '$.round'), id)) AS n FROM step_dispatches WHERE run_id = ? AND step_name = ?`;

const INSERT_DISPATCH = `INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, config_json,
    workflow_id, workflow_slug, workflow_kind, slice_kind, created_at, updated_at)
  SELECT ?, id, ?, ?, ?, ?, 'running', ?, workflow_id, workflow_slug, workflow_kind, slice_kind, ?, ? FROM runs WHERE id = ?`;

const FINISH_DISPATCH = `UPDATE step_dispatches SET state = 'ended', outcome = ?, runner_kind = ?, model_id = ?, effort = ?,
    speed = ?, verdict = ?, failure_kind = ?, last_error = ?, summary = ?, findings_json = coalesce(?, findings_json), head_commit = ?, worktree_id = ?,
    input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, thought_tokens = ?, cost_usd = ?, cost_source = ?,
    active_ms = coalesce(?, max(0, ? - created_at)), wait_ms = ?, held_ms = ?, telemetry_quality = ?, updated_at = ?, ended_at = ?
  WHERE id = ? AND ended_at IS NULL
  RETURNING run_id AS runId, input_tokens AS inputTokens, output_tokens AS outputTokens,
    cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
    cost_usd AS costUsd, active_ms AS activeMs, wait_ms AS waitMs, held_ms AS heldMs`;

const END_DISPATCHES = `UPDATE step_dispatches SET state = 'ended', outcome = ?, last_error = ?, updated_at = ?, ended_at = ?
  WHERE id IN (SELECT value FROM json_each(?)) AND ended_at IS NULL`;

const VERDICT = 'SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?';
/** One reviewer's recorded ruling. */
export interface RecordedVerdict {
  readonly verdict: ReviewVerdict;
  readonly summary: string | null;
  readonly findings?: readonly string[];
}
/** Marks every dispatch of an interrupted dual-review round as `interrupted`, even a lane that finished before its peer was stopped. */
const INTERRUPT_DISPATCHES = `UPDATE step_dispatches SET state = 'ended', outcome = 'interrupted', last_error = ?, updated_at = ?, ended_at = coalesce(ended_at, ?)
  WHERE id IN (SELECT value FROM json_each(?))`;

/**
 * Writes a dual review's merged verdict, findings and summary onto the primary dispatch (whose telemetry was already recorded
 * when its lane ended). `$.merged` marks it as the round's ruling for a tie on `ended_at`; `$.own` keeps the reviewer's own
 * findings and summary (read before the overwrite) so its re-review verifies only what it found itself.
 */
const WRITE_MERGED_RULING = `UPDATE step_dispatches SET verdict = ?, findings_json = ?, summary = ?, updated_at = ?, ended_at = max(coalesce(ended_at, ?), ?),
    config_json = json_set(coalesce(config_json, '{}'), '$.merged', 1, '$.own', json_object('findings', json(coalesce(findings_json, '[]')), 'summary', summary,
      'defectKeys', json(coalesce(json_extract(config_json, '$.defectKeys'), '[]'))), '$.defectKeys', json(?))
  WHERE id = ?`;

/** Every lane of the dual-review rounds the dispatches in `?` belong to (`step_dispatches_run_created` seeks each run). */
const ROUND_LANES = `SELECT DISTINCT lane.id FROM step_dispatches AS orphan
  JOIN step_dispatches AS lane ON lane.run_id = orphan.run_id AND lane.step_name = orphan.step_name
    AND json_extract(lane.config_json, '$.round') = json_extract(orphan.config_json, '$.round')
  WHERE orphan.id IN (SELECT value FROM json_each(?)) AND json_extract(orphan.config_json, '$.round') IS NOT NULL`;

const BLOCKERS = `SELECT ids.value AS dispatchId, CASE WHEN ?1 = 'review' THEN json_extract(d.config_json, '$.defectKeys')
    WHEN json_extract(d.config_json, '$.commandEvidence.outcome') = 'tests_failed' THEN json_extract(d.config_json, '$.commandEvidence.keys')
    ELSE json_extract(d.config_json, '$.mergeCheck.guardKeys') END AS keys
  FROM json_each(?2) AS ids LEFT JOIN step_dispatches AS d ON d.id = ids.value ORDER BY ids.key`;

const CHECK_RULINGS = `SELECT id, verdict, json_extract(config_json, '$.defectKeys') AS keys, json_extract(config_json, '$.checkRulings') AS rulings FROM step_dispatches WHERE id IN (SELECT value FROM json_each(?))`;

const LANE_LOOK_CLOSELY = `SELECT id, model_id AS model, json_extract(config_json, '$.lookClosely') AS looks FROM step_dispatches WHERE id IN (SELECT value FROM json_each(?))`;
const SET_LOOK_CLOSELY = `UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.lookClosely', json(?)) WHERE id = ?`;

const APPLY_CHECK_RULING = `UPDATE acceptance_checks SET met = ?, ruled_reason = ?, ruled_at = ?, ruled_by = ?
  WHERE slice_id = ? AND check_key = ? RETURNING id`;

/** The latest judged review per route of a run's review step (`step_dispatches_run_created` seeks the run), newest verdict first among equals. */
const LATEST_REVIEW_PER_ROUTE = `SELECT d.runner_kind AS runner, d.model_id AS model, d.effort, d.speed, d.verdict FROM step_dispatches AS d
  WHERE d.run_id = ?1 AND d.step_name = ?2 AND d.verdict IS NOT NULL AND d.outcome IS NOT 'interrupted' AND d.rowid = (
    SELECT max(e.rowid) FROM step_dispatches AS e WHERE e.run_id = d.run_id AND e.step_name = d.step_name
      AND e.verdict IS NOT NULL AND e.outcome IS NOT 'interrupted'
      AND e.runner_kind IS d.runner_kind AND e.model_id IS d.model_id AND e.effort IS d.effort AND e.speed IS d.speed)`;

const MARK_REPAIR = 'UPDATE step_dispatches SET required_repair = 1 WHERE id = ?';

const HEARTBEAT = 'UPDATE step_dispatches SET last_heartbeat_at = ? WHERE id = ? AND ended_at IS NULL';

/** How a dispatch ended, and for a merge what it was doing (`$.mergePhase`) and what its check ran on (`$.mergeCheck.basis`). */
const DISPATCH_END = `SELECT outcome, last_error AS error, json_extract(config_json, '$.mergePhase') AS mergePhase,
  json_extract(config_json, '$.checked') AS checked, json_extract(config_json, '$.mergeCheck.basis') AS basis FROM step_dispatches WHERE id = ?`;

/** The route is stamped when a model step is routed, so a dispatch the watchdog reaps still says which model hung. */
const STAMP_ROUTE = 'UPDATE step_dispatches SET runner_kind = ?, model_id = ?, effort = ?, speed = ? WHERE id = ? AND ended_at IS NULL';
const STAMPED_ROUTE = 'SELECT runner_kind AS runner, model_id AS model, effort, speed FROM step_dispatches WHERE id = ? AND runner_kind IS NOT NULL';

const DEADLINES = `SELECT id, config_json AS config FROM step_dispatches WHERE id IN (SELECT value FROM json_each(?))`;

/**
 * Dispatch `d` of run `?1` was opened since the owner last retried the run (including retrying with feedback or
 * requesting changes at a gate): each starts a fresh repair and budget window. Ordered by event id, never by clock,
 * so a dispatch at the very moment of the retry falls on the right side.
 */
const SINCE_RETRY = openedSince("'retry', 'owner_feedback', 'gate_changes_requested'");
/** As `SINCE_RETRY`, or since the owner accepted a held step: that answers the hold two losses led to, but buys no new budget. */
const SINCE_ANSWER = openedSince("'retry', 'owner_feedback', 'gate_changes_requested', 'accepted'");

function openedSince(kinds: string): string {
  return `EXISTS (SELECT 1 FROM pipeline_events AS e WHERE e.dispatch_id = d.id AND e.kind = 'dispatch'
  AND e.id > (SELECT coalesce(max(r.id), 0) FROM pipeline_events AS r WHERE r.run_id = ?1 AND r.kind IN (${kinds})))`;
}

/** Why a dispatch whose link to its worker was lost ended \`interrupted\`: what the loss queries below match on. */
export const WORKER_LOST = 'The link to the worker was lost, so the step runs again';
/** Losses of run `?1` since the owner last retried it or accepted a step; a dual review's round is one. */
const WORKER_LOSSES = `SELECT count(DISTINCT coalesce(json_extract(d.config_json, '$.round'), d.id)) AS n FROM step_dispatches AS d
  WHERE d.run_id = ?1 AND d.outcome = 'interrupted' AND d.last_error = ?2 AND ${SINCE_ANSWER}`;
const LAST_ENDED_LOST_WORKER = `SELECT outcome = 'interrupted' AND last_error IS ?3 AS lost FROM step_dispatches
  WHERE run_id = ?1 AND step_name = ?2 AND ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT 1`;

const SPENT = `SELECT count(*) AS dispatches, total(d.input_tokens + d.output_tokens) AS tokens, total(d.cost_usd) AS costUsd
  FROM step_dispatches AS d WHERE d.run_id = ?1 AND d.step_name = ?2 AND ${SINCE_RETRY}`;

const NEXT_MERGE_SEQ = 'SELECT coalesce(max(merge_queue_seq), 0) + 1 AS n FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL';
const MERGE_HEAD = 'SELECT min(merge_queue_seq) AS n FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL';

/**
 * Whether a merge repair of run `?1` since its latest review strayed out of scope (`repair_scope_warning`): its build
 * is reviewed again before it merges. Seeks the run's dispatches by step, then each one's events.
 */
const MERGE_REPAIR_LIST = MERGE_REPAIR_STEP_NAMES.map((name) => `'${name}'`).join(', ');
const RECOVERY_SCOPE_WARNED = `SELECT EXISTS (SELECT 1 FROM step_dispatches AS d JOIN pipeline_events AS e ON e.dispatch_id = d.id
    WHERE d.run_id = ?1 AND d.step_name IN (${MERGE_REPAIR_LIST}) AND e.kind = 'repair_scope_warning'
      AND d.rowid > (SELECT coalesce(max(v.rowid), 0) FROM step_dispatches AS v WHERE v.run_id = ?1 AND v.step_type = 'review')) AS warned`;

const DECISIONS = 'SELECT n, sentence, reason FROM decisions WHERE milestone_id = ? ORDER BY n';

const ACTIVE_SLICES = "SELECT id FROM slices WHERE state = 'active' AND hold_code IS NULL ORDER BY updated_at";

/**
 * Open ad-hoc coordinated runs (no slice, release or workflow) are legacy: coordinated workers are retired, so an
 * upgrading host closes them. Slices, releases and playbook/A-B runs (`workflow_kind` set) resume themselves instead.
 */
const CLOSE_LEGACY_COORD_RUNS = `UPDATE runs SET state = 'stopped', updated_at = ?1, ended_at = coalesce(ended_at, ?1)
  WHERE ended_at IS NULL AND slice_id IS NULL AND release_id IS NULL AND workflow_kind IS NULL
  RETURNING id`;
const SAVE_RUN_PLAN = 'UPDATE runs SET pipeline_json = ?, updated_at = ? WHERE id = ?';
const CLOSE_NON_CHAT_TURNS = `UPDATE turns SET state = 'stopped', stop_reason = coalesce(stop_reason, 'The engine restarted while this turn ran'),
    ended_at = coalesce(ended_at, ?1)
  WHERE state = 'running' AND EXISTS (
    SELECT 1 FROM sessions AS s WHERE s.id = turns.session_id AND (s.dispatch_id IS NOT NULL OR s.parent_session_id IS NOT NULL)
  )
  RETURNING id`;
/**
 * Open releases `running` or `awaiting_gate` with no open run have nothing to drive them (their run was dismissed or
 * closed under them): they wait again as `pending` with any stale `publishPhase` cleared, to be prepared afresh.
 * Through `releases_open` and `runs_release`.
 */
const RUNLESS_RELEASES = `UPDATE releases SET state = 'pending',
    data_json = CASE WHEN json_valid(data_json) THEN json_remove(data_json, '$.publishPhase', '$.publishDetail') ELSE data_json END,
    updated_at = ?1
  WHERE released_at IS NULL AND state IN ('running', 'awaiting_gate')
    AND NOT EXISTS (SELECT 1 FROM runs AS u WHERE u.release_id = releases.id AND u.ended_at IS NULL)
  RETURNING id`;
const CLOSE_NON_CHAT_SESSIONS = `UPDATE sessions SET state = 'closed', updated_at = ?1, ended_at = coalesce(ended_at, ?1)
  WHERE ended_at IS NULL AND (dispatch_id IS NOT NULL OR parent_session_id IS NOT NULL) AND state <> 'closed'
  RETURNING id`;

type TurnTotals = ReturnType<EfficiencyStore['dispatchTelemetry']>;

/** A dispatch settled outside the pipeline takes its turns' totals as they are, overwriting what an earlier rollup wrote. */
const ROLL_UP_TURNS = `UPDATE step_dispatches SET input_tokens = ?, output_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?,
    thought_tokens = ?, cost_usd = ?, cost_source = ?, active_ms = ?, wait_ms = ?, telemetry_quality = ?
  WHERE id = ?`;

/**
 * Rolls the tokens, cost (and where it came from) and time of every turn dispatch `dispatchId` ran onto its row, for
 * dispatches no `finishDispatch` settles: Lead's workers and release steps. Idempotent; nothing when it ran no turn.
 * Runs inside the caller's transaction.
 */
export function rollUpTurns(conn: SqlConnection, dispatchId: string): void {
  const t = new EfficiencyStore(conn).dispatchTelemetry(dispatchId);
  if (t.turnCount === 0) return;
  conn.prepare(ROLL_UP_TURNS).run(t.inputTokens, t.outputTokens, t.cacheReadTokens, t.cacheWriteTokens, t.thoughtTokens,
    t.costUsd, t.costSource, t.activeMs, t.waitMs, t.telemetryQuality, dispatchId);
  conn.changed('step_dispatches', dispatchId);
}

/** A handoff longer than this lives in `blobs/` (named by `handoff_blob_hash`); a shorter one stays in `config_json`. */
const HANDOFF_INLINE_BYTES = 2048;
const HANDOFF_PREVIEW_BYTES = 300;

/** The handoff `$.handoff` keeps: its kind, size and preview, plus the whole text only when it is short. */
interface StoredHandoff {
  readonly kind: DispatchHandoffKind;
  readonly tokens: number;
  readonly preview: string;
  readonly fromStep: string | null;
  readonly inlineText?: string;
}

const SET_HANDOFF = `UPDATE step_dispatches SET handoff_blob_hash = ?, config_json = json_set(coalesce(config_json, '{}'), '$.handoff', json(?)) WHERE id = ?`;

/** `text` cut to at most `max` UTF-8 bytes, never mid-character. */
function clipUtf8(text: string, max: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max) return text;
  return buffer.subarray(0, max).toString('utf8').replace(/\uFFFD+$/u, '');
}

/**
 * Keeps what step `dispatchId` was handed by the one before it: a preview and size in `config_json` for the lists, and the
 * whole text inline when short, else in a blob named by `handoff_blob_hash` (so the orphan sweep keeps it). The blob is
 * written before the transaction, never inside it. Call outside a transaction.
 */
export function recordDispatchHandoff(
  conn: SqlConnection, blobs: Pick<BlobStore, 'put'>, dispatchId: string, input: { kind: DispatchHandoffKind; text: string; fromStep: string | null },
): void {
  const { kind, text, fromStep } = input;
  const external = Buffer.byteLength(text, 'utf8') > HANDOFF_INLINE_BYTES;
  const hash = external ? blobs.put(text).hash : null;
  const stored: StoredHandoff = { kind, tokens: Math.ceil(text.length / 4), preview: clipUtf8(text, HANDOFF_PREVIEW_BYTES), fromStep, ...(external ? {} : { inlineText: text }) };
  conn.transaction(() => {
    conn.prepare(SET_HANDOFF).run(hash, JSON.stringify(stored), dispatchId);
    conn.changed('step_dispatches', dispatchId);
  });
}

interface RouteRow { runner: StepSlotConfig['runner']; model: string; effort: StepSlotConfig['effort'] | null; speed: StepSlotConfig['speed'] | null }
const slotOfRow = (row: RouteRow): StepSlotConfig => ({ runner: row.runner, model: row.model, ...(row.effort ? { effort: row.effort } : {}), ...(row.speed ? { speed: row.speed } : {}) });

const routeCols = (r: StepSlotConfig | null) => [r?.runner ?? null, r?.model ?? null, r?.effort ?? null, r?.speed ?? null] as const;

const NO_TURNS: TurnTotals = {
  turnCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  thoughtTokens: 0, costUsd: 0, costSource: null, activeMs: 0, waitMs: 0, telemetryQuality: null,
};
const positive = (n: number | undefined): number | null => (n !== undefined && n > 0 ? n : null);
const pickCount = (direct: number | undefined, fromTurns: number): number => positive(direct) ?? positive(fromTurns) ?? direct ?? 0;

function resolveDispatchMeasures(turns: TurnTotals, end: DispatchEnd) {
  const fromTurns = turns.turnCount > 0 ? turns : NO_TURNS;
  return {
    inputTokens: positive(fromTurns.inputTokens) ?? end.inputTokens,
    outputTokens: positive(fromTurns.outputTokens) ?? end.outputTokens,
    cacheReadTokens: pickCount(end.cacheReadTokens, fromTurns.cacheReadTokens),
    cacheWriteTokens: pickCount(end.cacheWriteTokens, fromTurns.cacheWriteTokens),
    thoughtTokens: pickCount(end.thoughtTokens, fromTurns.thoughtTokens),
    ...(positive(end.costUsd) !== null
      ? { costUsd: end.costUsd, costSource: end.costSource ?? 'reported' }
      : { costUsd: turns.costUsd, costSource: turns.costSource }),
    activeMs: positive(end.activeMs) ?? positive(fromTurns.activeMs),
    waitMs: pickCount(end.waitMs, fromTurns.waitMs),
    heldMs: end.heldMs ?? 0,
    telemetryQuality: end.telemetryQuality !== undefined ? end.telemetryQuality : turns.telemetryQuality,
  };
}

/** Reads and writes one `project.db`'s pipeline runtime; each method is one indexed statement. */
export class RuntimeStore {
  private readonly efficiency: EfficiencyStore;

  constructor(private readonly conn: SqlConnection) {
    this.efficiency = new EfficiencyStore(conn);
  }

  /** The slice in flight, or undefined when it has never been started. */
  load(sliceId: string): SliceRuntime | undefined {
    const row = this.conn.prepare(SELECT_RUNTIME).get(sliceId) as RuntimeRow | undefined;
    if (!row) return undefined;
    const { holdCode, holdMessage, holdSince, holdDetailJson, settledCheck, settledReview, ...rest } = row;
    // The three are set together or not at all (migration 007's CHECK).
    const hold = holdCode === null ? null : { code: holdCode, reason: holdMessage as string, since: holdSince as number };
    const detail = holdDetailJson === null ? null : JSON.parse(holdDetailJson) as HoldDetail | null;
    const holdDetail = detail?.code === holdCode ? detail : null;
    const settled = { check: JSON.parse(settledCheck) as string[], review: JSON.parse(settledReview) as string[] };
    return { ...rest, settled, hold, holdDetail, triedRoutes: JSON.parse(row.triedRoutes) as TriedRoute[], workflow: JSON.parse(row.workflow) as Workflow };
  }

  /** Starts a run of `workflow` for the slice, snapshotting the workflow into `runs.pipeline_json`; returns its id. */
  openRun(sliceId: string, workflow: Workflow, at: number): string {
    const runId = randomUUID();
    this.conn.prepare(INSERT_RUN).run(runId, JSON.stringify(workflow), workflow.id, workflow.slug, workflow.kind, at, at, sliceId);
    this.conn.prepare(UPSERT_RUNTIME).run(sliceId, runId, at);
    this.conn.changed('runs', runId);
    return runId;
  }

  endRun(runId: string, state: 'completed' | 'replanned', at: number): void {
    this.conn.prepare(END_RUN).run(state, at, at, runId);
  }

  reopenRun(runId: string, at: number): void {
    if (Number(this.conn.prepare(REOPEN_RUN).run(at, runId).changes) > 0) this.conn.changed('runs', runId);
  }

  saveCounters(sliceId: string, counters: Counters, at: number): void {
    const c = counters;
    this.conn.prepare(UPDATE_COUNTERS).run(
      c.retryCount, c.failureCount, c.lastRetryAt, c.nextRetryAt, JSON.stringify(c.triedRoutes),
      c.replanDispatchId, c.mergeQueueSeq, c.conflictResolutions, c.rebaseRepairs,
      c.checkRepairs, c.reviewRepairs, c.repairLane, JSON.stringify(c.settled.check), JSON.stringify(c.settled.review), at, sliceId,
    );
  }

  /** Opens the next attempt of `step` in the run; `lane` tags a parallel lane (see `LaneTag`), a single-model dispatch has none. Returns its id and attempt number. */
  openDispatch(runId: string, step: WorkflowStep, at: number, lane?: LaneTag): { id: DispatchId; attempt: number } {
    const id = randomUUID();
    if (!isId('dispatch', id)) throw new Error(`randomUUID gave a non-canonical id ${id}`);
    const { n: attempt } = this.conn.prepare(NEXT_ATTEMPT).get(runId, step.step_name) as { n: number };
    const deadlines: DispatchDeadlines & Partial<LaneTag> = {
      timeoutMs: step.timeout_ms, idleTimeoutMs: step.idle_timeout_ms, ...lane,
    };
    this.conn.prepare(INSERT_DISPATCH).run(
      id, step.step_name, step.step_type, step.role ?? null, attempt, JSON.stringify(deadlines), at, at, runId,
    );
    this.conn.changed('step_dispatches', id);
    return { id, attempt };
  }

  /** How many rounds of the step the run has opened, so the newest one's number. */
  roundCount(runId: string, stepName: string): number {
    return (this.conn.prepare(ROUND_COUNT).get(runId, stepName) as { n: number }).n;
  }

  /** Records how a dispatch ended and rolls its time, token and cost totals onto the parent slice. False when already ended. */
  finishDispatch(id: string, end: DispatchEnd, at: number): boolean {
    const turns = end.telemetryQuality !== undefined ? NO_TURNS : this.efficiency.dispatchTelemetry(id);
    const m = resolveDispatchMeasures(turns, end);
    const findings = end.findings ? JSON.stringify(end.findings) : null;
    const settled = this.conn.prepare(FINISH_DISPATCH).get(
      end.outcome, ...routeCols(end.route), end.verdict, end.failureKind ?? null, end.error, end.summary, findings, end.headCommit, end.worktreeId,
      m.inputTokens, m.outputTokens, m.cacheReadTokens, m.cacheWriteTokens, m.thoughtTokens, m.costUsd, m.costSource,
      m.activeMs, at, m.waitMs, m.heldMs, m.telemetryQuality, at, at, id,
    ) as SettledRollup | undefined;
    if (!settled) return false;
    this.efficiency.addSliceRollup(settled.runId, settled, at);
    return true;
  }

  /** Ends every still-running dispatch among `ids` with `outcome`; returns how many it ended. */
  endDispatches(ids: readonly string[], outcome: 'interrupted' | 'timed_out', error: string, at: number): number {
    if (ids.length === 0) return 0;
    return Number(this.conn.prepare(END_DISPATCHES).run(outcome, error, at, at, JSON.stringify(ids)).changes);
  }

  /** How many times the run has lost the link to a worker since the owner last retried it or accepted a step. */
  workerLosses(runId: string): number {
    return (this.conn.prepare(WORKER_LOSSES).get(runId, WORKER_LOST) as { n: number }).n;
  }

  /** Whether the step's latest ended dispatch lost its worker. */
  lostWorker(runId: string, stepName: string): boolean {
    return (this.conn.prepare(LAST_ENDED_LOST_WORKER).get(runId, stepName, WORKER_LOST) as { lost: number } | undefined)?.lost === 1;
  }

  /** Marks every dispatch in `ids` as `interrupted` without erasing an earlier lane's `ended_at` or telemetry. */
  interruptDispatches(ids: readonly string[], error: string, at: number): void {
    if (ids.length === 0) return;
    this.conn.prepare(INTERRUPT_DISPATCHES).run(error, at, at, JSON.stringify(ids));
  }

  /** Every lane (finished or not) of the dual-review rounds any of `ids` belongs to: a round that lost one lane is interrupted whole. */
  roundLanes(ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    return (this.conn.prepare(ROUND_LANES).all(JSON.stringify(ids)) as { id: string }[]).map((row) => row.id);
  }

  /** Writes a dual review's merged ruling onto its primary dispatch without touching its already-rolled-up telemetry. */
  writeMergedRuling(id: string, verdict: ReviewVerdict, findings: readonly string[], summary: string | null, keys: readonly string[], at: number): void {
    this.conn.prepare(WRITE_MERGED_RULING).run(verdict, JSON.stringify(findings), summary, at, at, at, JSON.stringify(keys), id);
    this.conn.changed('step_dispatches', id);
  }

  /** At most two prior primaries and the accepted dispatch, oldest first. Missing evidence cannot match. */
  blockers(lane: RepairLane, ids: readonly string[]) {
    const rows = this.conn.prepare(BLOCKERS).all(lane, JSON.stringify(ids)) as { dispatchId: string; keys: string | null }[];
    return rows.map(({ dispatchId, keys }) => ({ dispatchId, blockingKeys: new Set(JSON.parse(keys ?? '[]') as string[]) }));
  }

  reviewEvidence(ids: readonly string[]) {
    const rows = this.conn.prepare(CHECK_RULINGS).all(JSON.stringify(ids)) as {
      id: string; verdict: ReviewVerdict; keys: string | null; rulings: string | null;
    }[];
    const byId = new Map(rows.map((row) => [row.id, row.rulings ? JSON.parse(row.rulings) as CheckRuling[] : []]));
    const keys = rows.flatMap(row => !approves(row.verdict) && row.keys ? JSON.parse(row.keys) as string[] : []);
    return { rulings: ids.map(id => byId.get(id) ?? []), keys: [...new Set(keys)].sort() };
  }

  /** The `lookClosely` callouts the `ids` lanes' reviewers recorded, each lane with its model's name, in the caller's `ids` order. */
  laneLookClosely(ids: readonly string[]): { by: string; items: LookClosely[] }[] {
    if (ids.length === 0) return [];
    const rows = this.conn.prepare(LANE_LOOK_CLOSELY).all(JSON.stringify(ids)) as { id: string; model: string | null; looks: string | null }[];
    const byId = new Map(rows.map((row) => [row.id, { by: row.model ?? 'reviewer', items: row.looks ? JSON.parse(row.looks) as LookClosely[] : [] }]));
    return ids.flatMap((id) => byId.get(id) ?? []);
  }

  /** Keeps a dual review's merged callouts on its primary dispatch (inside the caller's transaction). */
  writeLookClosely(id: string, items: readonly LookClosely[]): void {
    this.conn.prepare(SET_LOOK_CLOSELY).run(JSON.stringify(items), id);
    this.conn.changed('step_dispatches', id);
  }

  /** Writes merged acceptance-check rulings for a settled dual review (inside the caller's transaction). */
  applyCheckRulings(sliceId: string, stepName: string, rulings: readonly CheckRuling[], at: number): void {
    const stmt = this.conn.prepare(APPLY_CHECK_RULING);
    let updated = false;
    for (const { checkId, met, reason } of rulings) {
      const ruled = stmt.get(met ? 1 : 0, reason ?? null, at, stepName, sliceId, checkId) as { id: number } | undefined;
      if (!ruled) continue;
      this.conn.changed('acceptance_checks', ruled.id);
      updated = true;
    }
    if (updated) this.conn.changed('slices', sliceId);
  }

  markRequiredRepair(dispatchId: string): void {
    this.conn.prepare(MARK_REPAIR).run(dispatchId);
  }

  /** Whether a merge repair since the run's latest review strayed out of scope, so the recovered build is reviewed again. */
  mergeRecoveryScopeWarned(runId: string): boolean {
    return (this.conn.prepare(RECOVERY_SCOPE_WARNED).get(runId) as { warned: number }).warned === 1;
  }

  /** Replaces the workflow snapshot the run works from. */
  saveWorkflow(runId: string, workflow: Workflow, at: number): void {
    this.conn.prepare(SAVE_RUN_PLAN).run(JSON.stringify(workflow), at, runId);
    this.conn.changed('runs', runId);
  }

  /** A running dispatch's sign of life, which keeps the idle watchdog off it. */
  heartbeat(dispatchId: string, at: number): void {
    this.conn.prepare(HEARTBEAT).run(at, dispatchId);
  }

  /** How a dispatch that ended elsewhere (the watchdog reaped it, say) was recorded: its outcome and its error. */
  dispatchEnd(id: string): DispatchState | undefined {
    return this.conn.prepare(DISPATCH_END).get(id) as DispatchState | undefined;
  }

  /** Keeps the route a running dispatch was routed to, before its runner starts, and announces it to live views. */
  stampRoute(dispatchId: string, route: StepSlotConfig): void {
    this.conn.transaction(() => {
      if (Number(this.conn.prepare(STAMP_ROUTE).run(...routeCols(route), dispatchId).changes) > 0) this.conn.changed('step_dispatches', dispatchId);
    });
  }

  /** The route stamped on dispatch `id`, or null when it was never routed (or ended without one). */
  stampedRoute(id: string): StepSlotConfig | null {
    const row = this.conn.prepare(STAMPED_ROUTE).get(id) as RouteRow | undefined;
    return row ? slotOfRow(row) : null;
  }

  /** The routes whose latest judged review of the run's `stepName` approved: a dual review does not ask them again. */
  standingApprovers(runId: string, stepName: string): StepSlotConfig[] {
    const rows = this.conn.prepare(LATEST_REVIEW_PER_ROUTE).all(runId, stepName) as unknown as (RouteRow & { verdict: ReviewVerdict })[];
    return rows.filter((row) => approves(row.verdict)).map(slotOfRow);
  }

  /** The verdict dispatch `id`'s reviewer recorded with the `verdict` tool, or null when it gave none. */
  recordedVerdict(id: string): RecordedVerdict | null {
    const row = this.conn.prepare(VERDICT).get(id) as { verdict: ReviewVerdict | null; summary: string | null; findings: string | null } | undefined;
    if (!row?.verdict) return null;
    return { verdict: row.verdict, summary: row.summary, ...(row.findings === null ? {} : { findings: JSON.parse(row.findings) as string[] }) };
  }

  /** The deadlines of each of `ids`, keyed by dispatch id, in one query. */
  deadlines(ids: readonly string[]): Map<string, DispatchDeadlines> {
    const rows = this.conn.prepare(DEADLINES).all(JSON.stringify(ids)) as { id: string; config: string }[];
    return new Map(rows.map((row) => [row.id, JSON.parse(row.config) as DispatchDeadlines]));
  }

  spent(runId: string, stepName: string): Spend {
    return this.conn.prepare(SPENT).get(runId, stepName) as unknown as Spend;
  }

  nextMergeSeq(): number {
    return (this.conn.prepare(NEXT_MERGE_SEQ).get() as { n: number }).n;
  }

  /** The merge queue position allowed to merge now, or null when the queue is empty. */
  mergeHead(): number | null {
    return (this.conn.prepare(MERGE_HEAD).get() as { n: number | null }).n;
  }

  /** The milestone's decisions, in order: the packet a reviewer checks the change against. A quick task has none. */
  decisions(milestoneId: string | null): Decision[] {
    return this.conn.prepare(DECISIONS).all(milestoneId) as unknown as Decision[];
  }

  /** Slices being built and held by nothing, oldest move first: what a restarted engine resumes. */
  activeSlices(): string[] {
    return (this.conn.prepare(ACTIVE_SLICES).all() as { id: string }[]).map((row) => row.id);
  }
}

const RESTARTED = 'The engine restarted while this step ran';

/**
 * Crash-restart reconciliation, run once when the engine starts at `at`: every dispatch still running had its process
 * die with the old engine (whatever its timestamps say, so a clock stepped back across the restart misses none), so it ends as `interrupted` (not a failure: no counter moves, the step runs again as its
 * next attempt). Also closes orphaned non-chat running turns and open worker sessions, closes legacy open coordinated
 * runs (no slice, release or workflow) as `stopped`, and demotes open releases left `running` or `awaiting_gate`
 * without an open run to `pending`. Returns the slices to resume.
 */
export function reconcileAfterRestart(conn: SqlConnection, at: number): string[] {
  const store = new RuntimeStore(conn);
  const orphans = new EfficiencyStore(conn).findStaleDispatches(Number.MAX_SAFE_INTEGER).map((dispatch) => dispatch.id);
  conn.transaction(() => {
    for (const { id } of conn.prepare(CLOSE_LEGACY_COORD_RUNS).all(at) as { id: string }[]) conn.changed('runs', id);
    store.endDispatches(orphans, 'interrupted', RESTARTED, at);
    // A dual-review lane that finished before the crash would otherwise keep its verdict and count as a ruled round on resume.
    const lanes = store.roundLanes(orphans);
    store.interruptDispatches(lanes, RESTARTED, at);
    for (const id of lanes) conn.changed('step_dispatches', id);
    for (const { id } of conn.prepare(CLOSE_NON_CHAT_TURNS).all(at) as { id: number }[]) conn.changed('turns', id);
    for (const { id } of conn.prepare(CLOSE_NON_CHAT_SESSIONS).all(at) as { id: string }[]) conn.changed('sessions', id);
    for (const { id } of conn.prepare(RUNLESS_RELEASES).all(at) as { id: string }[]) conn.changed('releases', id);
  });
  return store.activeSlices();
}
