import { array, nullable, number, object, optional } from '../schema';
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

/** Efficiency: what a run spent, and how each model ranks on each workflow step. */
export const EFFICIENCY_PROCEDURES = {
  'efficiency.runMeasures': procedure(
    object({ runId }),
    object({ activeMs: count, waitMs: count, heldMs: count, tokens: count, costUsd: usd }),
  ),
  'efficiency.stepRankings': procedure(
    object({
      workflowSlug: optional(name),
      workflowKind: optional(workflowKind),
      stepName: optional(name),
      sliceKind: optional(sliceKind),
      since: optional(timestamp),
      until: optional(timestamp),
    }),
    object({ rows: array(stepModelRanking) }),
  ),
} as const;
