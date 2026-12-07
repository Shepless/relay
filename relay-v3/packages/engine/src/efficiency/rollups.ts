// Efficiency rollups over finished step dispatches. Workflow x Step x Model + Effort rankings and one run's measures
// are storage's (`EfficiencyStore`); this adds the Workflow x Step split-time rollup the advisor ranks bottlenecks by,
// read in one query on the same partial time index.
import type { RpcOutput } from '@relay-v3/contract';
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

/** The same finished-and-ranked predicate as storage's rankings, so the planner uses `step_dispatches_efficiency_time`. */
const SELECT_STEP_TIMES = `SELECT workflow_slug AS workflowSlug, step_name AS stepName, count(*) AS dispatches,
    total(active_ms) AS activeMs, total(wait_ms) AS waitMs, total(held_ms) AS heldMs, total(cost_usd) AS costUsd
  FROM step_dispatches
  WHERE ended_at IS NOT NULL AND runner_kind IS NOT NULL
    AND workflow_slug IS NOT NULL AND workflow_kind IS NOT NULL AND model_id IS NOT NULL
    AND created_at >= ? AND created_at < ?
  GROUP BY workflow_slug, step_name
  ORDER BY activeMs + waitMs + heldMs DESC, workflow_slug, step_name`;

/** Each workflow step's split time and cost in `window`, slowest (active + wait + held) first. */
function stepTimes(conn: SqlConnection, window: Window): StepTime[] {
  return conn.prepare(SELECT_STEP_TIMES).all(window.since, window.until) as unknown as StepTime[];
}

/** What the advisor reads: the model rankings and the step times over one window, two queries in all. */
export function readEfficiency(conn: SqlConnection, window: Window): { rankings: StepRanking[]; steps: StepTime[] } {
  return { rankings: new EfficiencyStore(conn).stepRankings(window), steps: stepTimes(conn, window) };
}
