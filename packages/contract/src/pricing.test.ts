import { expect, test } from 'vitest';
import { COST_SOURCES, estimateCost, type CostSource } from './index';
import { MODEL_ALIASES, MODEL_PRICES, PRICES_CHECKED_AT } from './model-prices';

const tokens = (input: number, output = 0, cacheRead = 0, cacheWrite = 0, thought = 0) =>
  ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, thoughtTokens: thought });
const M = 1_000_000;
const cost = (modelId: string | null, t: ReturnType<typeof tokens>) => estimateCost(modelId, t).costUsd;

test('the price list is internally consistent: dated once, aliases point at priced models', () => {
  expect(PRICES_CHECKED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  for (const target of Object.values(MODEL_ALIASES)) expect(MODEL_PRICES).toHaveProperty([target]);
});

test('flat formula: 20 x (100,000 input + 1,000 output) on Astra is $16.80, with no long-request surcharge', () => {
  expect(cost('gpt-6.2-astra', tokens(20 * 100_000, 20 * 1_000))).toBeCloseTo(16.8, 9);
  expect(cost('gpt-6.3-astra', tokens(20 * 100_000, 20 * 1_000))).toBeCloseTo(16.8, 9);
  expect(cost('gpt-6.3-astra', tokens(M, M, M, M))).toBeCloseTo(8 + 40 + 0.4 + 10, 9);
  expect(cost('gemini-pro', tokens(300_000, M))).toBeCloseTo(0.6 + 12, 9);
  expect(cost('gemini-4-argon', tokens(M, M, M))).toBeCloseTo(4 + 20 + 0.2, 9);
});

test('Astra is never priced as Sol', () => {
  expect(estimateCost('gpt-6.2-astra', tokens(M)).pricingId).toBe('gpt-6.2-astra');
  expect(cost('gpt-6.2-sol', tokens(M, M, M, M))).toBeCloseTo(2 + 10 + 0.1 + 2.5, 9);
  expect(cost('gpt-6.2-astra', tokens(M, M, M, M))).toBeCloseTo(8 + 40 + 0.4 + 8, 9);
});

test('thinking tokens change nothing', () => {
  expect(cost('gpt-6.3-astra', tokens(M, M, 0, 0, M))).toBe(cost('gpt-6.3-astra', tokens(M, M)));
});

test('Claude cache writes use the one-hour rate; full names, aliases and snapshot suffixes resolve', () => {
  const writeOnly = (id: string) => cost(id, tokens(0, 0, 0, M));
  expect(writeOnly('claude-fable-5-2')).toBe(16);
  expect(writeOnly('claude-opus-5-5')).toBe(8);
  expect(writeOnly('claude-opus-5-6')).toBe(8);
  expect(writeOnly('claude-sonnet-5-5')).toBe(4);
  expect(writeOnly('claude-sonnet-5-6')).toBe(4);
  expect(writeOnly('claude-haiku-5-5')).toBeCloseTo(0.2, 9);
  expect(cost('gpt-5.2-codex', tokens(0, 0, M))).toBeCloseTo(0.175, 9);
  expect(estimateCost('anthropic/claude-opus-5-5[1m]', tokens(1)).pricingId).toBe('claude-opus-5-5');
  expect(estimateCost('claude-sonnet-4-20250514', tokens(1)).pricingId).toBe('claude-sonnet-4');
  expect(estimateCost('opus', tokens(1)).pricingId).toBe('claude-opus-5-5');
  // Ids the claude runner reports live (engine/src/acp/fixture.ts) stay priced.
  expect(cost('claude-fable-5', tokens(M, M, M, M))).toBeCloseTo(10 + 50 + 1 + 20, 9);
  expect(estimateCost('claude-opus-4-8', tokens(1)).pricingId).toBe('claude-opus-5');
});

test('models Relay does not price stay unpriced at $0, never guessed from a neighbour', () => {
  for (const unknown of [null, '', 'default', 'mystery-model', 'gpt-9', 'gpt-6', 'claude-opus-9', 'toString']) {
    expect(estimateCost(unknown, tokens(M))).toEqual({ costUsd: 0, costSource: 'unknown', pricingId: null });
  }
  expect(COST_SOURCES).toContain<CostSource>(estimateCost('opus', tokens(1)).costSource);
});
