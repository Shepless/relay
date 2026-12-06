import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import type { SQLInputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';

type RankingFilter = RpcInput<'efficiency.stepRankings'>;
type StepRanking = RpcOutput<'efficiency.stepRankings'>['rows'][number];
type RunMeasures = RpcOutput<'efficiency.runMeasures'>;

/** A dispatch still running whose last sign of life is older than the watchdog's cut-off. */
interface StaleDispatch {
  readonly id: string;
  readonly runId: string;
  readonly createdAt: number;
  /** Null when the dispatch never beat: it is stale once it was created before the cut-off. */
  readonly lastHeartbeatAt: number | null;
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
 * it, and a model that only ever ran retries has no rate (NULL), ranked after every model that has one. The cache hit rate counts only dispatches whose runner
 * reported full telemetry, so a runner that leaves cache tokens out never reads as a 0% hit.
 */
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
  CAST(sum(CASE WHEN telemetry_quality = 'full' THEN cache_read_tokens END) AS REAL)
    / nullif(sum(CASE WHEN telemetry_quality = 'full' THEN input_tokens + cache_read_tokens + cache_write_tokens END), 0)
    AS cacheHitRate`;

const GROUPING = 'workflow_slug, workflow_kind, step_name, runner_kind, model_id, effort, speed';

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
    const sql = `SELECT ${RANKING_COLUMNS} FROM step_dispatches
      WHERE ${RANKED}${pinned.map(([, column]) => ` AND ${column} = ?`).join('')}
      GROUP BY ${GROUPING}
      ORDER BY workflow_slug, step_name, firstPassRate DESC NULLS LAST, avgCostUsd, runner_kind, model_id, effort, speed`;
    const values: SQLInputValue[] = [since, until, ...pinned.map(([key]) => filter[key] ?? null)];
    return this.conn.prepare(sql).all(...values) as unknown as StepRanking[];
  }

  /** What one run's dispatches spent in all; zeros for a run with none. */
  runMeasures(runId: string): RunMeasures {
    return this.conn.prepare(SELECT_RUN_MEASURES).get(runId) as unknown as RunMeasures;
  }

  /** Running dispatches with no sign of life since `before` (epoch ms), for the watchdog to reconcile. */
  findStaleDispatches(before: number): StaleDispatch[] {
    return this.conn.prepare(SELECT_STALE).all(before, before) as unknown as StaleDispatch[];
  }
}
