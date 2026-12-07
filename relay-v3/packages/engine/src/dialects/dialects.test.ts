import { expect, test } from 'vitest';
import { dialectFor } from '../index';

test('only Claude adds a value beyond the standard ACP categories: fast mode, and only when a speed is chosen', () => {
  const choice = { model: 'm', effort: 'high', speed: 'fast' } as const;
  expect(dialectFor('claude').extraConfig?.(choice, [])).toEqual([{ configId: 'fast_mode', value: 'on' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm', speed: 'standard' }, [])).toEqual([{ configId: 'fast_mode', value: 'off' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm' }, [])).toEqual([]);
  expect(['codex', 'agy', 'opencode'].map((provider) => dialectFor(provider).extraConfig)).toEqual([undefined, undefined, undefined]);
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

test('a custom ACP tool gets the generic dialect, reading camelCase ACP usage and the snake_case shapes some tools send', () => {
  const custom = dialectFor('opencode');
  expect([custom.providerKey, custom.telemetryQuality, custom.preservesCache]).toEqual(['opencode', 'partial', false]);
  expect(custom.normalizeUsage({ inputTokens: 10, outputTokens: 4, cachedReadTokens: 7, cachedWriteTokens: 2 }))
    .toEqual({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 7, cacheWriteTokens: 2, quality: 'partial' });
  expect(custom.normalizeUsage({ input_tokens: 10, output_tokens: 4, cached_input_tokens: 3 }))
    .toEqual({ inputTokens: 10, outputTokens: 4, cacheReadTokens: 3, cacheWriteTokens: null, quality: 'partial' });
});
