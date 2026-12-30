import { RUNNER_ABORT_KINDS, type RpcInput, type RpcOutput, type StoredDispatchCostSource, type StoredTurnCostSource } from '@relay-v3/contract';
import type { SQLInputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';
import { costSourceOf, ESTIMATED_USD, firstRoundLane, firstTry } from './efficiency-releases';

type RankingFilter = RpcInput<'efficiency.stepRankings'>;
type StepRanking = RpcOutput<'efficiency.stepRankings'>['rows'][number];
type RunMeasures = RpcOutput<'efficiency.runMeasures'>;
type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];

/** A half-open time window `[since, until)`, epoch ms. */
export interface Window {
  readonly since: number;
  readonly until: number;
}

/** How often one runner and model ended a finished dispatch by aborting (no verdict or a runner error). */
interface RunnerAbortStat {
  readonly runner: string;
  /** Null for a dispatch that ran on a runner but recorded no model. */
  readonly model: string | null;
  readonly dispatches: number;
  readonly aborts: number;
  readonly noVerdict: number;
  readonly runnerError: number;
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
  /** Reported turns' cost plus every unreported turn's estimate. */
  readonly costUsd: number;
  /** Null when no turn was costed (no tokens, or a model Relay does not price). */
  readonly costSource: StoredDispatchCostSource | null;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly telemetryQuality: 'full' | 'partial' | null;
}

/** A passing check run as Check Health reads it. */
export interface HealthRun {
  readonly cwd: string;
  readonly command: string;
  /** Null for a run no step made (on the repository or a whole copy), which is never narrowed to a change. */
  readonly dispatchId: string | null;
  readonly durationMs: number;
  readonly cpuMs: number | null;
  readonly cpuBudget: number | null;
  readonly hostLoadBefore: number | null;
  /** Tests passed; null when the output gave no count. */
  readonly passed: number | null;
  readonly createdAt: number;
}

/** One passing check on this computer that overruled a worker's failure of it. */
interface OverruledRun {
  readonly workerId: string;
  /** The slice it was checked for, or the run when it had none. */
  readonly workId: string;
  readonly createdAt: number;
}

/** One project check that failed its tests and then passed on the next check, though the repair between them committed nothing. */
interface UnchangedRepair {
  /** The folder the check ran in. */
  readonly cwd: string;
  /** The slice it was checked for, or the run when it had none. */
  readonly workId: string;
  /** The failed run's kept output. */
  readonly outputHash: string;
  readonly createdAt: number;
}

/** Check runs by id: those in `(after, last]`. */
interface CheckRunSpan {
  readonly after: number;
  readonly last: number;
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

/** How far back the rankings look when no `since` is given. */
const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Finished dispatches that ran on a model, inside a time window: the predicate both efficiency indexes are partial
 * on, written out so the planner may use them. A dispatch with no workflow or model has nothing to rank.
 */
const RANKED = `ended_at IS NOT NULL AND runner_kind IS NOT NULL
  AND workflow_slug IS NOT NULL AND workflow_kind IS NOT NULL AND model_id IS NOT NULL
  AND created_at >= ? AND created_at < $until`;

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
const FIRST_PASS = `CASE WHEN ${firstTry('d')} AND outcome = 'succeeded' AND required_repair = 0 THEN 1 END`;

/**
 * One failed first attempt owns its retries and repairs until a clean retry or another step's failure.
 * Repairs are continuations, never a second owner. The run index orders equal timestamps by rowid,
 * including when the runner opens a repair in the same millisecond as the failed review.
 */
const REWORK = `FROM step_dispatches AS r INDEXED BY step_dispatches_run_created
  WHERE r.run_id = d.run_id AND (r.created_at, r.rowid) > (d.created_at, d.rowid)
    AND r.created_at < $until AND r.ended_at IS NOT NULL
    AND (r.step_type = 'repair' OR (r.step_name = d.step_name AND r.attempt > d.attempt AND NOT ${firstTry('r')}))
    AND NOT EXISTS (
      SELECT 1 FROM step_dispatches AS intervening INDEXED BY step_dispatches_run_created
      WHERE intervening.run_id = d.run_id AND intervening.ended_at IS NOT NULL
        AND (intervening.created_at, intervening.rowid) > (d.created_at, d.rowid)
        AND (intervening.created_at, intervening.rowid) < (r.created_at, r.rowid)
        AND intervening.step_type <> 'repair'
        AND NOT (intervening.step_name = d.step_name AND ${firstRoundLane('intervening')})
        AND CASE WHEN intervening.step_name = d.step_name
          THEN intervening.outcome = 'succeeded' AND intervening.required_repair = 0
          ELSE intervening.outcome IS NOT 'succeeded' OR intervening.required_repair = 1 END
    )`;
const NEEDS_REWORK = `${firstTry('d')} AND d.step_type <> 'repair'
  AND (d.outcome IS NOT 'succeeded' OR d.required_repair = 1)`;
const reworkTotal = (measure: string) =>
  `coalesce(sum(CASE WHEN ${NEEDS_REWORK} THEN (SELECT sum(${measure}) ${REWORK}) END), 0)`;
// A review needs a passing re-review. A repair alone can settle other steps.
const FINAL_PASS = `CASE WHEN d.outcome = 'succeeded' AND d.required_repair = 0 THEN 1
  WHEN ${NEEDS_REWORK} THEN coalesce((
    SELECT CASE WHEN r.outcome = 'succeeded' AND r.required_repair = 0 THEN 1 ELSE 0 END
    ${REWORK} AND (d.step_type <> 'review' OR r.step_name = d.step_name)
    ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1
  ), 0) ELSE 0 END`;
const routeTokens = (alias: string) =>
  `${alias}.input_tokens + ${alias}.output_tokens + ${alias}.cache_read_tokens + ${alias}.cache_write_tokens`;
const HAS_COST = "(d.cost_source IN ('reported', 'estimated', 'mixed') OR (d.cost_source IS NULL AND d.cost_usd > 0))";

/**
 * The first-pass rate is over first attempts only, so a model that ran a retry is not charged with the failure before
 * it, and a model that only ever ran retries has no rate (NULL), ranked after every model that has one. The cache hit rate counts dispatches whose runner
 * reported full telemetry or any cache reads, so a runner that leaves cache tokens out never reads as a 0% hit.
 */
/** A dispatch whose cache figures can be trusted: full telemetry, or a partial runner that did report cache reads. */
export const CACHE_REPORTED = "(telemetry_quality = 'full' OR cache_read_tokens > 0)";

/**
 * A ranking's dollars split by source. Every dollar not estimated is the runner's own: a dispatch costed before 017
 * stamped `cost_source` was always runner-reported. Dispatches are counted by source for `costSourceOf`.
 */
const COST_SPLIT = `total(cost_usd) - total(${ESTIMATED_USD}) AS reportedCostUsd, total(${ESTIMATED_USD}) AS estimatedCostUsd,
  count(CASE WHEN cost_source = 'reported' OR (cost_source IS NULL AND cost_usd > 0) THEN 1 END) AS reportedDispatches,
  count(CASE WHEN cost_source = 'estimated' THEN 1 END) AS estimatedDispatches,
  count(CASE WHEN cost_source = 'mixed' THEN 1 END) AS mixedDispatches`;

const RANKING_COLUMNS = `workflow_slug AS workflowSlug, workflow_kind AS workflowKind, step_name AS stepName, step_type AS stepType,
  runner_kind AS runner, model_id AS model, effort, speed,
  count(*) AS dispatches,
  count(*) FILTER (WHERE ${firstTry('d')}) AS firstAttemptCount,
  total(d.cost_usd) FILTER (WHERE ${firstTry('d')}) AS firstAttemptCostUsd,
  coalesce(sum(d.active_ms) FILTER (WHERE ${firstTry('d')}), 0) AS firstAttemptActiveMs,
  coalesce(sum(${routeTokens('d')}) FILTER (WHERE ${firstTry('d')}), 0) AS firstAttemptTokens,
  count(${FIRST_PASS}) AS firstPassCount,
  CAST(count(${FIRST_PASS}) AS REAL) / nullif(count(CASE WHEN ${firstTry('d')} THEN 1 END), 0) AS firstPassRate,
  CAST(sum(CASE WHEN ${firstTry('d')} THEN ${FINAL_PASS} END) AS REAL) / nullif(count(CASE WHEN ${firstTry('d')} THEN 1 END), 0) AS finalPassRate,
  sum(required_repair) AS repairCount,
  CAST(sum(required_repair) AS REAL) / count(*) AS repairRate,
  total(cost_usd) AS totalCostUsd, total(cost_usd) / count(*) AS avgCostUsd, ${COST_SPLIT},
  count(*) FILTER (WHERE ${firstTry('d')} AND ${HAS_COST}) AS pricedFirstAttempts,
  ${reworkTotal('r.cost_usd')} AS reworkCostUsd,
  ${reworkTotal('r.active_ms')} AS reworkActiveMs,
  ${reworkTotal(routeTokens('r'))} AS reworkTokens,
  sum(active_ms) AS totalActiveMs, CAST(round(avg(active_ms)) AS INTEGER) AS avgActiveMs,
  sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
  sum(cache_read_tokens) AS cacheReadTokens, sum(cache_write_tokens) AS cacheWriteTokens,
  CAST(sum(CASE WHEN ${CACHE_REPORTED} THEN cache_read_tokens END) AS REAL)
    / nullif(sum(CASE WHEN ${CACHE_REPORTED} THEN input_tokens + cache_read_tokens + cache_write_tokens END), 0)
    AS cacheHitRate`;

const GROUPING = 'workflow_slug, workflow_kind, step_name, step_type, runner_kind, model_id, effort, speed';

/**
 * Since project.db 015 a second partial index leads with `created_at` (`step_dispatches_step_time`, every finished
 * step), so a read over the ranked dispatches names the index it walks: by workflow when one is pinned, else by time.
 */
const RANKED_BY_TIME = 'step_dispatches AS d INDEXED BY step_dispatches_efficiency_time';
const RANKED_BY_WORKFLOW = 'step_dispatches AS d INDEXED BY step_dispatches_efficiency_workflow';

/** A ranking row as selected, before its dispatch counts by cost source become one `costSource`. */
type RankingRow = Omit<StepRanking, 'costSource' | 'effectiveCostUsd'> & {
  readonly pricedFirstAttempts: number;
  readonly reportedDispatches: number;
  readonly estimatedDispatches: number;
  readonly mixedDispatches: number;
};

/**
 * Whether a check ran as a slice's first as-built check at Merge: a `merge` dispatch (aliased `alias`) whose
 * `$.mergeCheck.basis` is `as_built`. A `rebased` or legacy merge check (no basis) is the retest after merging main.
 */
export const asBuiltMergeCheck = (alias: string, stepType = `${alias}.step_type`): string =>
  `(${stepType} = 'merge' AND json_extract(${alias}.config_json, '$.mergeCheck.basis') = 'as_built')`;

/**
 * A check run's phase from the step that ran it (`step_dispatches AS d` left-joined to `check_runs AS c`): an as-built
 * merge check is an initial check, any other `merge` check is the retest after merging main, no dispatch at all is a
 * baseline of main, anything else an initial check.
 */
export const CHECK_PHASE = `CASE WHEN ${asBuiltMergeCheck('d')} THEN 'initial' WHEN d.step_type = 'merge' THEN 'merge_retest' WHEN d.id IS NULL THEN 'baseline' ELSE 'initial' END`;
/** Check runs that ran a command: the synthetic `docs-scoped-check` a docs-only slice records ran nothing. */
export const RAN_A_COMMAND = "c.command <> 'docs-scoped-check'";

/**
 * Each check command's runs in a window by phase, read through `check_runs_created` (a seek on `created_at`, a
 * primary-key lookup of the dispatch behind each run, then one sort to group), so a merge retest of the same command
 * never blurs its initial runs and the same command in two folders stays two rows. Averages of integer measures are rounded; a measure no run recorded is NULL. `cpuParallelism` is CPU time
 * over the wall time of the runs that measured CPU, so unmeasured runs never dilute it. Longest in all first.
 */
const SELECT_CHECK_STATS = `SELECT c.cwd AS cwd, c.command AS command, ${CHECK_PHASE} AS phase,
    count(*) AS runs,
    count(CASE WHEN c.outcome = 'passed' THEN 1 END) AS passed,
    count(CASE WHEN c.outcome <> 'passed' THEN 1 END) AS failed,
    count(CASE WHEN c.classification = 'timed_out' THEN 1 END) AS timedOut,
    count(CASE WHEN c.classification = 'did_not_run' THEN 1 END) AS didNotRun,
    sum(max(c.duration_ms, 0)) AS totalDurationMs,
    CAST(round(avg(max(c.duration_ms, 0))) AS INTEGER) AS avgDurationMs,
    max(max(c.duration_ms, 0)) AS maxDurationMs,
    count(c.cpu_ms) AS measuredRuns,
    CAST(round(avg(c.lease_wait_ms)) AS INTEGER) AS avgLeaseWaitMs,
    max(c.lease_wait_ms) AS maxLeaseWaitMs,
    avg(c.cpu_budget) AS avgCpuBudget,
    sum(c.cpu_ms) AS cpuMs,
    CAST(sum(c.cpu_ms) AS REAL) / nullif(sum(CASE WHEN c.cpu_ms IS NOT NULL THEN max(c.duration_ms, 0) END), 0) AS cpuParallelism,
    max(c.peak_rss_mb) AS peakRssMb,
    max(c.peak_procs) AS peakProcs,
    avg(c.host_load_before) AS avgHostLoadBefore,
    max(c.host_load_peak) AS maxHostLoadPeak
  FROM check_runs AS c INDEXED BY check_runs_created LEFT JOIN step_dispatches AS d ON d.id = c.dispatch_id
  WHERE c.created_at >= ? AND c.created_at < ? AND ${RAN_A_COMMAND}
  GROUP BY c.cwd, c.command, phase
  ORDER BY totalDurationMs DESC, command, cwd, phase`;

const ABORTED = `failure_kind IN (${RUNNER_ABORT_KINDS.map((kind) => `'${kind}'`).join(', ')})`;

/**
 * Each runner and model's finished dispatches in a window and how many of them aborted, read through
 * `step_dispatches_efficiency_time` (every row it holds ran on a runner). Highest abort rate first.
 */
const SELECT_RUNNER_ABORTS = `SELECT runner_kind AS runner, model_id AS model,
    count(*) AS dispatches,
    count(CASE WHEN ${ABORTED} THEN 1 END) AS aborts,
    count(CASE WHEN failure_kind = 'no_verdict' THEN 1 END) AS noVerdict,
    count(CASE WHEN failure_kind = 'runner_error' THEN 1 END) AS runnerError,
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

/** Thinking tokens are already inside output tokens, so the token total never adds them. */
const SELECT_RUN_MEASURES = `SELECT total(active_ms) AS activeMs, total(wait_ms) AS waitMs, total(held_ms) AS heldMs,
    total(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens) AS tokens,
    total(cost_usd) AS costUsd
  FROM step_dispatches WHERE run_id = ?`;

/** Most check runs one Check Health read covers, newest kept: only its first read, over the history before it, reaches this. */
const HEALTH_BATCH = 2_000;
/** Most unchanged repairs that read answers, newest kept: each costs its caller an output to open. */
const HEALTH_REPAIRS = 200;

const SELECT_LAST_CHECK_RUN = 'SELECT coalesce(max(id), 0) AS last FROM check_runs';

const SELECT_HEALTH_RUNS = `SELECT c.cwd AS cwd, c.command AS command, c.dispatch_id AS dispatchId, c.duration_ms AS durationMs, c.cpu_ms AS cpuMs,
    c.cpu_budget AS cpuBudget, c.host_load_before AS hostLoadBefore, CASE WHEN c.counts_known = 1 THEN c.passed END AS passed, c.created_at AS createdAt
  FROM check_runs AS c
  WHERE c.id > ? AND c.id <= ? AND c.outcome = 'passed' AND ${RAN_A_COMMAND}
  ORDER BY c.id`;

/** The steps of the run of check step `n` between the check `f` and it, read through the run index. */
const BETWEEN = `FROM step_dispatches AS x INDEXED BY step_dispatches_run_created
  WHERE x.run_id = n.run_id AND (x.created_at, x.rowid) > (f.created_at, f.rowid) AND (x.created_at, x.rowid) < (n.created_at, n.rowid)`;

/**
 * From each passed run `p` back to the check step before its own, where the same command in the same folder must have
 * failed its tests: a check that was skipped or replaced says nothing. A commit between the two (a head other than the
 * one built before the failure) means something changed. A check whose worker's failure this computer overruled
 * (`$.overruled`) passed, so its kept failed rows are evidence against the worker, never a failure a repair answered.
 * The bounded span drives it (CROSS JOIN fixes the order).
 */
const SELECT_UNCHANGED_REPAIRS = `SELECT c.cwd AS cwd, coalesce(c.slice_id, f.run_id) AS workId, c.output_hash AS outputHash, f.created_at AS createdAt
  FROM check_runs AS p
  CROSS JOIN step_dispatches AS n ON n.id = p.dispatch_id AND n.step_type IN ('command', 'merge')
  CROSS JOIN step_dispatches AS f ON f.id = (SELECT x.id FROM step_dispatches AS x INDEXED BY step_dispatches_run_created
    WHERE x.run_id = n.run_id AND (x.created_at, x.rowid) < (n.created_at, n.rowid) AND x.step_type IN ('command', 'merge')
    ORDER BY x.created_at DESC, x.rowid DESC LIMIT 1)
  CROSS JOIN check_runs AS c INDEXED BY check_runs_dispatch ON c.dispatch_id = f.id AND c.cwd = p.cwd AND c.command = p.command
  WHERE p.id > ? AND p.id <= ? AND p.outcome = 'passed' AND f.created_at >= ?
    AND json_extract(f.config_json, '$.overruled') IS NULL
    AND c.classification = 'tests_failed' AND c.output_hash IS NOT NULL
    AND EXISTS (SELECT 1 ${BETWEEN} AND x.step_type = 'repair')
    AND NOT EXISTS (SELECT 1 ${BETWEEN} AND x.head_commit IS NOT NULL
      AND x.head_commit IS NOT (SELECT b.head_commit FROM step_dispatches AS b INDEXED BY step_dispatches_run_created
        WHERE b.run_id = f.run_id AND (b.created_at, b.rowid) < (f.created_at, f.rowid) AND b.head_commit IS NOT NULL
        ORDER BY b.created_at DESC, b.rowid DESC LIMIT 1))
  ORDER BY p.id DESC LIMIT ${HEALTH_REPAIRS}`;

/** The passed runs of check steps whose worker's failure this computer overruled, read by id through the bounded span and the dispatch's key. */
const SELECT_OVERRULED_RUNS = `SELECT json_extract(d.config_json, '$.overruled.workerId') AS workerId, coalesce(c.slice_id, d.run_id) AS workId, c.created_at AS createdAt
  FROM check_runs AS c CROSS JOIN step_dispatches AS d ON d.id = c.dispatch_id
  WHERE c.id > ? AND c.id <= ? AND c.outcome = 'passed' AND json_extract(d.config_json, '$.overruled.workerId') IS NOT NULL
  ORDER BY c.id`;

/** A dispatch's turns, each with the cost saved when it finished. */
const SELECT_DISPATCH_TURNS = `SELECT input_tokens AS inputTokens, output_tokens AS outputTokens,
    cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
    cost_usd AS costUsd, cost_source AS costSource, active_ms AS activeMs, wait_ms AS waitMs,
    telemetry_quality AS telemetryQuality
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

interface DispatchTurnRow {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly costUsd: number;
  readonly costSource: StoredTurnCostSource | null;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly telemetryQuality: 'full' | 'partial' | null;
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
    const values: SQLInputValue[] = [since, ...pinned.map(([key]) => filter[key] ?? null)];
    const rows = this.conn.prepare(sql).all({ $until: until }, ...values) as unknown as RankingRow[];
    return rows.map(({ reportedDispatches, estimatedDispatches, mixedDispatches, pricedFirstAttempts, ...row }) => ({
      ...row,
      effectiveCostUsd: pricedFirstAttempts > 0 ? (row.firstAttemptCostUsd + row.reworkCostUsd) / row.firstAttemptCount : null,
      costSource: costSourceOf(reportedDispatches, estimatedDispatches, mixedDispatches),
    }));
  }

  /** Each check command's runs created in `[since, until)`, one row per phase: outcomes, durations and resource measures, longest in all first. */
  checkStats(window: Window): CheckStat[] {
    return this.conn.prepare(SELECT_CHECK_STATS).all(window.since, window.until) as unknown as CheckStat[];
  }

  /**
   * The check runs recorded since run `cursor` (null: none read yet), the newest `HEALTH_BATCH` at most. Ids are reused
   * when the newest runs are deleted, so a cursor past the last one starts from it.
   */
  checkRunsSince(cursor: number | null): CheckRunSpan {
    const { last } = this.conn.prepare(SELECT_LAST_CHECK_RUN).get() as { last: number };
    return { after: Math.max(0, last - HEALTH_BATCH, Math.min(cursor ?? 0, last)), last };
  }

  /** The passing runs of `span`, oldest first, for Check Health. */
  healthRuns(span: CheckRunSpan): HealthRun[] {
    return this.conn.prepare(SELECT_HEALTH_RUNS).all(span.after, span.last) as unknown as HealthRun[];
  }

  /** The checks failed since `since` that passed in `span` after a repair that changed nothing, newest first. */
  unchangedRepairs(span: CheckRunSpan, since: number): UnchangedRepair[] {
    return this.conn.prepare(SELECT_UNCHANGED_REPAIRS).all(span.after, span.last, since) as unknown as UnchangedRepair[];
  }

  /** The passing runs of `span` that overruled a worker's failure, oldest first. */
  overruledRuns(span: CheckRunSpan): OverruledRun[] {
    return this.conn.prepare(SELECT_OVERRULED_RUNS).all(span.after, span.last) as unknown as OverruledRun[];
  }

  /** Each runner and model's finished dispatches created in `[since, until)` and how many aborted, highest rate first. */
  runnerAbortStats(window: Window): RunnerAbortStat[] {
    return this.conn.prepare(SELECT_RUNNER_ABORTS).all(window.since, window.until) as unknown as RunnerAbortStat[];
  }

  /** What one run's dispatches spent in all; zeros for a run with none. */
  runMeasures(runId: string): RunMeasures {
    return this.conn.prepare(SELECT_RUN_MEASURES).get(runId) as unknown as RunMeasures;
  }

  /**
   * Sums a dispatch's `turns` telemetry in one indexed query. Each turn's saved cost counts as it is: it was priced once,
   * when it finished. A positive cost with no source (saved before sources were stamped) is the runner's own.
   */
  dispatchTelemetry(dispatchId: string): DispatchTelemetry {
    const turns = this.conn.prepare(SELECT_DISPATCH_TURNS).all(dispatchId) as unknown as DispatchTurnRow[];
    let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, thoughtTokens = 0;
    let reportedUsd = 0, estimatedUsd = 0, activeMs = 0, waitMs = 0, fullTurns = 0;
    for (const turn of turns) {
      inputTokens += turn.inputTokens;
      outputTokens += turn.outputTokens;
      cacheReadTokens += turn.cacheReadTokens;
      cacheWriteTokens += turn.cacheWriteTokens;
      thoughtTokens += turn.thoughtTokens;
      activeMs += turn.activeMs;
      waitMs += turn.waitMs;
      if (turn.telemetryQuality === 'full') fullTurns += 1;
      if (turn.costSource === 'estimated') estimatedUsd += turn.costUsd;
      else reportedUsd += turn.costUsd;
    }
    const costSource = reportedUsd > 0 && estimatedUsd > 0 ? 'mixed' : reportedUsd > 0 ? 'reported' : estimatedUsd > 0 ? 'estimated' : null;
    const telemetryQuality = turns.length === 0 ? null : fullTurns === turns.length ? 'full' : 'partial';
    return {
      turnCount: turns.length, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, thoughtTokens,
      costUsd: reportedUsd + estimatedUsd, costSource, activeMs, waitMs, telemetryQuality,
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
