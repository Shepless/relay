import type { AbTestArm, AbTestCard, CostSource } from '@relay-v3/contract';

/** The Control column of an A/B test scorecard. */
export interface ControlSummary {
  /** No trial has completed yet: these are the recorded totals over every trial, not a like-for-like comparison. */
  readonly baselineOnly: boolean;
  /** How many Control arms the figures cover. */
  readonly controls: number;
  readonly passed: number;
  readonly avgMs: number | null;
  readonly avgRepairs: number | null;
  readonly avgFindings: number | null;
  readonly totalCostUsd: number;
  readonly costSource: CostSource | null;
}

const average = (values: readonly (number | undefined)[]): number | null => {
  const known = values.filter((each) => each !== undefined);
  return known.length === 0 ? null : known.reduce((sum, each) => sum + each, 0) / known.length;
};

/** The one source the costs share, `mixed` when they differ, null when none says (as the engine totals its own). */
const sourceOf = (arms: readonly AbTestArm[]): CostSource | null => {
  const [first = null, ...rest] = new Set(arms.flatMap(({ costSource }) => (costSource === null ? [] : [costSource])));
  return rest.length === 0 ? first : 'mixed';
};

/** Before any trial completes, the recorded Control baseline; after, the engine's totals over the matched completed trials. */
export function controlSummary({ trials, summary }: AbTestCard): ControlSummary {
  const baselineOnly = summary.completedTrials === 0;
  const arms = trials.flatMap(({ status, control }) => (control !== null && (baselineOnly || status === 'completed') ? [control] : []));
  if (!baselineOnly) {
    return {
      baselineOnly, controls: arms.length, passed: summary.controlPassed, avgMs: summary.controlAvgMs, avgRepairs: summary.controlAvgRepairs,
      avgFindings: summary.controlAvgFindings, totalCostUsd: summary.controlTotalCostUsd, costSource: summary.controlCostSource,
    };
  }
  const avgMs = average(arms.map((arm) => arm.durationMs));
  return {
    baselineOnly,
    controls: arms.length,
    passed: arms.filter((arm) => arm.passed).length,
    avgMs: avgMs === null ? null : Math.round(avgMs),
    avgRepairs: average(arms.map((arm) => arm.repairCount)),
    avgFindings: average(arms.map((arm) => arm.findingsCount)),
    totalCostUsd: arms.reduce((sum, arm) => sum + arm.costUsd, 0),
    costSource: sourceOf(arms),
  };
}
