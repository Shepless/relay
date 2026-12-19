import { expect, test } from 'vitest';
import { COST_SOURCES, estimateCost, MODEL_PRICING, resolveModelRates, type CostSource } from './index';

const tokens = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, thought = 0) =>
  ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, thoughtTokens: thought });
const M = 1_000_000;

test('every model id routes to its family first, then its tier; ids Relay does not price resolve to nothing', () => {
  const cases: readonly [string | null, string | null][] = [
    ['fable', 'claude-fable-5-2'], ['claude-fable-5-2', 'claude-fable-5-2'], ['claude-fable-5-1', 'claude-fable-5-1'], ['claude-fable-5', 'claude-fable-5-1'],
    ['opus', 'claude-opus-5-5'], ['claude-opus-5-5[1m]', 'claude-opus-5-5'], ['claude-opus-5', 'claude-opus-5'], ['claude-opus-4-1', 'claude-opus-5'],
    ['sonnet', 'claude-sonnet-5-5'], ['claude-sonnet-5', 'claude-sonnet-5-5'], ['claude-sonnet-4-5', 'claude-sonnet-4'],
    ['haiku', 'claude-haiku-5-5'], ['claude-haiku-4-5', 'claude-haiku-4'],
    // "gemini" contains "mini": a Gemini id must never reach the OpenAI mini tier.
    ['gemini-4-neon', 'gemini-4-neon'], ['Gemini-4-Neon@high', 'gemini-4-neon'], ['gemini-4-carbon', 'gemini-4-carbon'], ['gemini-4-argon', 'gemini-4-carbon'],
    ['gemini-pro-orchestrator', 'gemini-4-carbon'], ['gemini-4-hydrogen', 'gemini-4-hydrogen'], ['gemini-3.7-flash', 'gemini-3-flash'],
    ['gemini-3.7-flash-lite', 'gemini-flash-lite'], ['gemini-2.5-flash', 'gemini-flash-lite'], ['google/gemini-3.1-pro-preview', 'gemini-pro'], ['gemini', 'gemini-pro'],
    ['gpt-5-nano', 'openai-gpt-5-nano'], ['gpt-5-mini', 'openai-gpt-5-mini'], ['gpt-4o-mini', 'openai-gpt-5-mini'], ['gpt-5-pro', 'openai-gpt-5-pro'],
    ['gpt-5.3-codex', 'openai-gpt-5.2-codex'], ['gpt-5.2', 'openai-gpt-5.2-codex'], ['gpt-5.1-codex:fast', 'openai-gpt-5-codex'], ['gpt-5', 'openai-gpt-5-codex'],
    ['codex', 'openai-gpt-5-codex'], ['o4-mini', 'openai-o4-mini'], ['o3-pro', 'openai-o3-pro'], ['o3', 'openai-o3'], ['o1', 'openai-o3'],
    ['gemini-helium', 'gemini-helium'], ['gpt-6.3-astra', 'openai-gpt-6.3-astra'], ['gpt-6.2-sol', 'openai-gpt-6.2-sol'], ['gpt-6.1-terra', 'openai-gpt-6.1-terra'],
    ['gpt-6-luna', 'openai-gpt-6-luna'], ['gpt-5.6-luna', 'openai-gpt-6-luna'],
    // An unknown future tier is never priced as gpt-5-codex.
    ['gpt-9', null], ['gpt-6', null],
    [null, null], ['', null], ['default', null], ['claude-opus-9', null], ['llama-4', null],
  ];
  for (const [modelId, pricingId] of cases) expect(resolveModelRates(modelId)?.id ?? null, String(modelId)).toBe(pricingId);
  expect(new Set(MODEL_PRICING.map((e) => e.id)).size).toBe(MODEL_PRICING.length);
});

test('a cost estimate prices output and thought alike, switches to long-context rates past the threshold, and never guesses', () => {
  const cost = (modelId: string | null, t: ReturnType<typeof tokens>): [number, CostSource] => {
    const estimate = estimateCost(modelId, t);
    return [estimate.costUsd, estimate.costSource];
  };
  expect(estimateCost('gemini-4-neon', tokens(M))).toEqual({ costUsd: 3, costSource: 'estimated', pricingId: 'gemini-4-neon' });
  expect(cost('gemini-4-carbon', tokens(M, M, M))[0]).toBeCloseTo(4 + 20 + 0.2, 9);
  expect(cost('gemini-4-hydrogen', tokens(M, M, M))[0]).toBeCloseTo(1.5 + 7.5 + 0.075, 9);
  expect(cost('claude-opus-5-5', tokens(M, M, M))[0]).toBeCloseTo(4 + 20 + 0.2, 9);
  expect(cost('opus', tokens(M, M, M))[0]).toBeCloseTo(24.2, 9);
  expect(cost('claude-fable-5-2', tokens(M, M / 2, M, M, M / 2))[0]).toBeCloseTo(8 + 40 + 0.2 + 10, 9);
  // Haiku 5.5 above a 100K prompt and Gemini Pro above a 200K prompt bill every token at the long-context rates.
  expect(cost('haiku', tokens(100_000, 100_000))[0]).toBeCloseTo((100_000 * 0.1 + 100_000 * 0.5) / M, 9);
  expect(cost('haiku', tokens(60_000, 100_000, 41_000))[0]).toBeCloseTo((60_000 * 0.5 + 100_000 * 2.5 + 41_000 * 0.05) / M, 9);
  expect(cost('gemini-3.1-pro', tokens(200_000, M))[0]).toBeCloseTo(0.4 + 12, 9);
  expect(cost('gemini-3.1-pro', tokens(200_001, M))[0]).toBeCloseTo((200_001 * 4) / M + 18, 9);
  expect(cost('gpt-6.3-astra', tokens(100_000, M, 100_000, 72_000))[0]).toBeCloseTo((100_000 * 8 + 100_000 * 0.4 + 72_000 * 8) / M + 40, 9);
  expect(cost('gpt-6.3-astra', tokens(M, M, M, M))[0]).toBeCloseTo(16 + 80 + 0.8 + 16, 9); // prompt 3M > 272k: long-context rates
  expect(cost('gpt-6.2-sol', tokens(272_000, M))[0]).toBeCloseTo(0.544 + 10, 9);
  expect(cost('gpt-6.2-sol', tokens(272_001, M))[0]).toBeCloseTo((272_001 * 4) / M + 20, 9);
  expect(cost('gpt-6.1-terra', tokens(200_000, M, 72_000))[0]).toBeCloseTo((200_000 * 1 + 72_000 * 0.05) / M + 5, 9);
  expect(cost('gpt-6.1-terra', tokens(200_001, M, 72_000))[0]).toBeCloseTo((200_001 * 2 + 72_000 * 0.1) / M + 7.5, 9);
  expect(cost('gpt-6-luna', tokens(M, M, M, M))[0]).toBeCloseTo(0.2 + 1 + 0.02 + 0.25, 9);
  expect(cost('gemini-helium', tokens(M, M, M, M))[0]).toBeCloseTo(1.5 + 7.5 + 0.075 + 1.5, 9);
  for (const unknown of [null, 'default', 'mystery-model', 'gpt-9']) {
    expect(estimateCost(unknown, tokens(M))).toEqual({ costUsd: 0, costSource: 'unknown', pricingId: null });
  }
  expect(COST_SOURCES).toContain(cost('opus', tokens(1))[1]);
});
