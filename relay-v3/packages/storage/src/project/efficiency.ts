import { RUNNER_ABORT_KINDS, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import type { SQLInputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';

type RankingFilter = RpcInput<'efficiency.stepRankings'>;
type StepRanking = RpcOutput<'efficiency.stepRankings'>['rows'][number];
type RunMeasures = RpcOutput<'efficiency.runMeasures'>;
type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];

/** A half-open time window `[since, until)`, epoch ms. */
interface Window {
  readonly since: number;
  readonly until: number;
}

/** How often one runner and model ended a finished dispatch by aborting (no verdict, an error, or legacy blocked-blank). */
interface RunnerAbortStat {
  readonly runner: string;
  /** Null for a dispatch that ran on a runner but recorded no model. */
  readonly model: string | null;
  readonly dispatches: number;
  readonly aborts: number;
  readonly noVerdict: number;
  readonly runnerError: number;
  /** Legacy-only counter for historic pre-M44 rows (no longer emitted; removed in M44/02). */
  readonly toolBlockedBlank: number;
  /** `aborts / dispatches`. */
  readonly abortRate: number;
}

/** A dispatch still running whose last sign of life is older than the watchdog's cut-off. */
interface StaleDispatch {
  readonly id: string;
  readonly runId: string;
  readonly createdAt: number;
  /** Null when the dispatch never beat: it is stale once it was created before the cut-off. */
  readonly lastHeartbeatAt: number | null;
}

/** Token, split-time and cost totals aggregated from a dispatch's `turns` rows. */
interface DispatchTelemetry {
  readonly turnCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly costUsd: number;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly telemetryQuality: 'full' | 'partial' | null;
}

/** Token, split-time and cost increments added onto a slice when one of its dispatches settles. */
interface SliceRollupDelta {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly costUsd: number;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly heldMs: number;
}

/** Per-million-token USD rates: [input, output/thought, cacheRead, cacheWrite]. */
const MODEL_RATES: readonly (readonly [RegExp, readonly [number, number, number, number]])[] = [
  [/fable/i, [8, 40, 0.2, 10]],
  [/opus/i, [15, 75, 1.5, 18.75]],
  [/haiku/i, [0.8, 4, 0.08, 1]],
  [/mini|flash|nano/i, [0.3, 1.2, 0.03, 0.375]],
  [/sonnet|claude/i, [3, 15, 0.3, 3.75]],
  [/gpt|codex|\bo[134]\b/i, [2.5, 10, 0.25, 2.5]],
  [/gemini/i, [1.25, 10, 0.125, 1.25]],
];
const DEFAULT_RATES: readonly [number, number, number, number] = [3, 15, 0.3, 3.75];

/** Estimates USD cost from token counts when a runner reports tokens without a dollar figure. */
function estimateCostUsd(
  modelId: string | null,
  tokens: Pick<DispatchTelemetry, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'thoughtTokens'>,
): number {
  const total = tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens + tokens.thoughtTokens;
  if (total <= 0) return 0;
  const [inRate, outRate, cacheReadRate, cacheWriteRate] = (modelId ? MODEL_RATES.find(([pattern]) => pattern.test(modelId))?.[1] : undefined) ?? DEFAULT_RATES;
  return (
    tokens.inputTokens * inRate
    + (tokens.outputTokens + tokens.thoughtTokens) * outRate
    + tokens.cacheReadTokens * cacheReadRate
    + tokens.cacheWriteTokens * cacheWriteRate
  ) / 1_000_000;
}

/** How far back the rankings look when no `since` is given. */
const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Finished dispatches that ran on a model, inside a time window: the predicate both efficiency indexes are partial
 * on, written out so the planner may use them. A dispatch with no workflow or model has nothing to rank.
 */
const RANKED = `ended_at IS NOT NULL AND runner_kind IS NOT NULL
  AND workflow_slug IS NOT NULL AND workflow_kind IS NOT NULL AND model_id IS NOT NULL
  AND created_at >= ? AND created_at < ?`;

/**
 * Optional filters the caller may pin. `workflow_slug` and `step_name` narrow the search of the workflow index;
 * `workflow_kind` and `slice_kind` are in neither index, so they are tested on each row of the time window.
 */
const FILTERS = [
  ['workflowSlug', 'workflow_slug'],
  ['workflowKind', 'workflow_kind'],
  ['stepName', 'step_name'],
  ['sliceKind', 'slice_kind'],
] as const satisfies readonly (readonly [keyof RankingFilter, string])[];

/**
 * A first attempt that succeeded with no repair. The engine must write exactly 'succeeded' to `outcome` for a dispatch
 * that passed: the column is free TEXT, so any other word silently reads as a failure here.
 */
const FIRST_PASS = "CASE WHEN attempt = 1 AND outcome = 'succeeded' AND required_repair = 0 THEN 1 END";

/**
 * The first-pass rate is over first attempts only, so a model that ran a retry is not charged with the failure before
 * it, and a model that only ever ran retries has no rate (NULL), ranked after every model that has one. The cache hit rate counts dispatches whose runner
 * reported full telemetry or any cache reads, so a runner that leaves cache tokens out never reads as a 0% hit.
 */
/** A dispatch whose cache figures can be trusted: full telemetry, or a partial runner that did report cache reads. */
const CACHE_REPORTED = "(telemetry_quality = 'full' OR cache_read_tokens > 0)";

const RANKING_COLUMNS = `workflow_slug AS workflowSlug, workflow_kind AS workflowKind, step_name AS stepName,
  runner_kind AS runner, model_id AS model, effort, speed,
  count(*) AS dispatches,
  count(${FIRST_PASS}) AS firstPassCount,
  CAST(count(${FIRST_PASS}) AS REAL) / nullif(count(CASE WHEN attempt = 1 THEN 1 END), 0) AS firstPassRate,
  sum(required_repair) AS repairCount,
  CAST(sum(required_repair) AS REAL) / count(*) AS repairRate,
  total(cost_usd) AS totalCostUsd, total(cost_usd) / count(*) AS avgCostUsd,
  sum(active_ms) AS totalActiveMs, CAST(round(avg(active_ms)) AS INTEGER) AS avgActiveMs,
  sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
  sum(cache_read_tokens) AS cacheReadTokens, sum(cache_write_tokens) AS cacheWriteTokens,
  CAST(sum(CASE WHEN ${CACHE_REPORTED} THEN cache_read_tokens END) AS REAL)
    / nullif(sum(CASE WHEN ${CACHE_REPORTED} THEN input_tokens + cache_read_tokens + cache_write_tokens END), 0)
    AS cacheHitRate`;

const GROUPING = 'workflow_slug, workflow_kind, step_name, runner_kind, model_id, effort, speed';

/**
 * Since project.db 015 a second partial index leads with `created_at` (`step_dispatches_step_time`, every finished
 * step), so a read over the ranked dispatches names the index it walks: by workflow when one is pinned, else by time.
 */
const RANKED_BY_TIME = 'step_dispatches INDEXED BY step_dispatches_efficiency_time';
const RANKED_BY_WORKFLOW = 'step_dispatches INDEXED BY step_dispatches_efficiency_workflow';

/**
 * Each check command's runs in a window, read through `check_runs_created` (a seek on `created_at`, then one sort to
 * group). Averages of integer measures are rounded; a measure no run recorded is NULL. `cpuParallelism` is CPU time
 * over the wall time of the runs that measured CPU, so unmeasured runs never dilute it. Longest in all first.
 */
const SELECT_CHECK_STATS = `SELECT command,
    count(*) AS runs,
    count(CASE WHEN outcome = 'passed' THEN 1 END) AS passed,
    count(CASE WHEN outcome <> 'passed' THEN 1 END) AS failed,
    count(CASE WHEN classification = 'timed_out' THEN 1 END) AS timedOut,
    count(CASE WHEN classification = 'did_not_run' THEN 1 END) AS didNotRun,
    sum(max(duration_ms, 0)) AS totalDurationMs,
    CAST(round(avg(max(duration_ms, 0))) AS INTEGER) AS avgDurationMs,
    max(max(duration_ms, 0)) AS maxDurationMs,
    count(cpu_ms) AS measuredRuns,
    CAST(round(avg(lease_wait_ms)) AS INTEGER) AS avgLeaseWaitMs,
    max(lease_wait_ms) AS maxLeaseWaitMs,
    avg(cpu_budget) AS avgCpuBudget,
    sum(cpu_ms) AS cpuMs,
    CAST(sum(cpu_ms) AS REAL) / nullif(sum(CASE WHEN cpu_ms IS NOT NULL THEN max(duration_ms, 0) END), 0) AS cpuParallelism,
    max(peak_rss_mb) AS peakRssMb,
    max(peak_procs) AS peakProcs,
    avg(host_load_before) AS avgHostLoadBefore,
    max(host_load_peak) AS maxHostLoadPeak
  FROM check_runs INDEXED BY check_runs_created
  WHERE created_at >= ? AND created_at < ?
  GROUP BY command
  ORDER BY totalDurationMs DESC, command`;

const ABORTED = `failure_kind IN (${RUNNER_ABORT_KINDS.map((kind) => `'${kind}'`).join(', ')})`;

/**
 * Each runner and model's finished dispatches in a window and how many of them aborted, read through
 * `step_dispatches_efficiency_time` (every row it holds ran on a runner). Highest abort rate first.
 * `toolBlockedBlank` is legacy-only for historic pre-M44 rows (no longer emitted; removed in M44/02).
 */
const SELECT_RUNNER_ABORTS = `SELECT runner_kind AS runner, model_id AS model,
    count(*) AS dispatches,
    count(CASE WHEN ${ABORTED} THEN 1 END) AS aborts,
    count(CASE WHEN failure_kind = 'no_verdict' THEN 1 END) AS noVerdict,
    count(CASE WHEN failure_kind = 'runner_error' THEN 1 END) AS runnerError,
    count(CASE WHEN failure_kind = 'tool_blocked_blank' THEN 1 END) AS toolBlockedBlank,
    CAST(count(CASE WHEN ${ABORTED} THEN 1 END) AS REAL) / count(*) AS abortRate
  FROM ${RANKED_BY_TIME}
  WHERE ended_at IS NOT NULL AND runner_kind IS NOT NULL AND created_at >= ? AND created_at < ?
  GROUP BY runner_kind, model_id
  ORDER BY abortRate DESC, dispatches DESC, runner_kind, model_id`;

/**
 * The watchdog's sweep: running dispatches that last beat before the cut-off, and those that never beat and were
 * created before it. Each half searches the heartbeat index, which holds running dispatches only.
 */
const SELECT_STALE = `SELECT id, run_id AS runId, created_at AS createdAt, last_heartbeat_at AS lastHeartbeatAt
  FROM step_dispatches WHERE ended_at IS NULL AND last_heartbeat_at < ?
  UNION ALL
  SELECT id, run_id, created_at, last_heartbeat_at
  FROM step_dispatches WHERE ended_at IS NULL AND last_heartbeat_at IS NULL AND created_at < ?`;

const SELECT_RUN_MEASURES = `SELECT total(active_ms) AS activeMs, total(wait_ms) AS waitMs, total(held_ms) AS heldMs,
    total(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + thought_tokens) AS tokens,
    total(cost_usd) AS costUsd
  FROM step_dispatches WHERE run_id = ?`;

const SELECT_DISPATCH_TURNS = `SELECT count(*) AS turnCount,
    coalesce(sum(input_tokens), 0) AS inputTokens,
    coalesce(sum(output_tokens), 0) AS outputTokens,
    coalesce(sum(cache_read_tokens), 0) AS cacheReadTokens,
    coalesce(sum(cache_write_tokens), 0) AS cacheWriteTokens,
    coalesce(sum(thought_tokens), 0) AS thoughtTokens,
    total(cost_usd) AS costUsd,
    coalesce(sum(active_ms), 0) AS activeMs,
    coalesce(sum(wait_ms), 0) AS waitMs,
    coalesce(sum(CASE WHEN telemetry_quality = 'full' THEN 1 ELSE 0 END), 0) AS fullTurns,
    max(model_id) AS modelId
  FROM turns WHERE dispatch_id = ?`;

const ADD_SLICE_ROLLUP = `UPDATE slices SET
    input_tokens = input_tokens + ?,
    output_tokens = output_tokens + ?,
    cache_read_tokens = cache_read_tokens + ?,
    cache_write_tokens = cache_write_tokens + ?,
    thought_tokens = thought_tokens + ?,
    cost_usd = cost_usd + ?,
    active_ms = active_ms + ?,
    wait_ms = wait_ms + ?,
    held_ms = held_ms + ?,
    updated_at = ?
  WHERE id = (SELECT slice_id FROM runs WHERE id = ?)
  RETURNING id`;

interface DispatchTurnsRow {
  readonly turnCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly costUsd: number;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly fullTurns: number;
  readonly modelId: string | null;
}

/** Efficiency and watchdog reads of one `project.db`: each answers in one indexed query. */
export class EfficiencyStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Workflow x Step x Model + Effort (and speed): how each did over finished dispatches created in
   * `[since, until)` (by default the last 30 days), best first-pass rate first, then cheapest, within each step.
   */
  stepRankings(filter: RankingFilter = {}): StepRanking[] {
    const until = filter.until ?? this.now() + 1;
    const since = filter.since ?? until - DEFAULT_WINDOW_MS;
    const pinned = FILTERS.filter(([key]) => filter[key] !== undefined);
    const source = filter.workflowSlug === undefined ? RANKED_BY_TIME : RANKED_BY_WORKFLOW;
    const sql = `SELECT ${RANKING_COLUMNS} FROM ${source}
      WHERE ${RANKED}${pinned.map(([, column]) => ` AND ${column} = ?`).join('')}
      GROUP BY ${GROUPING}
      ORDER BY workflow_slug, step_name, firstPassRate DESC NULLS LAST, avgCostUsd, runner_kind, model_id, effort, speed`;
    const values: SQLInputValue[] = [since, until, ...pinned.map(([key]) => filter[key] ?? null)];
    return this.conn.prepare(sql).all(...values) as unknown as StepRanking[];
  }

  /** Each check command's runs created in `[since, until)`: outcomes, durations and resource measures, longest in all first. */
  checkStats(window: Window): CheckStat[] {
    return this.conn.prepare(SELECT_CHECK_STATS).all(window.since, window.until) as unknown as CheckStat[];
  }

  /** Each runner and model's finished dispatches created in `[since, until)` and how many aborted, highest rate first. */
  runnerAbortStats(window: Window): RunnerAbortStat[] {
    return this.conn.prepare(SELECT_RUNNER_ABORTS).all(window.since, window.until) as unknown as RunnerAbortStat[];
  }

  /** What one run's dispatches spent in all; zeros for a run with none. */
  runMeasures(runId: string): RunMeasures {
    return this.conn.prepare(SELECT_RUN_MEASURES).get(runId) as unknown as RunMeasures;
  }

  /** Sums a dispatch's `turns` telemetry in one indexed query, estimating USD cost from tokens when turns reported 0. */
  dispatchTelemetry(dispatchId: string, modelId: string | null = null): DispatchTelemetry {
    const row = this.conn.prepare(SELECT_DISPATCH_TURNS).get(dispatchId) as unknown as DispatchTurnsRow;
    const costUsd = row.costUsd > 0 ? row.costUsd : estimateCostUsd(modelId ?? row.modelId, row);
    const telemetryQuality = row.turnCount === 0 ? null : row.fullTurns === row.turnCount ? 'full' : 'partial';
    return {
      turnCount: row.turnCount,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      thoughtTokens: row.thoughtTokens,
      costUsd,
      activeMs: row.activeMs,
      waitMs: row.waitMs,
      telemetryQuality,
    };
  }

  /** Atomically adds a settled dispatch's usage and split-time totals onto its run's parent slice, if any. */
  addSliceRollup(runId: string, delta: SliceRollupDelta, at: number): boolean {
    const row = this.conn.prepare(ADD_SLICE_ROLLUP).get(
      delta.inputTokens, delta.outputTokens, delta.cacheReadTokens, delta.cacheWriteTokens, delta.thoughtTokens,
      delta.costUsd, delta.activeMs, delta.waitMs, delta.heldMs, at, runId,
    ) as { id: string } | undefined;
    if (!row) return false;
    this.conn.changed('slices', row.id);
    return true;
  }

  /** Running dispatches with no sign of life since `before` (epoch ms), for the watchdog to reconcile. */
  findStaleDispatches(before: number): StaleDispatch[] {
    return this.conn.prepare(SELECT_STALE).all(before, before) as unknown as StaleDispatch[];
  }
}
