import { number, object } from '../schema';
import { count, procedure, runId } from './common';

/** Efficiency: what a run spent, in time, tokens and money. */
export const EFFICIENCY_PROCEDURES = {
  'efficiency.runMeasures': procedure(
    object({ runId }),
    object({ activeMs: count, waitMs: count, heldMs: count, tokens: count, costUsd: number({ min: 0 }) }),
  ),
} as const;
