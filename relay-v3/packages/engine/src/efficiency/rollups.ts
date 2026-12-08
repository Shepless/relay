// Efficiency rollups over finished step dispatches. Workflow x Step x Model + Effort rankings and one run's measures
// are storage's (`EfficiencyStore`); this adds the Workflow x Step split-time rollup over every finished step (model, command, merge) the advisor ranks bottlenecks by,
// read in one query on the same partial time index, narrowed by the same filters as the rankings.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import { EfficiencyStore, type SqlConnection } from '@relay-v3/storage';

export type StepRanking = RpcOutput<'efficiency.stepRankings'>['rows'][number];

/** Where one workflow step's time and money went, across every model that ran it. */
export interface StepTime {
  readonly workflowSlug: string;
  readonly stepName: string;
  readonly dispatches: number;
  readonly activeMs: number;
  readonly waitMs: number;
  readonly heldMs: number;
  readonly costUsd: number;
}

/** A half-open time window, epoch ms. */
export interface Window {
  readonly since: number;
  readonly until: number;
}

/** A window and the rankings' optional workflow and step filters. */
type StepFilter = Omit<RpcInput<'efficiency.stepRankings'>, 'since' | 'until'> & Window;

/** The filters `stepTimes` may pin, each one column, as the rankings pin them, so both describe the same steps. */
const FILTERS = [
  ['workflowSlug', 'workflow_slug'],
  ['workflowKind', 'workflow_kind'],
  ['stepName', 'step_name'],
  ['sliceKind', 'slice_kind'],
] as const satisfies readonly (readonly [keyof StepFilter, string])[];

/**
 * Every finished dispatch with a workflow step, model steps and runner-less `command` and `merge` steps alike, through
 * project.db 015's `step_dispatches_step_time` (it holds every finished dispatch and leads with `created_at`), so a slow
 * check or merge ranks as a bottleneck beside the model steps.
 */
const stepTimesSql = (pinned: readonly (readonly [string, string])[]): string => `SELECT workflow_slug AS workflowSlug,
    step_name AS stepName, count(*) AS dispatches,
    total(active_ms) AS activeMs, total(wait_ms) AS waitMs, total(held_ms) AS heldMs, total(cost_usd) AS costUsd
  FROM step_dispatches INDEXED BY step_dispatches_step_time
  WHERE ended_at IS NOT NULL AND workflow_slug IS NOT NULL
    AND created_at >= ? AND created_at < ?${pinned.map(([, column]) => ` AND ${column} = ?`).join('')}
  GROUP BY workflow_slug, step_name
  ORDER BY activeMs + waitMs + heldMs DESC, workflow_slug, step_name`;

/** Each workflow step's split time and cost in `filter`'s window, only the steps it pins, slowest (active + wait + held) first. */
export function stepTimes(conn: SqlConnection, filter: StepFilter): StepTime[] {
  const pinned = FILTERS.filter(([key]) => filter[key] !== undefined);
  return conn.prepare(stepTimesSql(pinned)).all(filter.since, filter.until, ...pinned.map(([key]) => filter[key] ?? null)) as unknown as StepTime[];
}

/** What the advisor reads: the model rankings and the step times over one window, two queries in all. */
export function readEfficiency(conn: SqlConnection, window: Window): { rankings: StepRanking[]; steps: StepTime[] } {
  return { rankings: new EfficiencyStore(conn).stepRankings(window), steps: stepTimes(conn, window) };
}
