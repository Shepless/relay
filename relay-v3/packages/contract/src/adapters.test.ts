import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { PreviewAdapter, RunnerDialect } from './index';

const SRC = import.meta.dirname;

/** A runner that reports every count, Anthropic-style, and offers effort and speed options. */
const fullDialect = {
  runner: 'claude',
  telemetryQuality: 'full',
  preservesCache: true,
  modelConfig: ({ model, effort, speed }) => [
    { configId: 'model', value: model },
    ...(effort === undefined ? [] : [{ configId: 'effort', value: effort }]),
    ...(speed === undefined ? [] : [{ configId: 'speed', value: speed }]),
  ],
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

/** A runner that reports no cache counts and has no effort or speed option. */
const partialDialect = {
  runner: 'codex',
  telemetryQuality: 'partial',
  preservesCache: false,
  modelConfig: ({ model }) => [{ configId: 'model', value: model }],
  normalizeUsage: (raw) => {
    const usage = raw as Record<string, number>;
    return { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, cacheReadTokens: null, cacheWriteTokens: null, quality: 'partial' };
  },
} satisfies RunnerDialect;

const stopped = { state: 'stopped', services: [] } as const;
const running = { state: 'running', services: [{ name: 'web', state: 'running' }] } as const;

const mockPreview = {
  kind: 'web-process',
  worktrees: true,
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
  expect(dialects.map((dialect) => dialect.modelConfig({ model: 'm', effort: 'high', speed: 'fast' }).length)).toEqual([3, 1]);
  expect(partialDialect.normalizeUsage({ input_tokens: 5, output_tokens: 3 })).toMatchObject({ cacheReadTokens: null, quality: 'partial' });

  const adapter: PreviewAdapter = mockPreview;
  await expect(adapter.start('p', { recipe: 'npm run dev', folder: '/w/p', target: null })).resolves.toMatchObject({ state: 'running' });
  await expect(adapter.exec('p', { service: 'web', command: 'ls' })).resolves.toEqual({ exitCode: 0, output: 'p: ls' });

  // the contracts are complete: an adapter without one of their members is a compile error
  // @ts-expect-error a dialect must say whether it preserves the cache
  const noCacheFlag: RunnerDialect = { runner: 'agy', telemetryQuality: 'full', modelConfig: () => [], normalizeUsage: fullDialect.normalizeUsage };
  // @ts-expect-error a runner kind outside claude, agy and codex is refused
  const unknownRunner: RunnerDialect = { ...partialDialect, runner: 'gemini' };
  // @ts-expect-error a preview adapter must exec
  const noExec: PreviewAdapter = { ...mockPreview, exec: undefined };
  // @ts-expect-error a preview adapter registers only under a known kind
  const unknownKind: PreviewAdapter = { ...mockPreview, kind: 'android' };
  expect([noCacheFlag, unknownRunner, noExec, unknownKind]).toHaveLength(4);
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
  expect(sources).toEqual(expect.arrayContaining(['dialect.ts', 'preview.ts']));
  expect(foreign).toEqual([]);
});
