import { expect, test } from 'vitest';
import { CAPTURED } from '../acp/fixture';
import { dialectFor } from '../index';

test('only Claude adds a value beyond the standard ACP categories: fast mode, and only when a speed is chosen', () => {
  const choice = { model: 'm', effort: 'high', speed: 'fast' } as const;
  expect(dialectFor('claude').extraConfig?.(choice, [])).toEqual([{ configId: 'fast_mode', value: 'on' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm', speed: 'standard' }, [])).toEqual([{ configId: 'fast_mode', value: 'off' }]);
  expect(dialectFor('claude').extraConfig?.({ model: 'm' }, [])).toEqual([]);
  expect(['codex', 'agy', 'opencode'].map((provider) => dialectFor(provider).extraConfig)).toEqual([undefined, undefined, undefined]);
});

test('usage normalizes the live ACP answers to one shape: full runners report every count, partial ones leave unreported ones null', () => {
  // claude-agent-acp 0.113 and agy 1.5.25, verbatim: camelCase ACP usage, agy with its thought tokens
  expect(dialectFor('claude').normalizeUsage(CAPTURED.claude.promptResult.usage))
    .toEqual({ inputTokens: 4, outputTokens: 17, cacheReadTokens: 23696, cacheWriteTokens: 29926, thoughtTokens: null, quality: 'full' });
  expect(dialectFor('agy').normalizeUsage(CAPTURED.agy.promptResult.usage))
    .toEqual({ inputTokens: 9204, outputTokens: 27, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 17, quality: 'partial' });
  // codex-acp sends no usage over ACP; were it to, it never claims a cache-write count
  expect(dialectFor('codex').normalizeUsage(CAPTURED.agy.promptResult.usage)).toMatchObject({ inputTokens: 9204, cacheWriteTokens: null, quality: 'partial' });
  // the snake_case shape v2's own golden test reads (src/runtime/sessions/sessionTokens.test.ts) is the fallback
  expect(dialectFor('claude').normalizeUsage({ input_tokens: 7, cache_read_input_tokens: 70, output_tokens: 2 }))
    .toEqual({ inputTokens: 7, outputTokens: 2, cacheReadTokens: 70, cacheWriteTokens: 0, thoughtTokens: null, quality: 'full' });
  // a malformed count is unreported, never read as a number
  expect(dialectFor('agy').normalizeUsage({ ...CAPTURED.agy.promptResult.usage, cachedReadTokens: '800' })).toMatchObject({ cacheReadTokens: null });

  // which runners resume with their prompt cache, as the same-thread repair rule reads it
  expect((['claude', 'codex', 'agy'] as const).map((runner) => [runner, dialectFor(runner).telemetryQuality, dialectFor(runner).preservesCache]))
    .toEqual([['claude', 'full', true], ['codex', 'partial', true], ['agy', 'partial', false]]);
});

test('a custom ACP tool gets the generic dialect, reading live ACP usage', () => {
  const custom = dialectFor('opencode');
  expect([custom.providerKey, custom.telemetryQuality, custom.preservesCache]).toEqual(['opencode', 'partial', false]);
  expect(custom.normalizeUsage(CAPTURED.claude.promptResult.usage))
    .toEqual({ inputTokens: 4, outputTokens: 17, cacheReadTokens: 23696, cacheWriteTokens: 29926, thoughtTokens: null, quality: 'partial' });
});
