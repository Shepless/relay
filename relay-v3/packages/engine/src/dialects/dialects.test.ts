import { expect, test } from 'vitest';
import { dialectFor } from '../index';

test('each dialect maps model, effort and speed to its own ACP option values, leaving out what it has no option for', () => {
  const choice = { model: 'm', effort: 'high', speed: 'fast' } as const;
  expect(dialectFor('claude').extraConfig?.(choice, [])).toEqual([
    { configId: 'model', value: 'm' }, { configId: 'effort', value: 'high' }, { configId: 'fast_mode', value: 'on' },
  ]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm', speed: 'standard' }, [])).toEqual([{ configId: 'model', value: 'm' }, { configId: 'fast_mode', value: 'off' }]);
  expect(dialectFor('codex').extraConfig?.(choice, [])).toEqual([{ configId: 'model', value: 'm' }, { configId: 'reasoning_effort', value: 'high' }]);
  expect(dialectFor('agy').extraConfig?.(choice, [])).toEqual([{ configId: 'model', value: 'm' }, { configId: 'thought_level', value: 'high' }]);
  expect(dialectFor('agy').extraConfig?.({ model: 'm' }, [])).toEqual([{ configId: 'model', value: 'm' }]);
});

test('usage normalizes to one shape: full runners report every count, partial ones leave unreported cache counts null', () => {
  expect(dialectFor('claude').normalizeUsage({ input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 900, cache_creation_input_tokens: 30 }))
    .toEqual({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 900, cacheWriteTokens: 30, quality: 'full' });
  expect(dialectFor('codex').normalizeUsage({ input_tokens: 10, output_tokens: 4, cached_input_tokens: 800 }))
    .toEqual({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 800, cacheWriteTokens: null, quality: 'partial' });
  expect(dialectFor('agy').normalizeUsage({ inputTokens: 10, outputTokens: 4 }))
    .toEqual({ inputTokens: 10, outputTokens: 4, cacheReadTokens: null, cacheWriteTokens: null, quality: 'partial' });
  // a malformed count is unreported, never read as a number
  expect(dialectFor('codex').normalizeUsage({ input_tokens: 10, output_tokens: 4, cached_input_tokens: '800' })).toMatchObject({ cacheReadTokens: null });

  // which runners resume with their prompt cache, as the same-thread repair rule reads it
  expect((['claude', 'codex', 'agy'] as const).map((runner) => [runner, dialectFor(runner).telemetryQuality, dialectFor(runner).preservesCache]))
    .toEqual([['claude', 'full', true], ['codex', 'partial', true], ['agy', 'partial', false]]);
});
