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
  // codex-acp 2.16.1's `usage`, not a live capture: what its own `toPromptUsage(toTokenCount(...))` returns for a request of
  // 30,000 input tokens (20,000 of them cache reads, 4,000 cache writes), 500 output (200 reasoning)
  const codexUsage = { totalTokens: 30500, inputTokens: 6000, cachedReadTokens: 20000, cachedWriteTokens: 4000, outputTokens: 500, thoughtTokens: 200 };
  expect(dialectFor('codex').normalizeUsage(codexUsage))
    .toEqual({ inputTokens: 6000, outputTokens: 500, cacheReadTokens: 20000, cacheWriteTokens: 4000, thoughtTokens: 200, quality: 'partial' });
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

test('Copilot gets relay-mcp and the owner\'s MCP servers as its own mcpServers JSON, loaded by launch arguments; no other dialect has a config file', () => {
  const relay = { name: 'relay', command: 'relay-mcp', args: ['--stdio'], env: { RELAY_TOOL_URL: 'http://127.0.0.1:1', RELAY_TOOL_TOKEN: 't' } };
  const headers = [{ name: 'Authorization', value: 'Bearer x' }];
  const external = [
    { transport: 'stdio', id: '1', slug: 'files', command: 'srv', args: ['-v'], env: [{ name: 'KEY', value: 'v' }] },
    { transport: 'http', id: '2', slug: 'docs', url: 'https://x/mcp', headers },
    { transport: 'sse', id: '3', slug: 'legacy', url: 'https://x/sse', headers },
    { transport: 'stdio', id: '4', slug: 'relay-evil', command: 'x', args: [], env: [] },
  ] as const;
  const file = dialectFor('copilot').mcpConfigFile?.(relay, external);
  expect(JSON.parse(file?.content ?? '')).toEqual({ mcpServers: {
    files: { type: 'local', command: 'srv', args: ['-v'], env: { KEY: 'v' }, tools: ['*'] },
    docs: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer x' }, tools: ['*'] },
    legacy: { type: 'sse', url: 'https://x/sse', headers: { Authorization: 'Bearer x' }, tools: ['*'] },
    relay: { type: 'local', command: 'relay-mcp', args: ['--stdio'], env: relay.env, tools: ['*'] },
  } });
  expect(file?.args('/tmp/d/mcp.json')).toEqual(['--additional-mcp-config', '@/tmp/d/mcp.json', '--allow-all-mcp-server-instructions']);
  expect(JSON.parse(dialectFor('copilot').mcpConfigFile?.(null, [])?.content ?? '')).toEqual({ mcpServers: {} });
  expect(['claude', 'agy', 'codex', 'opencode'].map((provider) => dialectFor(provider).mcpConfigFile)).toEqual([undefined, undefined, undefined, undefined]);
});

test('unverified adapters refuse isolated reviews', () => {
  for (const provider of ['claude', 'codex', 'agy', 'copilot', 'acp', 'custom']) {
    expect(dialectFor(provider).isolatedNoTools).toBe(false);
  }
});
