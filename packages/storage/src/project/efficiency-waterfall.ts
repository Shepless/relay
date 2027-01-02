import { annotateParallelDispatches, MAX_PROJECT_CHECKS, type CostSource, type LifecycleState, type ParallelDispatchMeta, type SessionId, type SliceHold } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { clampLimit, costSourceOf, deliveryMs, ESTIMATED_USD, holdColumns, holdOf, REPORTED_USD } from './efficiency-releases';
import { asBuiltMergeCheck } from './efficiency';

const MAX_STEPS = 100;
const MAX_RUNS = 20;
const MAX_EVENTS = 200;
const MAX_CHECKS_PER_STEP = MAX_PROJECT_CHECKS;
const MAX_SUMMARY_CHARS = 500;

/** Events that put a slice on hold; the time until the next event is hold wait. Queue wait is every other time it sat queued. */
const HOLD_KINDS = "('hold', 'gate', 'gate_refused', 'stop', 'stopped')";

/** A dispatch whose cache figures can be trusted: full telemetry, or a partial runner that did report cache reads. */
const CACHE_REPORTED = "(d.telemetry_quality = 'full' OR d.cache_read_tokens > 0)";

/** The sums over every dispatch of the chosen run, repeated on each step row so they ignore the step limit. */
const RUN_TOTALS = [
  ['stepTotal', 'count(*)'],
  ['llmActiveMs', 'total(CASE WHEN d.runner_kind IS NOT NULL THEN d.active_ms END)'],
  ['checkMs', 'total((SELECT total(c.duration_ms) FROM check_runs AS c WHERE c.dispatch_id = d.id))'],
  ['checkLeaseWaitMs', 'total((SELECT total(c.lease_wait_ms) FROM check_runs AS c WHERE c.dispatch_id = d.id))'],
  ['reportedUsd', `total(${REPORTED_USD})`],
  ['estimatedUsd', `total(${ESTIMATED_USD})`],
  ['reportedDispatches', "count(CASE WHEN d.cost_source = 'reported' THEN 1 END)"],
  ['estimatedDispatches', "count(CASE WHEN d.cost_source = 'estimated' THEN 1 END)"],
  ['mixedDispatches', "count(CASE WHEN d.cost_source = 'mixed' THEN 1 END)"],
  ['runInputTokens', 'total(d.input_tokens)'],
  ['runOutputTokens', 'total(d.output_tokens)'],
  ['runCacheReadTokens', 'total(d.cache_read_tokens)'],
  ['runCacheWriteTokens', 'total(d.cache_write_tokens)'],
  ['runThoughtTokens', 'total(d.thought_tokens)'],
  ['cacheHitNumerator', `total(CASE WHEN ${CACHE_REPORTED} THEN d.cache_read_tokens END)`],
  ['cacheHitDenominator', `total(CASE WHEN ${CACHE_REPORTED} THEN d.input_tokens + d.cache_read_tokens + d.cache_write_tokens END)`],
].map(([alias, expr]) => `${expr} OVER () AS ${alias}`).join(',\n    ');

/**
 * The slice, the run to show (the one asked for if it is this slice's, else its newest), and the time its audit
 * events say it took: delivery (first active, else first queued, to first completed or released) and the waits between events. A wait
 * is the gap to the next event, so a slice still waiting has none counted yet. NULL when no event measures it.
 */
const SELECT_HEADER = `SELECT s.id AS sliceId, s.title, s.slice_kind AS sliceKind, s.state, ${holdColumns('s')}, s.release_id AS releaseId,
    CASE WHEN ?2 IS NULL THEN (SELECT id FROM runs WHERE slice_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1)
      ELSE (SELECT id FROM runs WHERE id = ?2 AND slice_id = ?1) END AS runId,
    ${deliveryMs('?1')} AS deliveryMs,
    (SELECT sum(CASE WHEN w.to_state = 'queued' AND w.kind NOT IN ${HOLD_KINDS} THEN w.next_at - w.at END)
      FROM (SELECT kind, to_state, at, lead(at) OVER (ORDER BY id) AS next_at FROM pipeline_events WHERE slice_id = ?1) AS w) AS queueWaitMs,
    (SELECT sum(CASE WHEN w.kind IN ${HOLD_KINDS} THEN w.next_at - w.at END)
      FROM (SELECT kind, at, lead(at) OVER (ORDER BY id) AS next_at FROM pipeline_events WHERE slice_id = ?1) AS w) AS holdWaitMs
  FROM slices AS s WHERE s.id = ?1`;

const SELECT_RUNS = `SELECT id AS runId, state, created_at AS createdAt, ended_at AS endedAt, workflow_slug AS workflowSlug
  FROM runs WHERE slice_id = ? ORDER BY created_at DESC, id DESC LIMIT ${MAX_RUNS + 1}`;

/**
 * The run's first steps in order, each with up to `MAX_PROJECT_CHECKS` of its check runs, and the run-wide totals on every row. `st`
 * is cut at the limit after the window sums are taken, so the totals still cover every step. A check run's phase is
 * `baseline` when a baseline records it (the check as it stood on the base commit, found through `baselines_check_run`),
 * else follows its step: a merge step re-runs the checks after the rebase, any other step runs them first.
 */
const SELECT_STEPS = `WITH st AS (
    SELECT d.id AS dispatchId, d.step_name AS stepName, d.step_type AS stepType, ${asBuiltMergeCheck('d')} AS asBuiltMerge, d.role, d.attempt, d.run_id AS runId, json_extract(d.config_json, '$.round') AS roundKey,
      json_extract(d.config_json, '$.lane') AS laneIndex, d.runner_kind AS runner,
      d.model_id AS model, d.effort, d.state, d.outcome, d.verdict, d.failure_kind AS failureKind,
      substr(coalesce(json_extract(d.config_json, '$.own.summary'), d.summary), 1, ${MAX_SUMMARY_CHARS + 1}) AS summary, d.cost_usd AS costUsd, d.cost_source AS costSource,
      d.input_tokens AS inputTokens, d.output_tokens AS outputTokens, d.cache_read_tokens AS cacheReadTokens,
      d.cache_write_tokens AS cacheWriteTokens, d.thought_tokens AS thoughtTokens, d.active_ms AS activeMs, d.wait_ms AS waitMs,
      d.created_at AS createdAt, d.ended_at AS endedAt,
      (SELECT s.id FROM sessions AS s WHERE s.dispatch_id = d.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS sessionId,
      (SELECT count(*) FROM check_runs AS c WHERE c.dispatch_id = d.id) AS checkCount,
      ${RUN_TOTALS}
    FROM step_dispatches AS d WHERE d.run_id = ?1
    ORDER BY d.created_at, d.id LIMIT ?2
  )
  SELECT st.*, c.id AS checkRunId, c.cwd AS checkCwd, c.command AS checkCommand, c.outcome AS checkOutcome, c.classification AS checkClassification,
    c.duration_ms AS checkDurationMs, c.lease_wait_ms AS leaseWait, c.cpu_ms AS checkCpuMs,
    c.peak_rss_mb AS checkPeakRssMb, c.peak_procs AS checkPeakProcs,
    CASE WHEN EXISTS (SELECT 1 FROM baselines AS b WHERE b.check_run_id = c.id) THEN 'baseline'
      WHEN st.asBuiltMerge THEN 'initial'
      WHEN st.stepType = 'merge' THEN 'merge_retest' ELSE 'initial' END AS checkPhase
  FROM st
  LEFT JOIN check_runs AS c ON c.dispatch_id = st.dispatchId
    AND c.id IN (SELECT k.id FROM check_runs AS k WHERE k.dispatch_id = st.dispatchId ORDER BY k.id LIMIT ${MAX_CHECKS_PER_STEP})
  ORDER BY st.createdAt, st.dispatchId, c.id`;

/** The latest events first, so a slice with a long history still shows how it ended. */
const SELECT_EVENTS = `SELECT id AS eventId, kind, from_state AS fromState, to_state AS toState, actor, run_id AS runId,
    dispatch_id AS dispatchId, at
  FROM pipeline_events WHERE slice_id = ? ORDER BY id DESC LIMIT ${MAX_EVENTS + 1}`;

interface HeaderRow {
  readonly sliceId: string;
  readonly title: string;
  readonly sliceKind: string;
  readonly state: LifecycleState;
  readonly waitCode: string | null;
  readonly waitReason: string | null;
  readonly waitSince: number | null;
  readonly releaseId: string | null;
  readonly runId: string | null;
  readonly deliveryMs: number | null;
  readonly queueWaitMs: number | null;
  readonly holdWaitMs: number | null;
}

interface WaterfallRun {
  readonly runId: string;
  readonly state: string;
  readonly createdAt: number;
  readonly endedAt: number | null;
  readonly workflowSlug: string | null;
}

type CheckPhase = 'initial' | 'merge_retest' | 'baseline';

/** A check run inside a step: how long it took, what it waited for and the CPU and memory it used (null when never measured). */
interface WaterfallCheckRun {
  readonly checkRunId: number;
  readonly cwd: string;
  readonly command: string;
  readonly outcome: string;
  readonly classification: string | null;
  readonly phase: CheckPhase;
  readonly durationMs: number;
  readonly leaseWaitMs: number | null;
  readonly cpuMs: number | null;
  readonly peakRssMb: number | null;
  readonly peakProcs: number | null;
}

interface WaterfallStep {
  readonly dispatchId: string;
  /** The worker session that ran the step, through `sessions_dispatch` (its latest when it had several). */
  readonly sessionId: SessionId | null;
  readonly stepName: string;
  readonly stepType: string;
  readonly role: string | null;
  readonly attempt: number;
  /** The 1-based parallel round, and where it ran side by side the 1-based lane and lane count (`annotateParallelDispatches`). */
  readonly round: number;
  readonly lane?: number;
  readonly laneCount?: number;
  readonly runner: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly state: string;
  readonly outcome: string | null;
  readonly verdict: string | null;
  readonly failureKind: string | null;
  /** At most 500 characters. */
  readonly summary: string | null;
  /** Null when the step was never costed (a command or merge step, or a model Relay does not price). */
  readonly costUsd: number | null;
  readonly costSource: CostSource;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly createdAt: number;
  readonly endedAt: number | null;
  readonly checkRuns: WaterfallCheckRun[];
}

interface WaterfallEvent {
  readonly eventId: number;
  readonly kind: string;
  readonly fromState: string | null;
  readonly toState: string | null;
  readonly actor: string;
  readonly runId: string | null;
  readonly dispatchId: string | null;
  readonly at: number;
}

/** What the chosen run took in all, every step counted whether or not the step limit shows it. */
interface WaterfallSummary {
  readonly deliveryMs: number | null;
  readonly queueWaitMs: number | null;
  readonly holdWaitMs: number | null;
  readonly llmActiveMs: number;
  readonly checkDurationMs: number;
  readonly checkLeaseWaitMs: number;
  readonly costUsd: number | null;
  readonly reportedCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly costSource: CostSource;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly cacheHitRate: number | null;
}

interface SliceWaterfall {
  readonly sliceId: string;
  readonly title: string;
  readonly sliceKind: string;
  readonly state: LifecycleState;
  readonly hold: SliceHold | null;
  readonly releaseId: string | null;
  /** The run whose steps are shown; null when the slice has no runs or `runId` was not one of its own. */
  readonly runId: string | null;
  readonly runs: WaterfallRun[];
  readonly summary: WaterfallSummary;
  readonly steps: WaterfallStep[];
  readonly events: WaterfallEvent[];
  /** True when the run list, the steps, a step's summary or check runs, or the events were cut at their bound. */
  readonly truncated: boolean;
}

/** The run-wide sums, named as in `RUN_TOTALS`. */
interface RunTotals {
  readonly stepTotal: number;
  readonly llmActiveMs: number;
  readonly checkMs: number;
  readonly checkLeaseWaitMs: number;
  readonly reportedUsd: number;
  readonly estimatedUsd: number;
  readonly reportedDispatches: number;
  readonly estimatedDispatches: number;
  readonly mixedDispatches: number;
  readonly runInputTokens: number;
  readonly runOutputTokens: number;
  readonly runCacheReadTokens: number;
  readonly runCacheWriteTokens: number;
  readonly runThoughtTokens: number;
  readonly cacheHitNumerator: number;
  readonly cacheHitDenominator: number;
}

/** A joined row: one step, the run's totals and, when the step has check runs, one of them (its columns are NULL otherwise). */
interface StepRow extends RunTotals, Omit<WaterfallStep, 'checkRuns' | 'costSource' | keyof ParallelDispatchMeta> {
  readonly runId: string;
  readonly roundKey: string | null;
  readonly laneIndex: number | null;
  readonly costSource: 'reported' | 'estimated' | 'mixed' | null;
  readonly checkCount: number;
  readonly checkRunId: number | null;
  readonly checkCwd: string;
  readonly checkCommand: string;
  readonly checkOutcome: string;
  readonly checkClassification: string | null;
  readonly checkDurationMs: number;
  /** The check run's own lease wait; `checkLeaseWaitMs` of `RunTotals` is the run's sum, so the check's is `leaseWait`. */
  readonly leaseWait: number | null;
  readonly checkCpuMs: number | null;
  readonly checkPeakRssMb: number | null;
  readonly checkPeakProcs: number | null;
  readonly checkPhase: CheckPhase;
}

const NO_TOTALS: RunTotals = {
  stepTotal: 0, llmActiveMs: 0, checkMs: 0, checkLeaseWaitMs: 0, reportedUsd: 0, estimatedUsd: 0, reportedDispatches: 0,
  estimatedDispatches: 0, mixedDispatches: 0, runInputTokens: 0, runOutputTokens: 0, runCacheReadTokens: 0, runCacheWriteTokens: 0,
  runThoughtTokens: 0, cacheHitNumerator: 0, cacheHitDenominator: 0,
};

function checkRunOf(row: StepRow): WaterfallCheckRun | null {
  if (row.checkRunId === null) return null;
  return {
    checkRunId: row.checkRunId, cwd: row.checkCwd, command: row.checkCommand, outcome: row.checkOutcome, classification: row.checkClassification,
    phase: row.checkPhase, durationMs: row.checkDurationMs, leaseWaitMs: row.leaseWait, cpuMs: row.checkCpuMs,
    peakRssMb: row.checkPeakRssMb, peakProcs: row.checkPeakProcs,
  };
}

function stepOf(row: StepRow & ParallelDispatchMeta): WaterfallStep {
  return {
    dispatchId: row.dispatchId, sessionId: row.sessionId, stepName: row.stepName, stepType: row.stepType, role: row.role, attempt: row.attempt,
    round: row.round, ...(row.lane === undefined ? {} : { lane: row.lane, laneCount: row.laneCount }),
    runner: row.runner, model: row.model, effort: row.effort, state: row.state, outcome: row.outcome, verdict: row.verdict,
    failureKind: row.failureKind, summary: row.summary === null ? null : row.summary.slice(0, MAX_SUMMARY_CHARS),
    costUsd: row.costSource === null ? null : row.costUsd, costSource: row.costSource ?? 'unknown',
    inputTokens: row.inputTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens, thoughtTokens: row.thoughtTokens, activeMs: row.activeMs, waitMs: row.waitMs,
    createdAt: row.createdAt, endedAt: row.endedAt, checkRuns: [],
  };
}

/** The steps of the joined rows, each once with its check runs, and whether a step's summary or check runs were clipped. */
function stepsOf(rows: readonly StepRow[]): { steps: WaterfallStep[]; clipped: boolean } {
  // One row per dispatch to place in its round; the rows are the run's first steps, so rounds number from 1.
  const firsts = [...new Map(rows.map((row) => [row.dispatchId, row])).values()];
  const steps = new Map(annotateParallelDispatches(firsts).map((row) => [row.dispatchId, stepOf(row)]));
  for (const row of rows) {
    const check = checkRunOf(row);
    if (check) steps.get(row.dispatchId)?.checkRuns.push(check);
  }
  const clipped = firsts.some((row) => (row.summary?.length ?? 0) > MAX_SUMMARY_CHARS || row.checkCount > MAX_CHECKS_PER_STEP);
  return { steps: [...steps.values()], clipped };
}

function summaryOf(header: HeaderRow, totals: RunTotals): WaterfallSummary {
  const costSource = costSourceOf(totals.reportedDispatches, totals.estimatedDispatches, totals.mixedDispatches);
  return {
    deliveryMs: header.deliveryMs, queueWaitMs: header.queueWaitMs, holdWaitMs: header.holdWaitMs,
    llmActiveMs: totals.llmActiveMs, checkDurationMs: totals.checkMs, checkLeaseWaitMs: totals.checkLeaseWaitMs,
    costUsd: costSource === 'unknown' ? null : totals.reportedUsd + totals.estimatedUsd,
    reportedCostUsd: totals.reportedUsd, estimatedCostUsd: totals.estimatedUsd, costSource,
    inputTokens: totals.runInputTokens, outputTokens: totals.runOutputTokens, cacheReadTokens: totals.runCacheReadTokens,
    cacheWriteTokens: totals.runCacheWriteTokens, thoughtTokens: totals.runThoughtTokens,
    cacheHitRate: totals.cacheHitDenominator > 0 ? totals.cacheHitNumerator / totals.cacheHitDenominator : null,
  };
}

/**
 * One slice's step waterfall in four indexed queries: its header and delivery times, its runs (newest first, at most
 * 20), the first `limit` steps (at most 100) of the chosen run with their check runs, and its latest 200 events. The
 * chosen run is `runId` when it is this slice's, else the newest. Null when there is no such slice.
 */
export function readSliceWaterfall(conn: SqlConnection, sliceId: string, runId?: string, limit = 50): SliceWaterfall | null {
  const header = conn.prepare(SELECT_HEADER).get(sliceId, runId ?? null) as unknown as HeaderRow | undefined;
  if (!header) return null;
  const runs = conn.prepare(SELECT_RUNS).all(sliceId) as unknown as WaterfallRun[];
  const rows = header.runId === null ? [] : (conn.prepare(SELECT_STEPS).all(header.runId, clampLimit(limit, MAX_STEPS)) as unknown as StepRow[]);
  const events = conn.prepare(SELECT_EVENTS).all(sliceId) as unknown as WaterfallEvent[];
  const { steps, clipped } = stepsOf(rows);
  const totals = rows[0] ?? NO_TOTALS;
  return {
    sliceId: header.sliceId, title: header.title, sliceKind: header.sliceKind, state: header.state, hold: holdOf(header),
    releaseId: header.releaseId, runId: header.runId,
    runs: runs.slice(0, MAX_RUNS),
    summary: summaryOf(header, totals),
    steps,
    events: events.slice(0, MAX_EVENTS).reverse(),
    truncated: clipped || runs.length > MAX_RUNS || events.length > MAX_EVENTS || totals.stepTotal > steps.length,
  };
}
