/**
 * The curated per-model price list. Rates are USD per 1 million tokens, from each provider's published price page
 * (cross-checked with LiteLLM). Claude cache writes are the one-hour rate (twice input), the rate Relay's own
 * sessions match. A model not listed here, by exact name or alias, is unpriced. `npm run prices:refresh` rewrites the
 * date and price table; add a model in `scripts/refresh-prices.mjs`, not here.
 */
export const PRICES_CHECKED_AT = '2026-12-27';

interface TokenRates {
  readonly input: number;
  /** Covers thinking tokens too: runners count them inside output. */
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

const r = (input: number, output: number, cacheRead: number, cacheWrite: number): TokenRates => ({ input, output, cacheRead, cacheWrite });

export const MODEL_PRICES: Readonly<Record<string, TokenRates>> = {
  'claude-fable-5-2': r(8, 40, 0.2, 16),
  'claude-fable-5-1': r(10, 50, 0.25, 20),
  'claude-fable-5': r(10, 50, 1, 20),
  'claude-opus-5-6': r(4, 20, 0.2, 8),
  'claude-opus-5-5': r(4, 20, 0.2, 8),
  'claude-opus-5': r(5, 25, 0.5, 10),
  'claude-sonnet-5-6': r(2, 10, 0.1, 4),
  'claude-sonnet-5-5': r(2, 10, 0.1, 4),
  'claude-sonnet-4': r(3, 15, 0.3, 6),
  'claude-haiku-5-5': r(0.1, 0.5, 0.01, 0.2),
  'claude-haiku-4': r(1, 5, 0.1, 2),
  'gemini-4-carbon': r(4, 20, 0.2, 4),
  'gemini-4-argon': r(4, 20, 0.2, 4),
  'gemini-4-neon': r(3, 15, 0.15, 3),
  'gemini-4-hydrogen': r(1.5, 7.5, 0.075, 1.5),
  'gemini-helium': r(1.5, 7.5, 0.075, 1.5),
  'gemini-3-flash': r(1.5, 7.5, 0.075, 1.5),
  'gemini-flash-lite': r(0.3, 2.5, 0.03, 0.3),
  'gemini-pro': r(2, 12, 0.2, 2),
  'gpt-6.3-astra': r(8, 40, 0.4, 10),
  'gpt-6.2-astra': r(8, 40, 0.4, 8),
  'gpt-6.2-sol': r(2, 10, 0.1, 2.5),
  'gpt-6.1-terra': r(1, 5, 0.05, 1.25),
  'gpt-6-luna': r(0.1, 0.5, 0.01, 0.125),
  'gpt-5-nano': r(0.05, 0.4, 0.025, 0.05),
  'gpt-5-mini': r(0.25, 2, 0.125, 0.25),
  'gpt-5-pro': r(15, 90, 1.5, 15),
  'gpt-5.2-codex': r(1.75, 14, 0.175, 1.75),
  'gpt-5-codex': r(1.25, 10, 0.125, 1.25),
  'o4-mini': r(1.1, 4.4, 0.28, 1.1),
  'o3-pro': r(20, 80, 10, 20),
  'o3': r(2, 8, 0.5, 2),
};

/** Short names runners report for the current model of a family, plus older ids runners still report that share a listed rate. */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  codex: 'gpt-5-codex',
  // claude-agent-acp reports this id (see engine/src/acp/fixture.ts); its list rates equal Opus 5's.
  'claude-opus-4-8': 'claude-opus-5',
};
