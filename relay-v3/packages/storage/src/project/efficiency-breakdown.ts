// Efficiency rollups over a time window: where the money went, where the delivery time went, how dispatches failed and
// were judged, and how well each model's prompt cache worked. Each reader is a fixed number of indexed queries whose
// work grows with the window, never with the project's history (project.db 015's `step_dispatches_step_time` and
// `check_runs_created`, 017's `turns_chat_created` and `pipeline_events_at`).
import { estimateCost, type CostSource } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { CACHE_REPORTED, type Window } from './efficiency';

type SpendCategory = 'delivery' | 'playbook' | 'release' | 'worker' | 'lead_chat';
type SpendPhase = 'build' | 'review' | 'repair' | 'test' | 'merge' | 'playbook' | 'release' | 'worker' | 'lead_chat';

/** Failures and models listed at most: the long tail is noise on a chart. */
const MAX_FAILURES = 25;
const MAX_MODELS = 50;

/** Cost, token and time totals every spend and cache row carries. */
interface Totals {
  readonly costUsd: number;
  readonly reportedCostUsd: number;
  readonly estimatedCostUsd: number;
  /** `unknown` when nothing was costed. */
  readonly costSource: CostSource;
  readonly activeMs: number;
}

interface SpendCategoryRow extends Totals {
  readonly category: SpendCategory;
  readonly dispatches: number;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** Null when no dispatch or turn reported its cache, so an unreporting runner never reads as a 0% hit. */
  readonly cacheHitRate: number | null;
}

interface SpendPhaseRow extends Totals {
  readonly phase: SpendPhase;
  /** Step dispatches only: Lead chat turns are counted in `turns` of the category. */
  readonly dispatches: number;
}

interface SpendBreakdown extends Omit<Totals, 'activeMs'> {
  /** Dispatches and chat turns that used tokens on a model Relay has no price for, or on none. */
  readonly uncostedTurns: number;
  readonly categories: SpendCategoryRow[];
  readonly phases: SpendPhaseRow[];
}

interface TimeSplit {
  readonly llmActiveMs: number;
  readonly llmWaitMs: number;
  readonly initialCheckMs: number;
  readonly mergeRetestMs: number;
  readonly baselineCheckMs: number;
  readonly checkLeaseWaitMs: number;
  readonly queueWaitMs: number;
  readonly holdWaitMs: number;
}

interface FailureStat {
  /** A free string, not `StepFailureKind`: retired kinds (`tool_blocked_blank`) stay in old rows. */
  readonly failureKind: string;
  readonly count: number;
  readonly timeLostMs: number;
  readonly costLostUsd: number;
}

interface VerdictStat {
  readonly verdict: string;
  readonly count: number;
  readonly totalActiveMs: number;
  readonly totalCostUsd: number;
}

interface ModelCacheStat extends Omit<Totals, 'costUsd' | 'activeMs'> {
  readonly runner: string;
  readonly model: string;
  readonly dispatches: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly totalCostUsd: number;
  /** Null when no dispatch of the model reported its cache. */
  readonly cacheHitRate: number | null;
}

// ── SQL ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Token, time and cache sums of one group, plus the cost the rows recorded by source. Rows with no `cost_source` were
 * never costed: their tokens are summed apart so the reader can price them (`unsourced*`). Written unqualified, so it
 * reads `step_dispatches` and `turns` alike.
 */
const GROUP_COLUMNS = `sum(active_ms) AS activeMs,
  sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens, sum(cache_read_tokens) AS cacheReadTokens,
  sum(cache_write_tokens) AS cacheWriteTokens, sum(thought_tokens) AS thoughtTokens,
  sum(CASE WHEN ${CACHE_REPORTED} THEN cache_read_tokens END) AS cachedReadTokens,
  sum(CASE WHEN ${CACHE_REPORTED} THEN input_tokens + cache_read_tokens + cache_write_tokens END) AS cachedPromptTokens,
  total(CASE cost_source WHEN 'reported' THEN cost_usd END) AS reportedUsd,
  total(CASE cost_source WHEN 'estimated' THEN cost_usd END) AS estimatedUsd,
  total(CASE cost_source WHEN 'mixed' THEN cost_usd END) AS mixedUsd,
  count(CASE WHEN cost_source IS NULL AND input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + thought_tokens > 0
    THEN 1 END) AS unsourcedRows,
  sum(CASE WHEN cost_source IS NULL THEN input_tokens END) AS unsourcedInputTokens,
  sum(CASE WHEN cost_source IS NULL THEN output_tokens END) AS unsourcedOutputTokens,
  sum(CASE WHEN cost_source IS NULL THEN cache_read_tokens END) AS unsourcedCacheReadTokens,
  sum(CASE WHEN cost_source IS NULL THEN cache_write_tokens END) AS unsourcedCacheWriteTokens,
  sum(CASE WHEN cost_source IS NULL THEN thought_tokens END) AS unsourcedThoughtTokens`;

/** The part of a mixed dispatch's cost its turns reported; the rest of `mixedUsd` was estimated. */
const MIXED_REPORTED = `total(CASE WHEN d.cost_source = 'mixed' THEN
  (SELECT total(t.cost_usd) FROM turns AS t WHERE t.dispatch_id = d.id AND t.cost_source = 'reported') END) AS mixedReportedUsd`;

/** Finished dispatches created in a window, read through the index of every finished step. */
const FINISHED = 'step_dispatches AS d INDEXED BY step_dispatches_step_time';
const FINISHED_IN_WINDOW = 'd.ended_at IS NOT NULL AND d.created_at >= ? AND d.created_at < ?';

/**
 * A dispatch's category: a release run's, else a slice's (delivery), else a Lead-coordinated worker's (no workflow),
 * else a playbook's. Its phase is its step for delivery work and the category itself for the rest.
 */
const CATEGORY = `CASE WHEN d.workflow_kind = 'release' THEN 'release' WHEN r.slice_id IS NOT NULL THEN 'delivery'
  WHEN d.workflow_slug IS NULL THEN 'worker' ELSE 'playbook' END`;
const PHASE = `CASE WHEN d.workflow_kind = 'release' THEN 'release' WHEN r.slice_id IS NULL THEN
    CASE WHEN d.workflow_slug IS NULL THEN 'worker' ELSE 'playbook' END
  ELSE CASE d.step_type WHEN 'review' THEN 'review' WHEN 'repair' THEN 'repair' WHEN 'command' THEN 'test'
    WHEN 'merge' THEN 'merge' ELSE 'build' END END`;

const SELECT_SPEND_DISPATCHES = `SELECT ${CATEGORY} AS category, ${PHASE} AS phase, d.model_id AS model, count(*) AS units,
    sum((SELECT count(*) FROM turns AS n WHERE n.dispatch_id = d.id)) AS turns, ${GROUP_COLUMNS}, ${MIXED_REPORTED}
  FROM ${FINISHED} LEFT JOIN runs AS r ON r.id = d.run_id
  WHERE ${FINISHED_IN_WINDOW}
  GROUP BY category, phase, d.model_id`;

/** Chat turns (no dispatch), grouped by the model that answered: the turn's own, else its session's. */
const SELECT_SPEND_CHAT = `SELECT coalesce(t.model_id, (SELECT s.model_id FROM sessions AS s WHERE s.id = t.session_id)) AS model,
    count(*) AS units, ${GROUP_COLUMNS}, 0 AS mixedReportedUsd
  FROM turns AS t INDEXED BY turns_chat_created
  WHERE t.dispatch_id IS NULL AND t.created_at >= ? AND t.created_at < ?
  GROUP BY model`;

/** Dispatches of delivery runs only: a playbook, release or worker dispatch is not slice delivery time. */
const SELECT_LLM_TIME = `SELECT coalesce(sum(d.active_ms), 0) AS activeMs, coalesce(sum(d.wait_ms), 0) AS waitMs
  FROM step_dispatches AS d INDEXED BY step_dispatches_step_time JOIN runs AS r ON r.id = d.run_id
  WHERE d.ended_at IS NOT NULL AND d.runner_kind IS NOT NULL AND r.slice_id IS NOT NULL
    AND d.created_at >= ? AND d.created_at < ?`;

/**
 * A check's phase from the step that ran it: a `merge` step's is a retest after the merge, no dispatch at all is a
 * baseline of the main branch, anything else an initial check. The synthetic `docs-scoped-check` ran nothing.
 */
const SELECT_CHECK_TIME = `SELECT CASE WHEN d.step_type = 'merge' THEN 'merge_retest' WHEN d.id IS NULL THEN 'baseline' ELSE 'initial' END AS phase,
    coalesce(sum(max(c.duration_ms, 0)), 0) AS durationMs, coalesce(sum(c.lease_wait_ms), 0) AS leaseWaitMs
  FROM check_runs AS c INDEXED BY check_runs_created LEFT JOIN step_dispatches AS d ON d.id = c.dispatch_id
  WHERE c.created_at >= ? AND c.created_at < ? AND c.command <> 'docs-scoped-check'
  GROUP BY phase`;

/** Events that put a slice on hold; any event moving a slice into (or keeping it in) `queued` otherwise starts a queue wait. */
const HOLD_EVENTS = ['hold', 'gate', 'gate_refused', 'stopped'].map((kind) => `'${kind}'`).join(', ');

/**
 * Each wait is the time from its event to the slice's next event, so it is found even though no dispatch is open and
 * `step_dispatches.held_ms` stays 0 (queueing and holds happen between dispatches). A wait with no next event yet is
 * still going: it runs to `?` (the window's end, or now). A wait counts in the window it started in.
 */
const SELECT_WAITS = `SELECT CASE WHEN e.kind IN (${HOLD_EVENTS}) THEN 'hold' ELSE 'queue' END AS wait,
    coalesce(sum(max(0, coalesce((SELECT n.at FROM pipeline_events AS n INDEXED BY pipeline_events_slice WHERE n.slice_id = e.slice_id AND n.id > e.id ORDER BY n.id LIMIT 1), ?) - e.at)), 0) AS ms
  FROM pipeline_events AS e INDEXED BY pipeline_events_at
  WHERE e.at >= ? AND e.at < ? AND (e.kind IN (${HOLD_EVENTS}) OR e.to_state = 'queued')
  GROUP BY wait`;

const SELECT_FAILURES = `SELECT failure_kind AS failureKind, count(*) AS count, sum(active_ms) AS timeLostMs, total(cost_usd) AS costLostUsd
  FROM step_dispatches AS d INDEXED BY step_dispatches_step_time
  WHERE d.ended_at IS NOT NULL AND d.failure_kind IS NOT NULL AND d.created_at >= ? AND d.created_at < ?
  GROUP BY failure_kind ORDER BY count DESC, failure_kind LIMIT ${MAX_FAILURES}`;

const SELECT_VERDICTS = `SELECT verdict, count(*) AS count, sum(active_ms) AS totalActiveMs, total(cost_usd) AS totalCostUsd
  FROM step_dispatches AS d INDEXED BY step_dispatches_step_time
  WHERE d.ended_at IS NOT NULL AND d.verdict IS NOT NULL AND d.created_at >= ? AND d.created_at < ?
  GROUP BY verdict ORDER BY count DESC, verdict`;

/** Every model that ran, busiest first, over the same dispatches the spend counts (workers and playbooks too). */
const SELECT_MODEL_CACHE = `SELECT d.runner_kind AS runner, d.model_id AS model, count(*) AS units, ${GROUP_COLUMNS}, ${MIXED_REPORTED}
  FROM ${FINISHED}
  WHERE d.runner_kind IS NOT NULL AND d.model_id IS NOT NULL AND ${FINISHED_IN_WINDOW}
  GROUP BY d.runner_kind, d.model_id
  ORDER BY sum(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens + thought_tokens) DESC, d.runner_kind, d.model_id
  LIMIT ${MAX_MODELS}`;

// ── Costing ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** What `GROUP_COLUMNS` and `MIXED_REPORTED` select for one group (nullable sums are null when no row matched). */
interface GroupRow {
  readonly units: number;
  readonly activeMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
  readonly cachedReadTokens: number | null;
  readonly cachedPromptTokens: number | null;
  readonly reportedUsd: number;
  readonly estimatedUsd: number;
  readonly mixedUsd: number;
  readonly mixedReportedUsd: number;
  readonly unsourcedRows: number;
  readonly unsourcedInputTokens: number | null;
  readonly unsourcedOutputTokens: number | null;
  readonly unsourcedCacheReadTokens: number | null;
  readonly unsourcedCacheWriteTokens: number | null;
  readonly unsourcedThoughtTokens: number | null;
}

interface GroupCost {
  readonly reportedUsd: number;
  readonly estimatedUsd: number;
  /** Rows with tokens that no price could be put on. */
  readonly uncosted: number;
}

const sourceOf = (reported: number, estimated: number): CostSource =>
  reported > 0 && estimated > 0 ? 'mixed' : reported > 0 ? 'reported' : estimated > 0 ? 'estimated' : 'unknown';

/**
 * A group's reported and estimated dollars. A mixed dispatch's reported share comes from its turns; rows never costed
 * (before 017) are estimated here from their tokens at `model`'s list price, once for the group. The price is taken
 * at the mean request, so a long-context tier applies only when a typical request reaches it, not the group's sum.
 */
function costOf(group: GroupRow, model: string | null): GroupCost {
  const reportedUsd = group.reportedUsd + group.mixedReportedUsd;
  let estimatedUsd = group.estimatedUsd + Math.max(0, group.mixedUsd - group.mixedReportedUsd);
  const n = group.unsourcedRows;
  if (n === 0) return { reportedUsd, estimatedUsd, uncosted: 0 };
  const mean = (tokens: number | null): number => (tokens ?? 0) / n;
  const estimate = estimateCost(model, {
    inputTokens: mean(group.unsourcedInputTokens), outputTokens: mean(group.unsourcedOutputTokens),
    cacheReadTokens: mean(group.unsourcedCacheReadTokens), cacheWriteTokens: mean(group.unsourcedCacheWriteTokens),
    thoughtTokens: mean(group.unsourcedThoughtTokens),
  });
  if (estimate.costSource === 'unknown') return { reportedUsd, estimatedUsd, uncosted: n };
  estimatedUsd += estimate.costUsd * n;
  return { reportedUsd, estimatedUsd, uncosted: 0 };
}

const hitRate = (cached: number, prompt: number): number | null => (prompt > 0 ? cached / prompt : null);

/** Running totals of the groups folded into one category or phase. */
interface Fold {
  dispatches: number;
  turns: number;
  reportedUsd: number;
  estimatedUsd: number;
  activeMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cachedReadTokens: number;
  cachedPromptTokens: number;
}

const emptyFold = (): Fold => ({
  dispatches: 0, turns: 0, reportedUsd: 0, estimatedUsd: 0, activeMs: 0,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cachedReadTokens: 0, cachedPromptTokens: 0,
});

function fold(into: Fold, group: GroupRow, cost: GroupCost, kind: { dispatches: number; turns: number }): void {
  into.dispatches += kind.dispatches;
  into.turns += kind.turns;
  into.reportedUsd += cost.reportedUsd;
  into.estimatedUsd += cost.estimatedUsd;
  into.activeMs += group.activeMs;
  into.inputTokens += group.inputTokens;
  into.outputTokens += group.outputTokens;
  into.cacheReadTokens += group.cacheReadTokens;
  into.cacheWriteTokens += group.cacheWriteTokens;
  into.cachedReadTokens += group.cachedReadTokens ?? 0;
  into.cachedPromptTokens += group.cachedPromptTokens ?? 0;
}

/** `key`'s running totals, started on first use. */
function slot<K>(folds: Map<K, Fold>, key: K): Fold {
  const existing = folds.get(key);
  if (existing) return existing;
  const created = emptyFold();
  folds.set(key, created);
  return created;
}

const costTotalsOf = (sum: Fold): Omit<Totals, 'activeMs'> => ({
  costUsd: sum.reportedUsd + sum.estimatedUsd, reportedCostUsd: sum.reportedUsd, estimatedCostUsd: sum.estimatedUsd,
  costSource: sourceOf(sum.reportedUsd, sum.estimatedUsd),
});

const totalsOf = (sum: Fold): Totals => ({ ...costTotalsOf(sum), activeMs: sum.activeMs });

const byCostThen = <T extends { readonly costUsd: number }>(key: (row: T) => string) => (a: T, b: T): number =>
  b.costUsd - a.costUsd || key(a).localeCompare(key(b));

// ── Readers ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface DispatchGroup extends GroupRow {
  readonly category: Exclude<SpendCategory, 'lead_chat'>;
  readonly phase: Exclude<SpendPhase, 'lead_chat'>;
  readonly model: string | null;
  readonly turns: number;
}

interface ChatGroup extends GroupRow {
  readonly model: string | null;
}

/**
 * Everything spent in `[since, until)`, in two indexed queries: finished dispatches of every kind (delivery,
 * playbooks, releases, Lead-coordinated workers) and the chat turns that belong to no dispatch (Lead Chat). Each
 * figure is split into what the runner reported and what Relay estimated from its price list.
 */
export function readSpendBreakdown(conn: SqlConnection, window: Window): SpendBreakdown {
  const dispatches = conn.prepare(SELECT_SPEND_DISPATCHES).all(window.since, window.until) as unknown as DispatchGroup[];
  const chat = conn.prepare(SELECT_SPEND_CHAT).all(window.since, window.until) as unknown as ChatGroup[];

  const categories = new Map<SpendCategory, Fold>();
  const phases = new Map<SpendPhase, Fold>();
  const all = emptyFold();
  let uncostedTurns = 0;
  const add = (category: SpendCategory, phase: SpendPhase, group: GroupRow, model: string | null, kind: { dispatches: number; turns: number }): void => {
    const cost = costOf(group, model);
    uncostedTurns += cost.uncosted;
    for (const target of [all, slot(categories, category), slot(phases, phase)]) fold(target, group, cost, kind);
  };
  for (const group of dispatches) add(group.category, group.phase, group, group.model, { dispatches: group.units, turns: group.turns });
  for (const group of chat) add('lead_chat', 'lead_chat', group, group.model, { dispatches: 0, turns: group.units });

  return {
    ...costTotalsOf(all), uncostedTurns,
    categories: [...categories].map(([category, sum]): SpendCategoryRow => ({
      category, ...totalsOf(sum), dispatches: sum.dispatches, turns: sum.turns,
      inputTokens: sum.inputTokens, outputTokens: sum.outputTokens, cacheReadTokens: sum.cacheReadTokens, cacheWriteTokens: sum.cacheWriteTokens,
      cacheHitRate: hitRate(sum.cachedReadTokens, sum.cachedPromptTokens),
    })).sort(byCostThen((row) => row.category)),
    phases: [...phases].map(([phase, sum]): SpendPhaseRow => ({ phase, ...totalsOf(sum), dispatches: sum.dispatches }))
      .sort(byCostThen((row) => row.phase)),
  };
}

/**
 * Where delivery time went in `[since, until)`, in three indexed queries: model time and waiting of delivery dispatches,
 * check time by phase (with the lease wait of every check), and queue and hold waits from `pipeline_events`. A wait
 * still going is counted up to `min(until, now)`.
 */
export function readTimeSplit(conn: SqlConnection, window: Window, now: number = Date.now()): TimeSplit {
  const llm = conn.prepare(SELECT_LLM_TIME).get(window.since, window.until) as unknown as { activeMs: number; waitMs: number };
  const checks = conn.prepare(SELECT_CHECK_TIME).all(window.since, window.until) as unknown as { phase: string; durationMs: number; leaseWaitMs: number }[];
  const waits = conn.prepare(SELECT_WAITS).all(Math.min(window.until, now), window.since, window.until) as unknown as { wait: string; ms: number }[];
  const checkMs = (phase: string): number => checks.find((row) => row.phase === phase)?.durationMs ?? 0;
  const waitMs = (wait: string): number => waits.find((row) => row.wait === wait)?.ms ?? 0;
  return {
    llmActiveMs: llm.activeMs, llmWaitMs: llm.waitMs,
    initialCheckMs: checkMs('initial'), mergeRetestMs: checkMs('merge_retest'), baselineCheckMs: checkMs('baseline'),
    checkLeaseWaitMs: checks.reduce((sum, row) => sum + row.leaseWaitMs, 0),
    queueWaitMs: waitMs('queue'), holdWaitMs: waitMs('hold'),
  };
}

/**
 * How finished dispatches created in `[since, until)` failed (most common first, at most 25 kinds) and how reviewers
 * ruled, in two indexed queries. Failure kinds are read as they were stored, so a kind retired since still counts.
 */
export function readFailureVerdictStats(conn: SqlConnection, window: Window): { failures: FailureStat[]; verdicts: VerdictStat[] } {
  return {
    failures: conn.prepare(SELECT_FAILURES).all(window.since, window.until) as unknown as FailureStat[],
    verdicts: conn.prepare(SELECT_VERDICTS).all(window.since, window.until) as unknown as VerdictStat[],
  };
}

/**
 * Each runner and model's tokens, cost and prompt cache hit rate over dispatches created in `[since, until)`, in one
 * indexed query: the busiest 50 models. The hit rate counts only dispatches that reported their cache
 * (`CACHE_REPORTED`), so a runner that leaves cache tokens out is unmeasured, not 0%.
 */
export function readModelCacheStats(conn: SqlConnection, window: Window): ModelCacheStat[] {
  const groups = conn.prepare(SELECT_MODEL_CACHE).all(window.since, window.until) as unknown as (GroupRow & { runner: string; model: string })[];
  return groups.map((group): ModelCacheStat => {
    const cost = costOf(group, group.model);
    return {
      runner: group.runner, model: group.model, dispatches: group.units,
      inputTokens: group.inputTokens, outputTokens: group.outputTokens, cacheReadTokens: group.cacheReadTokens,
      cacheWriteTokens: group.cacheWriteTokens, thoughtTokens: group.thoughtTokens,
      totalCostUsd: cost.reportedUsd + cost.estimatedUsd, reportedCostUsd: cost.reportedUsd, estimatedCostUsd: cost.estimatedUsd,
      costSource: sourceOf(cost.reportedUsd, cost.estimatedUsd),
      cacheHitRate: hitRate(group.cachedReadTokens ?? 0, group.cachedPromptTokens ?? 0),
    };
  });
}
