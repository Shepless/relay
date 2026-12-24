// Efficiency rollups over a time window: where the money went, where the delivery time went, how dispatches failed and
// were judged, and how well each model's prompt cache worked. Each reader is a fixed number of indexed queries whose
// work grows with the window, never with the project's history (project.db 015's `step_dispatches_step_time` and
// `check_runs_created`, 017's `turns_chat_created` and `pipeline_events_at`).
import { estimateCost, type CostSource, type ReviewVerdict } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { CACHE_REPORTED, CHECK_PHASE, RAN_A_COMMAND, type Window } from './efficiency';

type SpendCategory = 'delivery' | 'playbook' | 'release' | 'worker' | 'lead_chat';
type SpendPhase = 'build' | 'review' | 'repair' | 'test' | 'merge' | 'playbook' | 'release' | 'worker' | 'lead_chat';

/** Failures and models listed at most: the long tail is noise on a chart. */
const MAX_FAILURES = 25;
const MAX_MODELS = 50;
/** Event and dependency rows read for the parallelism estimate; a window with more goes without it. */
const MAX_EVENT_ROWS = 20_000;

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

interface SpendBreakdown extends Omit<Totals, 'costUsd' | 'activeMs'> {
  readonly totalCostUsd: number;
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
  readonly parallelism?: Parallelism;
}

interface Parallelism {
  readonly avgConcurrency: number | null;
  readonly peakConcurrency: number;
  readonly singleSlicePct: number | null;
  readonly depWaitMs: number;
  readonly readyWaitMs: number;
  readonly slicesBuilt: number;
}

interface FailureStat {
  /** A free string, not `StepFailureKind`: retired kinds (`tool_blocked_blank`) stay in old rows. */
  readonly failureKind: string;
  readonly count: number;
  readonly timeLostMs: number;
  readonly costLostUsd: number;
}

interface VerdictStat {
  /** `step_dispatches.verdict` is CHECKed to the review verdicts. */
  readonly verdict: ReviewVerdict;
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

/**
 * Dispatches of delivery runs only: a playbook, release or worker dispatch is not slice delivery time. `building` is the
 * slices admitted right now, read in the same statement for the parallelism estimate to walk back from.
 */
const SELECT_LLM_TIME = `SELECT coalesce(sum(d.active_ms), 0) AS activeMs, coalesce(sum(d.wait_ms), 0) AS waitMs,
    (SELECT json_group_array(id) FROM slices INDEXED BY slices_active WHERE state = 'active' AND hold_code IS NULL) AS building
  FROM step_dispatches AS d INDEXED BY step_dispatches_step_time JOIN runs AS r ON r.id = d.run_id
  WHERE d.ended_at IS NOT NULL AND d.runner_kind IS NOT NULL AND r.slice_id IS NOT NULL
    AND d.created_at >= ? AND d.created_at < ?`;

/** Check time and lease wait by phase, as `checkStats` splits them. */
const SELECT_CHECK_TIME = `SELECT ${CHECK_PHASE} AS phase,
    coalesce(sum(max(c.duration_ms, 0)), 0) AS durationMs, coalesce(sum(c.lease_wait_ms), 0) AS leaseWaitMs
  FROM check_runs AS c INDEXED BY check_runs_created LEFT JOIN step_dispatches AS d ON d.id = c.dispatch_id
  WHERE c.created_at >= ? AND c.created_at < ? AND ${RAN_A_COMMAND}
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

/** Whether the slice is admitted and unheld once event `alias` has happened. */
const buildingAfter = (alias: string): string => `(${alias}.to_state IS 'active' AND ${alias}.kind NOT IN (${HOLD_EVENTS}))`;

/**
 * Every event since the window began, newest first (those past its end only rebuild the state at its end), with whether
 * the slice was building before and after it; an event leaving a slice queued repeats once per dependency of that slice,
 * with when the prerequisite completed.
 */
const SELECT_EVENTS = `SELECT e.id, e.slice_id AS sliceId, e.at,
    CASE WHEN e.kind IN (${HOLD_EVENTS}) THEN 'hold' WHEN e.to_state = 'queued' THEN 'queue' END AS wait,
    ${buildingAfter('e')} AS after,
    coalesce((SELECT ${buildingAfter('p')} FROM pipeline_events AS p INDEXED BY pipeline_events_slice
      WHERE p.slice_id = e.slice_id AND p.id < e.id ORDER BY p.id DESC LIMIT 1), 0) AS before,
    dep.depends_on_id AS dependsOn, (SELECT state FROM slices WHERE id = dep.depends_on_id) AS dependsOnState,
    (SELECT c.at FROM pipeline_events AS c INDEXED BY pipeline_events_slice
      WHERE c.slice_id = dep.depends_on_id AND c.to_state = 'completed' ORDER BY c.id LIMIT 1) AS completedAt
  FROM pipeline_events AS e INDEXED BY pipeline_events_at
    LEFT JOIN slice_dependencies AS dep ON dep.slice_id = e.slice_id AND e.to_state = 'queued'
  WHERE e.at >= ?
  ORDER BY e.at DESC, e.slice_id DESC, e.id DESC
  LIMIT ${MAX_EVENT_ROWS + 1}`;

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

  const { costUsd: totalCostUsd, ...split } = costTotalsOf(all);
  return {
    totalCostUsd, ...split, uncostedTurns,
    categories: [...categories].map(([category, sum]): SpendCategoryRow => ({
      category, ...totalsOf(sum), dispatches: sum.dispatches, turns: sum.turns,
      inputTokens: sum.inputTokens, outputTokens: sum.outputTokens, cacheReadTokens: sum.cacheReadTokens, cacheWriteTokens: sum.cacheWriteTokens,
      cacheHitRate: hitRate(sum.cachedReadTokens, sum.cachedPromptTokens),
    })).sort(byCostThen((row) => row.category)),
    phases: [...phases].map(([phase, sum]): SpendPhaseRow => ({ phase, ...totalsOf(sum), dispatches: sum.dispatches }))
      .sort(byCostThen((row) => row.phase)),
  };
}

// ── Waits and parallelism ────────────────────────────────────────────────────────────────────────────────────────

interface EventRow {
  readonly id: number;
  readonly sliceId: string;
  readonly at: number;
  readonly wait: 'queue' | 'hold' | null;
  readonly after: number;
  readonly before: number;
  readonly dependsOn: string | null;
  readonly dependsOnState: string | null;
  readonly completedAt: number | null;
}

/** One event, and when the last of its slice's prerequisites completed: 0 with none, never while one is unmet. */
interface SliceEvent extends EventRow {
  clearedAt: number;
}

/** A prerequisite completed with no event to say when (migrated history) counts as clear all along. */
function clearedAtOf(row: EventRow): number {
  if (row.dependsOn === null) return 0;
  if (row.completedAt !== null) return row.completedAt;
  return row.dependsOnState === 'completed' || row.dependsOnState === 'released' ? 0 : Infinity;
}

/** The dependency rows of each event folded into one. */
function eventsOf(rows: readonly EventRow[]): SliceEvent[] {
  const events: SliceEvent[] = [];
  for (const row of rows) {
    const last = events.at(-1);
    if (last?.id === row.id) last.clearedAt = Math.max(last.clearedAt, clearedAtOf(row));
    else events.push({ ...row, clearedAt: clearedAtOf(row) });
  }
  return events;
}

/** A slice as far back as the walk has reached: its earliest event seen, and whether it was building just before it. */
interface Reached {
  at: number;
  id: number;
  building: boolean;
}

/** The walk back through the events: how many slices build before `cursor`, and the figures gathered so far. */
interface Walk {
  readonly since: number;
  readonly end: number;
  readonly slices: Map<string, Reached>;
  readonly built: Set<string>;
  cursor: number;
  running: number;
  busyMs: number;
  weightedMs: number;
  soloMs: number;
  peak: number;
  queueWaitMs: number;
  holdWaitMs: number;
  depWaitMs: number;
}

/** A slice none of whose events the walk has reached: doing now what its row says. */
const notReached = (building: boolean): Reached => ({ at: Infinity, id: Infinity, building });

const overlaps = (walk: Walk, from: number, to: number): boolean => Math.min(to, walk.end) > Math.max(from, walk.since);

/** Counts the stretch from `from` up to the cursor, over which the number building did not change. */
function countStretch(walk: Walk, from: number): void {
  const ms = Math.min(walk.cursor, walk.end) - Math.max(from, walk.since);
  walk.cursor = from;
  if (ms <= 0 || walk.running === 0) return;
  walk.busyMs += ms;
  walk.weightedMs += walk.running * ms;
  walk.peak = Math.max(walk.peak, walk.running);
  if (walk.running === 1) walk.soloMs += ms;
}

/** A wait counts in the window it started in, and runs to the slice's next event, else to the window's end. */
function countWait(walk: Walk, event: SliceEvent, nextAt: number): void {
  if (event.wait === null || event.at >= walk.end) return;
  const ms = Math.max(0, (nextAt === Infinity ? walk.end : nextAt) - event.at);
  if (event.wait === 'hold') {
    walk.holdWaitMs += ms;
    return;
  }
  walk.queueWaitMs += ms;
  walk.depWaitMs += Math.min(ms, Math.max(0, event.clearedAt - event.at));
}

/** Undoes one event; false when it disagrees with the later history (or the slice's row) about what came next. */
function stepBack(walk: Walk, event: SliceEvent): boolean {
  const later = walk.slices.get(event.sliceId) ?? notReached(false);
  if (event.id > later.id || (event.after === 1) !== later.building) return false;
  countStretch(walk, event.at);
  countWait(walk, event, later.at);
  if (later.building && overlaps(walk, event.at, later.at)) walk.built.add(event.sliceId);
  walk.running += event.before - event.after;
  walk.slices.set(event.sliceId, { at: event.at, id: event.id, building: event.before === 1 });
  return true;
}

/**
 * Walks `rows` (newest first) back from the slices building now to the window's start. Undefined when the events do not
 * add up to what the slices say.
 */
function walkBack(rows: readonly EventRow[], building: readonly string[], since: number, end: number): Walk | undefined {
  const walk: Walk = {
    since, end, slices: new Map(building.map((id) => [id, notReached(true)])), built: new Set(), cursor: Infinity,
    running: building.length, busyMs: 0, weightedMs: 0, soloMs: 0, peak: 0, queueWaitMs: 0, holdWaitMs: 0, depWaitMs: 0,
  };
  for (const event of eventsOf(rows)) if (!stepBack(walk, event)) return undefined;
  countStretch(walk, since);
  // What each slice was doing from the window's start up to its earliest event, or all along when it has none.
  for (const [id, slice] of walk.slices) if (slice.building && overlaps(walk, since, slice.at)) walk.built.add(id);
  return walk;
}

const parallelismOf = (walk: Walk): Parallelism => ({
  avgConcurrency: walk.busyMs > 0 ? walk.weightedMs / walk.busyMs : null,
  peakConcurrency: walk.peak,
  singleSlicePct: walk.busyMs > 0 ? (100 * walk.soloMs) / walk.busyMs : null,
  depWaitMs: walk.depWaitMs,
  readyWaitMs: walk.queueWaitMs - walk.depWaitMs,
  slicesBuilt: walk.built.size,
});

type Waits = Pick<TimeSplit, 'queueWaitMs' | 'holdWaitMs' | 'parallelism'>;

/** The wait totals alone, summed by SQLite, for a window the walk cannot estimate from. */
function readWaitTotals(conn: SqlConnection, since: number, until: number, end: number): Waits {
  const waits = conn.prepare(SELECT_WAITS).all(end, since, until) as unknown as { wait: string; ms: number }[];
  const waitMs = (wait: string): number => waits.find((row) => row.wait === wait)?.ms ?? 0;
  return { queueWaitMs: waitMs('queue'), holdWaitMs: waitMs('hold') };
}

function readWaits(conn: SqlConnection, window: Window, end: number, building: readonly string[]): Waits {
  const rows = conn.prepare(SELECT_EVENTS).all(window.since) as unknown as EventRow[];
  const walk = rows.length > MAX_EVENT_ROWS ? undefined : walkBack(rows, building, window.since, end);
  if (walk === undefined) return readWaitTotals(conn, window.since, window.until, end);
  return { queueWaitMs: walk.queueWaitMs, holdWaitMs: walk.holdWaitMs, parallelism: parallelismOf(walk) };
}

/**
 * Where delivery time went in `[since, until)`, in three indexed queries: model time and waiting of delivery dispatches,
 * check time by phase (with the lease wait of every check), and one walk of `pipeline_events` for queue and hold waits
 * and how many slices built at once. A wait still going is counted up to `min(until, now)`. A window too large or
 * inconsistent for the walk costs a fourth query and has no `parallelism`.
 */
export function readTimeSplit(conn: SqlConnection, window: Window, now: number = Date.now()): TimeSplit {
  const llm = conn.prepare(SELECT_LLM_TIME).get(window.since, window.until) as unknown as { activeMs: number; waitMs: number; building: string };
  const checks = conn.prepare(SELECT_CHECK_TIME).all(window.since, window.until) as unknown as { phase: string; durationMs: number; leaseWaitMs: number }[];
  const checkMs = (phase: string): number => checks.find((row) => row.phase === phase)?.durationMs ?? 0;
  return {
    llmActiveMs: llm.activeMs, llmWaitMs: llm.waitMs,
    initialCheckMs: checkMs('initial'), mergeRetestMs: checkMs('merge_retest'), baselineCheckMs: checkMs('baseline'),
    checkLeaseWaitMs: checks.reduce((sum, row) => sum + row.leaseWaitMs, 0),
    ...readWaits(conn, window, Math.min(window.until, now), JSON.parse(llm.building) as string[]),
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
