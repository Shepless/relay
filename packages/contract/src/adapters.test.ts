import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ADAPTER_CAPABILITIES, legacyRecipeToConfig, type PreviewAdapter, type RunnerDialect } from './index';

const SRC = import.meta.dirname;

/** A runner that reports every count, Anthropic-style, and has a non-standard speed option. */
const fullDialect = {
  providerKey: 'claude',
  telemetryQuality: 'full',
  preservesCache: true,
  extraConfig: ({ speed }) => (speed === undefined ? [] : [{ configId: 'fast_mode', value: speed === 'fast' ? 'on' : 'off' }]),
  normalizeUsage: (raw) => {
    const usage = raw as Record<string, number>;
    return {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      quality: 'full',
    };
  },
} satisfies RunnerDialect;

/** A runner that reports no cache counts and needs nothing beyond the standard ACP options. */
const partialDialect = {
  providerKey: 'opencode',
  telemetryQuality: 'partial',
  preservesCache: false,
  normalizeUsage: (raw) => {
    const usage = raw as Record<string, number>;
    return { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, cacheReadTokens: null, cacheWriteTokens: null, quality: 'partial' };
  },
} satisfies RunnerDialect;

const stopped = { state: 'stopped', services: [] } as const;
const running = { state: 'running', services: [{ name: 'web', state: 'running' }] } as const;

const mockPreview = {
  kind: 'web-process',
  surface: ADAPTER_CAPABILITIES['web-process'].surface,
  capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities,
  start: async () => running,
  stop: async () => stopped,
  status: async () => running,
  logs: async (_projectId, { lines = 2 }) => ({ lines: ['ready', 'GET /'].slice(0, lines) }),
  refresh: async () => running,
  snapshot: async (projectId, { path = '/' }) => ({ url: path, snapshot: projectId }),
  exec: async (projectId, { command }) => ({ exitCode: 0, output: `${projectId}: ${command}` }),
} satisfies PreviewAdapter;

test('mock RunnerDialect and PreviewAdapter implementations satisfy the contracts, and a missing member does not', async () => {
  const dialects: readonly RunnerDialect[] = [fullDialect, partialDialect];
  expect(dialects.map((dialect) => dialect.extraConfig?.({ model: 'm', effort: 'high', speed: 'fast' }, []).length ?? 0)).toEqual([1, 0]);
  expect(partialDialect.normalizeUsage({ input_tokens: 5, output_tokens: 3 })).toMatchObject({ cacheReadTokens: null, quality: 'partial' });

  const adapter: PreviewAdapter = mockPreview;
  await expect(adapter.start('p', { config: legacyRecipeToConfig('npm run dev'), folder: '/w/p', target: null })).resolves.toMatchObject({ state: 'running' });
  await expect(adapter.exec('p', { service: 'web', command: 'ls' })).resolves.toEqual({ exitCode: 0, output: 'p: ls' });

  // the contracts are complete: an adapter without one of their members is a compile error
  // @ts-expect-error a dialect must say whether it preserves the cache
  const noCacheFlag: RunnerDialect = { providerKey: 'agy', telemetryQuality: 'full', normalizeUsage: fullDialect.normalizeUsage };
  // @ts-expect-error a dialect must normalize usage
  const noUsage: RunnerDialect = { providerKey: 'acp', telemetryQuality: 'full', preservesCache: false };
  // @ts-expect-error a preview adapter must exec
  const noExec: PreviewAdapter = { ...mockPreview, exec: undefined };
  // @ts-expect-error a preview adapter registers only under a known kind
  const unknownKind: PreviewAdapter = { ...mockPreview, kind: 'android' };
  expect([noCacheFlag, noUsage, noExec, unknownKind]).toHaveLength(4);
});

test('the contract package declares no runtime dependencies and imports only its own modules', () => {
  const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as Record<string, unknown>;
  expect(['dependencies', 'peerDependencies', 'optionalDependencies'].filter((field) => field in manifest)).toEqual([]);

  const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  // every module specifier: `from '…'` (across lines), side-effect `import '…'` and dynamic `import('…')`, either quote
  // (a keyword inside a path or string, as in `'/api/handover/import'`, is not one)
  const specifier = /(?<![\w$./'"])(?:from|import)\s*\(?\s*(['"])([^'"\s]+)\1/g;
  const foreign = sources.flatMap((file) => [...readFileSync(join(SRC, file), 'utf8').matchAll(specifier)]
    .map((match) => match[2] ?? '')
    .filter((module) => !/^\.{1,2}\//.test(module))
    .map((module) => `${file}: ${module}`));
  expect(sources).toEqual(expect.arrayContaining(['dialect.ts', 'preview.ts', 'subscriptions.ts', 'acp-options.ts']));
  expect(foreign).toEqual([]);
});
