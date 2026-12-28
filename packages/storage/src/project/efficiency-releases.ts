import type { CostSource, HoldCode, LifecycleState, SliceHold } from '@relay-v3/contract';
import type { SQLInputValue } from 'node:sqlite';
import type { SqlConnection } from '../migrations/runner';

/** How many releases one rollup returns at most, and how many slices of one release. */
const MAX_RELEASES = 50;
const MAX_RELEASE_SLICES = 100;

/** Newest first, spelled exactly as `releases_timeline` is declared so the planner walks that index and never sorts. */
const NEWEST_FIRST = 'coalesce(released_at, created_at) DESC, id DESC';

/**
 * A model dispatch that ran to an end and was not cut short: the only dispatches a first-pass or rework rate counts.
 * Command and merge steps have no runner, and an interrupted one says nothing about the model.
 */
const MEASURED = "d.runner_kind IS NOT NULL AND d.ended_at IS NOT NULL AND coalesce(d.outcome, '') <> 'interrupted'";

/**
 * A lane of the step's first parallel round in its run (tagged `firstTry` in `config_json`): its attempt number is only its
 * slot among side-by-side lanes. The engine tags every round's lanes, so a lane after an earlier dispatch of the same step
 * in another round (a re-review after a repair) is a retry, not a first try.
 */
export const firstRoundLane = (alias: string) => `(coalesce(json_extract(${alias}.config_json, '$.firstTry'), 0) = 1
  AND NOT EXISTS (SELECT 1 FROM step_dispatches AS ${alias}_prior INDEXED BY step_dispatches_run_created
    WHERE ${alias}_prior.run_id = ${alias}.run_id AND ${alias}_prior.step_name = ${alias}.step_name
      AND (${alias}_prior.created_at, ${alias}_prior.rowid) < (${alias}.created_at, ${alias}.rowid)
      AND json_extract(${alias}_prior.config_json, '$.round') IS NOT json_extract(${alias}.config_json, '$.round')))`;

/** A first try: attempt 1, or a lane of the step's first parallel round. Untagged rows from before lanes existed fall back to `attempt = 1`. */
export const firstTry = (alias: string) => `(${alias}.attempt = 1 OR ${firstRoundLane(alias)})`;

const REWORK = `(d.step_type = 'repair' OR NOT ${firstTry('d')} OR d.required_repair = 1)`;

/** What a `mixed` dispatch's runner reported itself; the rest of its cost is Relay's estimate. Evaluated for mixed rows only. */
const MIXED_REPORTED = "(SELECT total(t.cost_usd) FROM turns AS t WHERE t.dispatch_id = d.id AND t.cost_source = 'reported')";

/** Dollars of dispatch `d` that its runner reported, and dollars Relay estimated: a mixed dispatch is split by its turns. */
export const REPORTED_USD = `(CASE d.cost_source WHEN 'reported' THEN d.cost_usd WHEN 'mixed' THEN ${MIXED_REPORTED} ELSE 0 END)`;
export const ESTIMATED_USD = `(CASE d.cost_source WHEN 'estimated' THEN d.cost_usd WHEN 'mixed' THEN d.cost_usd - ${MIXED_REPORTED} ELSE 0 END)`;

/** A slice row's wait columns (selected as `waitCode`, `waitReason`, `waitSince`) as the unified hold, null when it waits on nothing. */
export function holdOf(row: { readonly waitCode: string | null; readonly waitReason: string | null; readonly waitSince: number | null }): SliceHold | null {
  return row.waitCode === null ? null : { code: row.waitCode as HoldCode, reason: row.waitReason ?? '', since: row.waitSince ?? 0 };
}

/** The columns `holdOf` reads, for a slice row aliased `alias`. */
export const holdColumns = (alias: string): string =>
  `${alias}.hold_code AS waitCode, ${alias}.hold_message AS waitReason, ${alias}.hold_since AS waitSince`;

/** `limit` made a whole number between 1 and `max`. */
export function clampLimit(limit: number, max: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 1, 1), max);
}

/** Where a set of costed dispatches got its dollars from; `unknown` when none was costed (a migrated v2 slice). */
export function costSourceOf(reportedDispatches: number, estimatedDispatches: number, mixedDispatches: number): CostSource {
  if (mixedDispatches > 0 || (reportedDispatches > 0 && estimatedDispatches > 0)) return 'mixed';
  return reportedDispatches > 0 ? 'reported' : estimatedDispatches > 0 ? 'estimated' : 'unknown';
}

/**
 * Milliseconds from a slice's first start of work (first `active`, else its first queueing for a slice recorded
 * without one) to its first completion (else its first release), read from its audit events through
 * `pipeline_events_slice`. Time spent queued behind dependencies is not delivery time; the waterfall reports it as
 * `queueWaitMs`. NULL when either end was never recorded, as for a migrated v2 slice: never 0.
 */
export const deliveryMs = (slice: string): string => `(SELECT
    coalesce(min(CASE WHEN e.to_state = 'completed' THEN e.at END), min(CASE WHEN e.to_state = 'released' THEN e.at END))
      - coalesce(min(CASE WHEN e.to_state = 'active' THEN e.at END), min(CASE WHEN e.to_state = 'queued' THEN e.at END))
  FROM pipeline_events AS e WHERE e.slice_id = ${slice})`;

/** One slice's dispatches, summed over `runs AS r` and `step_dispatches AS d` left-joined to it. */
const SLICE_DISPATCHES = `count(d.id) AS dispatches,
    total(d.active_ms) AS activeMs,
    total(${REPORTED_USD}) AS reportedUsd,
    total(${ESTIMATED_USD}) AS estimatedUsd,
    count(CASE WHEN d.cost_source = 'reported' THEN 1 END) AS reportedDispatches,
    count(CASE WHEN d.cost_source = 'estimated' THEN 1 END) AS estimatedDispatches,
    count(CASE WHEN d.cost_source = 'mixed' THEN 1 END) AS mixedDispatches,
    count(CASE WHEN ${MEASURED} THEN 1 END) AS measuredDispatches,
    count(CASE WHEN ${MEASURED} AND ${firstTry('d')} THEN 1 END) AS firstAttempts,
    count(CASE WHEN ${MEASURED} AND ${firstTry('d')} AND d.outcome = 'succeeded' AND d.required_repair = 0 THEN 1 END) AS firstPasses,
    count(CASE WHEN ${MEASURED} AND ${REWORK} THEN 1 END) AS reworkDispatches,
    count(CASE WHEN d.step_type = 'repair' THEN 1 END) AS repairDispatches`;

interface ReleaseHeaderRow {
  readonly releaseId: string;
  readonly version: string | null;
  readonly title: string;
  readonly milestoneCode: string | null;
  readonly milestoneTitle: string;
  readonly state: string;
  readonly createdAt: number;
  readonly releasedAt: number | null;
}

interface ReleaseTotalsRow {
  readonly releaseId: string;
  readonly sliceCount: number;
  readonly costedSliceCount: number;
  readonly measuredSliceCount: number;
  readonly reportedUsd: number;
  readonly estimatedUsd: number;
  readonly reportedDispatches: number;
  readonly estimatedDispatches: number;
  readonly mixedDispatches: number;
  readonly avgDeliveryMs: number | null;
  readonly medianDeliveryMs: number | null;
  readonly firstAttempts: number;
  readonly firstPasses: number;
  readonly measuredDispatches: number;
  readonly reworkDispatches: number;
  readonly repairDispatches: number;
}

/**
 * One row per release in the newest-first window: its title and the milestone it closes, a primary-key lookup per
 * release. Written without a join so the planner walks `releases_timeline` and stops at the limit.
 */
const SELECT_RELEASES = `SELECT r.id AS releaseId, r.version, r.title,
    (SELECT m.code FROM milestones AS m WHERE m.id = r.milestone_id) AS milestoneCode,
    coalesce((SELECT m.title FROM milestones AS m WHERE m.id = r.milestone_id), r.title) AS milestoneTitle,
    r.state, r.created_at AS createdAt, r.released_at AS releasedAt
  FROM releases AS r INDEXED BY releases_timeline
  ORDER BY coalesce(r.released_at, r.created_at) DESC, r.id DESC LIMIT ?`;

/**
 * What each release in the same window delivered, summed over its slices. `per_slice` reads a slice's dispatches
 * through `runs_slice` and `step_dispatches_run_created` and its delivery time through `pipeline_events_slice` (the
 * window is joined first, with CROSS JOIN, so `slices_release` is searched once per release and slices are never scanned);
 * `ranked` numbers the measured slices of each release by delivery time, so the median is the middle one (or the mean
 * of the middle two) taken in SQL, with NULLs ordered last so they never shift the middle.
 */
const SELECT_RELEASE_TOTALS = `WITH per_slice AS (
    SELECT s.release_id AS release_id, s.id AS slice_id, ${SLICE_DISPATCHES}, ${deliveryMs('s.id')} AS delivery_ms
    FROM (SELECT id FROM releases ORDER BY ${NEWEST_FIRST} LIMIT ?) AS w
    CROSS JOIN slices AS s ON s.release_id = w.id
    LEFT JOIN runs AS r ON r.slice_id = s.id
    LEFT JOIN step_dispatches AS d ON d.run_id = r.id
    GROUP BY s.id
  ), ranked AS (
    SELECT per_slice.*,
      row_number() OVER (PARTITION BY release_id ORDER BY delivery_ms IS NULL, delivery_ms) AS rn,
      count(delivery_ms) OVER (PARTITION BY release_id) AS n
    FROM per_slice
  )
  SELECT release_id AS releaseId,
    count(*) AS sliceCount,
    count(CASE WHEN reportedDispatches + estimatedDispatches + mixedDispatches > 0 THEN 1 END) AS costedSliceCount,
    count(delivery_ms) AS measuredSliceCount,
    total(reportedUsd) AS reportedUsd, total(estimatedUsd) AS estimatedUsd,
    sum(reportedDispatches) AS reportedDispatches, sum(estimatedDispatches) AS estimatedDispatches, sum(mixedDispatches) AS mixedDispatches,
    CAST(round(avg(delivery_ms)) AS INTEGER) AS avgDeliveryMs,
    CAST(round(avg(CASE WHEN delivery_ms IS NOT NULL AND rn IN ((n + 1) / 2, (n + 2) / 2) THEN delivery_ms END)) AS INTEGER) AS medianDeliveryMs,
    sum(firstAttempts) AS firstAttempts, sum(firstPasses) AS firstPasses,
    sum(measuredDispatches) AS measuredDispatches, sum(reworkDispatches) AS reworkDispatches,
    sum(repairDispatches) AS repairDispatches
  FROM ranked GROUP BY release_id`;

/** How one release did across all its slices. Every figure no slice could measure is `null`, never 0. */
interface ReleaseRollup extends ReleaseHeaderRow {
  readonly sliceCount: number;
  /** Slices with at least one costed dispatch; a migrated v2 slice has none. */
  readonly costedSliceCount: number;
  /** Slices whose delivery time is known (a start and a completed or released event exist). */
  readonly measuredSliceCount: number;
  readonly totalCostUsd: number | null;
  readonly costPerSliceUsd: number | null;
  readonly reportedCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly costSource: CostSource;
  readonly avgDeliveryMs: number | null;
  readonly medianDeliveryMs: number | null;
  /** First attempts of model steps that passed with no repair, over all such first attempts. */
  readonly firstPassRate: number | null;
  /** Model dispatches that were a repair, a retry or required one, over all model dispatches. */
  readonly reworkRate: number | null;
  /** Repair steps run, one per repair cycle (the reviews around it are rework, not repairs). */
  readonly repairDispatches: number;
}

const ratio = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);

/** What a release with no slices sums to. */
const NO_TOTALS: Omit<ReleaseTotalsRow, 'releaseId'> = {
  sliceCount: 0, costedSliceCount: 0, measuredSliceCount: 0, reportedUsd: 0, estimatedUsd: 0, reportedDispatches: 0,
  estimatedDispatches: 0, mixedDispatches: 0, avgDeliveryMs: null, medianDeliveryMs: null, firstAttempts: 0, firstPasses: 0,
  measuredDispatches: 0, reworkDispatches: 0, repairDispatches: 0,
};

function rollupOf(header: ReleaseHeaderRow, t: Omit<ReleaseTotalsRow, 'releaseId'>): ReleaseRollup {
  const totalCostUsd = t.costedSliceCount > 0 ? t.reportedUsd + t.estimatedUsd : null;
  return {
    ...header,
    sliceCount: t.sliceCount,
    costedSliceCount: t.costedSliceCount,
    measuredSliceCount: t.measuredSliceCount,
    totalCostUsd,
    costPerSliceUsd: totalCostUsd === null ? null : totalCostUsd / t.costedSliceCount,
    reportedCostUsd: t.reportedUsd,
    estimatedCostUsd: t.estimatedUsd,
    costSource: costSourceOf(t.reportedDispatches, t.estimatedDispatches, t.mixedDispatches),
    avgDeliveryMs: t.avgDeliveryMs,
    medianDeliveryMs: t.medianDeliveryMs,
    firstPassRate: ratio(t.firstPasses, t.firstAttempts),
    reworkRate: ratio(t.reworkDispatches, t.measuredDispatches),
    repairDispatches: t.repairDispatches,
  };
}

/**
 * The newest `limit` releases (at most 50), each rolled up over its slices in two indexed queries: the releases and
 * their milestones, then every slice's dispatches and delivery time grouped by release.
 */
export function readReleaseRollups(conn: SqlConnection, limit = 20): ReleaseRollup[] {
  const window = clampLimit(limit, MAX_RELEASES);
  const headers = conn.prepare(SELECT_RELEASES).all(window) as unknown as ReleaseHeaderRow[];
  if (headers.length === 0) return [];
  const totals = new Map((conn.prepare(SELECT_RELEASE_TOTALS).all(window) as unknown as ReleaseTotalsRow[]).map((row) => [row.releaseId, row]));
  return headers.map((header) => rollupOf(header, totals.get(header.releaseId) ?? NO_TOTALS));
}

interface ReleaseSliceRow {
  readonly sliceId: string;
  readonly title: string;
  readonly sliceKind: string;
  readonly state: LifecycleState;
  readonly waitCode: string | null;
  readonly waitReason: string | null;
  readonly waitSince: number | null;
  readonly workflowSlug: string | null;
  readonly deliveryMs: number | null;
  readonly activeMs: number;
  readonly dispatches: number;
  readonly reportedUsd: number;
  readonly estimatedUsd: number;
  readonly reportedDispatches: number;
  readonly estimatedDispatches: number;
  readonly mixedDispatches: number;
  readonly measuredDispatches: number;
  readonly firstAttempts: number;
  readonly firstPasses: number;
  readonly reworkDispatches: number;
  readonly repairDispatches: number;
  readonly finalVerdict: string | null;
}

const SELECT_RELEASE = `SELECT r.version, r.title, (SELECT count(*) FROM slices AS s WHERE s.release_id = r.id) AS totalSlices
  FROM releases AS r WHERE r.id = ?`;

/** The release's slices in plan order, each with its dispatches, delivery time and the verdict of its latest review. */
const SELECT_RELEASE_SLICES = `SELECT s.id AS sliceId, s.title, s.slice_kind AS sliceKind, s.state, ${holdColumns('s')},
    s.workflow_slug AS workflowSlug, ${deliveryMs('s.id')} AS deliveryMs, ${SLICE_DISPATCHES},
    (SELECT v.verdict FROM runs AS vr JOIN step_dispatches AS v ON v.run_id = vr.id
      WHERE vr.slice_id = s.id AND v.verdict IS NOT NULL ORDER BY v.created_at DESC, v.id DESC LIMIT 1) AS finalVerdict
  FROM (SELECT id, title, position, slice_kind, state, hold_code, hold_message, hold_since, workflow_slug FROM slices
    WHERE release_id = ? ORDER BY position, id LIMIT ?) AS s
  LEFT JOIN runs AS r ON r.slice_id = s.id
  LEFT JOIN step_dispatches AS d ON d.run_id = r.id
  GROUP BY s.id
  ORDER BY s.position, s.id`;

/** One slice of a release: what it cost and how it went. `null` costs, rates and times are unmeasured, never 0. */
interface ReleaseSlice {
  readonly sliceId: string;
  readonly title: string;
  readonly sliceKind: string;
  readonly state: LifecycleState;
  /** What the slice waits on; with `state` it is all `sliceStatusOf` needs. */
  readonly hold: SliceHold | null;
  readonly workflowSlug: string | null;
  readonly deliveryMs: number | null;
  readonly activeMs: number;
  readonly costUsd: number | null;
  readonly costSource: CostSource;
  readonly dispatches: number;
  /** Repair steps run, one per repair cycle. */
  readonly repairs: number;
  /** True when every measured model dispatch passed on the first attempt with no rework; null when none was measured. */
  readonly firstPass: boolean | null;
  readonly finalVerdict: string | null;
}

interface ReleaseSlices {
  readonly releaseId: string;
  readonly version: string | null;
  readonly title: string;
  readonly totalSlices: number;
  readonly truncated: boolean;
  readonly slices: ReleaseSlice[];
}

/** One release's first `limit` slices (at most 100) in two indexed queries; null when there is no such release. */
export function readReleaseSlices(conn: SqlConnection, releaseId: string, limit = 50): ReleaseSlices | null {
  const release = conn.prepare(SELECT_RELEASE).get(releaseId) as { version: string | null; title: string; totalSlices: number } | undefined;
  if (!release) return null;
  const values: SQLInputValue[] = [releaseId, clampLimit(limit, MAX_RELEASE_SLICES)];
  const rows = conn.prepare(SELECT_RELEASE_SLICES).all(...values) as unknown as ReleaseSliceRow[];
  const slices = rows.map((row): ReleaseSlice => {
    const costSource = costSourceOf(row.reportedDispatches, row.estimatedDispatches, row.mixedDispatches);
    return {
      sliceId: row.sliceId, title: row.title, sliceKind: row.sliceKind, state: row.state, hold: holdOf(row),
      workflowSlug: row.workflowSlug, deliveryMs: row.deliveryMs, activeMs: row.activeMs,
      costUsd: costSource === 'unknown' ? null : row.reportedUsd + row.estimatedUsd,
      costSource, dispatches: row.dispatches, repairs: row.repairDispatches,
      firstPass: row.measuredDispatches > 0 ? row.reworkDispatches === 0 && row.firstPasses === row.firstAttempts : null,
      finalVerdict: row.finalVerdict,
    };
  });
  return { releaseId, version: release.version, title: release.title, totalSlices: release.totalSlices, truncated: release.totalSlices > slices.length, slices };
}
