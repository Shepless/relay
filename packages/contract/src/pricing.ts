/**
 * The one per-model token price list Relay estimates cost from when a runner reports tokens without dollars.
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

interface TokenRates {
  readonly input: number;
  /** Applies to output and thought tokens alike. */
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface ModelPricingEntry {
  readonly id: string;
  readonly family: 'claude' | 'gemini' | 'openai';
  readonly rates: TokenRates;
  /** Prompt size (input + cache read + cache write) above which `longContextRates` apply. */
  readonly longContextThreshold?: number;
  readonly longContextRates?: TokenRates;
  readonly verifiedOn: string;
  readonly sourceUrl: string;
}

interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly thoughtTokens: number;
}

interface CostEstimate {
  readonly costUsd: number;
  readonly costSource: Extract<CostSource, 'estimated' | 'unknown'>;
  readonly pricingId: string | null;
}

const VERIFIED_ON = '2026-12-09';
const ANTHROPIC = 'https://docs.anthropic.com/en/docs/about-claude/pricing';
const GOOGLE = 'https://ai.google.dev/gemini-api/docs/pricing';
const OPENAI = 'https://openai.com/api/pricing';

type Rates = readonly [input: number, output: number, cacheRead: number, cacheWrite: number];
const rates = ([input, output, cacheRead, cacheWrite]: Rates): TokenRates => ({ input, output, cacheRead, cacheWrite });

const entry = (
  id: string, family: ModelPricingEntry['family'], base: Rates, sourceUrl: string, long?: readonly [threshold: number, Rates],
): ModelPricingEntry => ({
  id, family, rates: rates(base), verifiedOn: VERIFIED_ON, sourceUrl,
  ...(long ? { longContextThreshold: long[0], longContextRates: rates(long[1]) } : {}),
});

/** Every priced model, verified against each provider's published price list on `VERIFIED_ON`. */
export const MODEL_PRICING: readonly ModelPricingEntry[] = [
  entry('claude-fable-5-2', 'claude', [8, 40, 0.2, 10], ANTHROPIC),
  entry('claude-fable-5-1', 'claude', [10, 50, 0.25, 12.5], ANTHROPIC),
  entry('claude-opus-5-5', 'claude', [4, 20, 0.2, 5], ANTHROPIC),
  entry('claude-opus-5', 'claude', [5, 25, 0.5, 6.25], ANTHROPIC),
  entry('claude-sonnet-5-5', 'claude', [2, 10, 0.1, 2.5], ANTHROPIC),
  entry('claude-sonnet-4', 'claude', [3, 15, 0.3, 3.75], ANTHROPIC),
  entry('claude-haiku-5-5', 'claude', [0.1, 0.5, 0.01, 0.125], ANTHROPIC, [100_000, [0.5, 2.5, 0.05, 0.625]]),
  entry('claude-haiku-4', 'claude', [1, 5, 0.1, 1.25], ANTHROPIC),
  entry('gemini-4-carbon', 'gemini', [4, 20, 0.2, 4], GOOGLE),
  entry('gemini-4-neon', 'gemini', [3, 15, 0.15, 3], GOOGLE),
  entry('gemini-4-hydrogen', 'gemini', [1.5, 7.5, 0.075, 1.5], GOOGLE),
  entry('gemini-helium', 'gemini', [1.5, 7.5, 0.075, 1.5], GOOGLE),
  entry('gemini-3-flash', 'gemini', [1.5, 7.5, 0.075, 1.5], GOOGLE),
  entry('gemini-flash-lite', 'gemini', [0.3, 2.5, 0.03, 0.3], GOOGLE),
  entry('gemini-pro', 'gemini', [2, 12, 0.2, 2], GOOGLE, [200_000, [4, 18, 0.4, 4]]),
  entry('openai-gpt-6.3-astra', 'openai', [8, 40, 0.4, 8], OPENAI, [272_000, [16, 80, 0.8, 16]]),
  entry('openai-gpt-6.2-sol', 'openai', [2, 10, 0.2, 2], OPENAI, [272_000, [4, 20, 0.4, 4]]),
  entry('openai-gpt-6.1-terra', 'openai', [1, 5, 0.05, 1.25], OPENAI, [272_000, [2, 7.5, 0.1, 2.5]]),
  entry('openai-gpt-6-luna', 'openai', [0.1, 0.5, 0.01, 0.125], OPENAI, [272_000, [0.2, 1, 0.02, 0.25]]),
  entry('openai-gpt-5-nano', 'openai', [0.05, 0.4, 0.025, 0.05], OPENAI),
  entry('openai-gpt-5-mini', 'openai', [0.25, 2, 0.125, 0.25], OPENAI),
  entry('openai-gpt-5-pro', 'openai', [15, 90, 1.5, 15], OPENAI),
  entry('openai-gpt-5.2-codex', 'openai', [1.75, 14, 0.875, 1.75], OPENAI),
  entry('openai-gpt-5-codex', 'openai', [1.25, 10, 0.125, 1.25], OPENAI),
  entry('openai-o4-mini', 'openai', [1.1, 4.4, 0.28, 1.1], OPENAI),
  entry('openai-o3-pro', 'openai', [20, 80, 10, 20], OPENAI),
  entry('openai-o3', 'openai', [2, 8, 0.5, 2], OPENAI),
];

const BY_ID = new Map(MODEL_PRICING.map((e) => [e.id, e]));

/**
 * Each family is recognised first, then its tiers are tried in order, so a Gemini id never reaches the OpenAI `mini`
 * rule (`"gemini"` contains `"mini"`). A family match with no tier match is unknown, except bare `gemini*`, which
 * Google prices as Pro. Ids arrive normalised (see `normalize`).
 */
const FAMILIES: readonly (readonly [family: RegExp, tiers: readonly (readonly [RegExp, string])[]])[] = [
  [/claude|^(?:fable|opus|sonnet|haiku)$/, [
    [/^(?:fable|claude-fable-5-2(?:$|-))/, 'claude-fable-5-2'],
    [/^claude-fable-5(?:$|-1(?:$|-))/, 'claude-fable-5-1'],
    [/^(?:opus|claude-opus-5-5(?:$|-))/, 'claude-opus-5-5'],
    [/^claude-opus-(?:5$|4(?:$|-))/, 'claude-opus-5'],
    [/^(?:sonnet|claude-sonnet-5(?:$|-))/, 'claude-sonnet-5-5'],
    [/^claude-sonnet-4(?:$|-)/, 'claude-sonnet-4'],
    [/^(?:haiku|claude-haiku-5(?:$|-))/, 'claude-haiku-5-5'],
    [/^claude-haiku-4(?:$|-)/, 'claude-haiku-4'],
  ]],
  [/gemini|(?:^|-)(?:orchestrator|neon|argon|carbon|hydrogen|helium)(?:$|-)/, [
    [/carbon|argon|orchestrator/, 'gemini-4-carbon'],
    [/neon/, 'gemini-4-neon'],
    [/hydrogen/, 'gemini-4-hydrogen'],
    [/helium/, 'gemini-helium'],
    [/flash-lite/, 'gemini-flash-lite'],
    [/^gemini-3\.[678]-flash/, 'gemini-3-flash'],
    [/flash/, 'gemini-flash-lite'],
    [/^gemini/, 'gemini-pro'],
  ]],
  [/^(?:gpt|codex|o\d)|(?:^|[-_])(?:codex|mini|nano)(?:$|[-_])/, [
    [/^gpt-6\.3/, 'openai-gpt-6.3-astra'],
    [/^gpt-6\.2/, 'openai-gpt-6.2-sol'],
    [/^gpt-6\.1/, 'openai-gpt-6.1-terra'],
    [/^gpt-(?:6|5\.6)-luna/, 'openai-gpt-6-luna'],
    [/^o4-mini/, 'openai-o4-mini'],
    [/^o3-pro/, 'openai-o3-pro'],
    [/^o[13](?:$|-)/, 'openai-o3'],
    [/^gpt-5-pro/, 'openai-gpt-5-pro'],
    [/(?:^|[-_])nano(?:$|[-_])/, 'openai-gpt-5-nano'],
    [/(?:^|[-_])mini(?:$|[-_])/, 'openai-gpt-5-mini'],
    [/^gpt-5\.[23](?:$|-)/, 'openai-gpt-5.2-codex'],
    [/^(?:gpt-[45]|codex)|(?:^|-)codex(?:$|-)/, 'openai-gpt-5-codex'],
  ]],
];

/** Lowercase, without a `provider/` prefix or `[1m]`, `@effort` and `:speed` suffixes. */
const normalize = (modelId: string): string =>
  modelId.trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/[@:].*$/, '').replace(/^.*\//, '');

/** The price list entry for a model id, or null when the id is missing, `default`, or not a model Relay prices. */
export function resolveModelRates(modelId: string | null | undefined): ModelPricingEntry | null {
  if (!modelId) return null;
  const id = normalize(modelId);
  if (!id || id === 'default') return null;
  const tiers = FAMILIES.find(([family]) => family.test(id))?.[1];
  const pricingId = tiers?.find(([pattern]) => pattern.test(id))?.[1];
  return pricingId ? (BY_ID.get(pricingId) ?? null) : null;
}

/** USD cost of one request's tokens at the model's list price, or `'unknown'` (and $0) for a model Relay does not price. */
export function estimateCost(modelId: string | null | undefined, tokens: TokenCounts): CostEstimate {
  const pricing = resolveModelRates(modelId);
  if (!pricing) return { costUsd: 0, costSource: 'unknown', pricingId: null };
  const prompt = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  const long = pricing.longContextThreshold !== undefined && prompt > pricing.longContextThreshold;
  const r = (long ? pricing.longContextRates : undefined) ?? pricing.rates;
  const costUsd = (
    tokens.inputTokens * r.input
    + (tokens.outputTokens + tokens.thoughtTokens) * r.output
    + tokens.cacheReadTokens * r.cacheRead
    + tokens.cacheWriteTokens * r.cacheWrite
  ) / 1_000_000;
  return { costUsd, costSource: 'estimated', pricingId: pricing.id };
}
