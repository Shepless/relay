import { array, boolean, nullable, number, object, oneOf, optional, string } from '../schema';
import { count, effort, name, procedure, runId, runner, sliceKind, speed, timestamp, workflowKind } from './common';

const rate = nullable(number({ min: 0, max: 1 }));
const usd = number({ min: 0 });

/** What one model, at one effort and speed, did on one step of one workflow: how often it passed first time, and its cost. */
const stepModelRanking = object({
  workflowSlug: name,
  workflowKind,
  stepName: name,
  runner,
  model: name,
  effort: nullable(effort),
  speed: nullable(speed),
  dispatches: count,
  firstPassCount: count,
  firstPassRate: rate,
  repairCount: count,
  repairRate: rate,
  totalCostUsd: usd,
  avgCostUsd: usd,
  totalActiveMs: count,
  avgActiveMs: count,
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  /** Over runners that report cache tokens only; null when none did. */
  cacheHitRate: rate,
});

/** The window and filters the rankings and the report narrow by; every one optional. */
const rankingFilter = {
  workflowSlug: optional(name),
  workflowKind: optional(workflowKind),
  stepName: optional(name),
  sliceKind: optional(sliceKind),
  since: optional(timestamp),
  until: optional(timestamp),
};

/**
 * How one check command ran over a window: its runs and how they ended, how long they took, and, over the runs the
 * engine measured, the lease wait, CPU budget and use, peak memory and processes, and the host's load. A measure is null
 * when no run in the window recorded it. `cpuParallelism` is CPU time over wall time: above `avgCpuBudget`, the check
 * runs more in parallel than its lease allows.
 */
const checkStat = object({
  command: string(1),
  runs: count,
  passed: count,
  failed: count,
  timedOut: count,
  didNotRun: count,
  totalDurationMs: count,
  avgDurationMs: count,
  maxDurationMs: count,
  measuredRuns: count,
  avgLeaseWaitMs: nullable(count),
  maxLeaseWaitMs: nullable(count),
  avgCpuBudget: nullable(number({ min: 0 })),
  cpuMs: nullable(count),
  cpuParallelism: nullable(number({ min: 0 })),
  peakRssMb: nullable(count),
  peakProcs: nullable(count),
  avgHostLoadBefore: nullable(number({ min: 0 })),
  maxHostLoadPeak: nullable(number({ min: 0 })),
});

/** The Efficiency Advisor's rules: the model-route rules and the bad-actor rules over checks and runner aborts. */
const EFFICIENCY_SUGGESTION_KINDS = [
  'cache_bleed', 'over_provisioned', 'false_economy', 'bottleneck',
  'check_oversubscribed', 'check_contention', 'check_flaky_timeouts', 'check_high_memory', 'check_slow', 'runner_abort_rate',
] as const;

/**
 * One suggestion: what it is about (a workflow step, a route `runner/model@effort:speed`, a check command), what to use
 * instead when there is something, and why, in a sentence. Fields that do not apply are null.
 */
const suggestion = object({
  kind: oneOf(EFFICIENCY_SUGGESTION_KINDS),
  workflowSlug: nullable(name),
  stepName: nullable(name),
  route: nullable(name),
  instead: nullable(name),
  command: optional(nullable(string(1))),
  detail: string(),
});

/** Efficiency: what a run spent, and how each model ranks on each workflow step. */
export const EFFICIENCY_PROCEDURES = {
  'efficiency.runMeasures': procedure(
    object({ runId }),
    object({ activeMs: count, waitMs: count, heldMs: count, tokens: count, costUsd: usd }),
  ),
  'efficiency.stepRankings': procedure(object(rankingFilter), object({ rows: array(stepModelRanking) })),
  /**
   * The one efficiency report the Lead tool and the Efficiency screen both read, over `[since, until)` (by default the
   * last 30 days): the step rankings, each check command's stats, and the advisor's suggestions unless
   * `includeSuggestions` is false.
   */
  'efficiency.report': procedure(
    object({ ...rankingFilter, includeSuggestions: optional(boolean()) }),
    object({
      since: timestamp,
      until: timestamp,
      rows: array(stepModelRanking),
      checkStats: array(checkStat),
      suggestions: optional(array(suggestion)),
    }),
  ),
} as const;
