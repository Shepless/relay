/**
 * Estimates cost from the price list in `model-prices.ts` when a runner reports tokens without dollars.
 * Rates are USD per 1 million tokens. A model the list does not know is `'unknown'` and costs nothing: Relay never
 * guesses a price from some other model's rates.
 */

/** Where a cost figure came from; `'mixed'` is a dispatch with both reported and estimated turns. */
export const COST_SOURCES = ['reported', 'estimated', 'mixed', 'unknown'] as const;
export type CostSource = (typeof COST_SOURCES)[number];
/** What `turns.cost_source` may hold (NULL when the turn is uncosted). */
export type StoredTurnCostSource = Extract<CostSource, 'reported' | 'estimated'>;
/** What `step_dispatches.cost_source` may hold (NULL when the dispatch is uncosted). */
export type StoredDispatchCostSource = Exclude<CostSource, 'unknown'>;

import { MODEL_ALIASES, MODEL_PRICES } from './model-prices';

interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** Already counted in `outputTokens`, so it never changes the price; required because callers also store it. */
  readonly thoughtTokens: number;
}

interface CostEstimate {
  readonly costUsd: number;
  readonly costSource: Extract<CostSource, 'estimated' | 'unknown'>;
  readonly pricingId: string | null;
}

/** Lowercase, without a `provider/` prefix, `[1m]`, `@effort`, `:speed` or trailing `-YYYYMMDD` snapshot suffix. */
const normalize = (modelId: string): string =>
  modelId.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/[@:].*$/, '').replace(/^.*\//, '').replace(/-\d{8}$/, '');

/** USD cost of one request's tokens at the model's list price, or `'unknown'` (and $0) for a model Relay does not price. */
export function estimateCost(modelId: string | null | undefined, tokens: TokenCounts): CostEstimate {
  const id = modelId ? normalize(modelId) : '';
  const pricingId = MODEL_ALIASES[id] ?? id;
  const r = Object.hasOwn(MODEL_PRICES, pricingId) ? MODEL_PRICES[pricingId] : undefined;
  if (!r) return { costUsd: 0, costSource: 'unknown', pricingId: null };
  // Thinking tokens are already inside outputTokens, so they are never billed on top.
  const costUsd = (
    tokens.inputTokens * r.input
    + tokens.cacheReadTokens * r.cacheRead
    + tokens.cacheWriteTokens * r.cacheWrite
    + tokens.outputTokens * r.output
  ) / 1_000_000;
  return { costUsd, costSource: 'estimated', pricingId };
}
