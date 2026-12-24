import { expect, test } from 'vitest';
import { digestSource, nominateCandidates, type CandidateFile, type SourceDigest } from './candidates';
import { analysableCode } from './complexity';

const digest = (path: string, content: string): SourceDigest => digestSource(path, content, analysableCode(content, '.ts'));
const file = (path: string, partId: string, extra: Partial<CandidateFile> = {}): CandidateFile =>
  ({
    path, partId, lines: 40, importedByCount: 1, edits: 0, failedBuilds: 0, importsCount: 0, complexity: 1, hasMatchingTest: true, ...extra,
  });

test('nominates the tangled function by name, copies and same-named helpers, hubs, churn and ordinary files', () => {
  const branches = Array.from({ length: 12 }, (_, i) => `  if (x === ${i}) return ${i};`).join('\n');
  const copied = Array.from({ length: 40 }, (_, i) => `  const value${i} = input.field${i} + offset;`).join('\n');
  const sources: Record<string, string> = {
    'a/tangled.ts': `export function route(\n  x: number,\n): number {\n${branches}\n  return 0;\n}\n`,
    'a/copy.ts': `export function first(input) {\n${copied}\n}\n`,
    'b/copy.ts': `export function second(input) {\n${copied}\n}\n`,
    'a/name.ts': 'export const formatPrice = (n: number) => n;\n',
    'b/name.ts': 'function formatPrice(n: number) {\n  return n;\n}\n',
  };
  const files = [
    ...Object.keys(sources).map((path) => file(path, path[0]!)),
    file('a/hub.ts', 'a', { importedByCount: 9 }),
    file('a/busy.ts', 'a', { edits: 4 }),
    file('c/plain.ts', 'c'),
  ];
  const found = nominateCandidates(files, new Map(Object.entries(sources).map(([path, code]) => [path, digest(path, code)])), { truncated: false });
  const byPath = new Map(found.map((c) => [c.path, c]));

  expect(byPath.get('a/tangled.ts')).toMatchObject({ kind: 'tangled_function', detail: 'route has 12 branches' });
  expect(byPath.get('a/copy.ts')).toMatchObject({ kind: 'duplicate_logic', linkedFiles: ['b/copy.ts'] });
  expect(byPath.get('a/name.ts')).toMatchObject({ kind: 'duplicate_logic', detail: 'formatPrice is defined in 2 files', linkedFiles: ['b/name.ts'] });
  expect(byPath.get('a/hub.ts')?.kind).toBe('widely_used');
  expect(byPath.get('a/busy.ts')?.kind).toBe('recently_changed');
  expect(byPath.get('c/plain.ts')).toMatchObject({ kind: 'spot_check', partId: 'c' });
  expect(byPath.size).toBe(found.length);
});

test('counts a function without the branches of the closures and callbacks inside it', () => {
  const branches = (pad: string) => Array.from({ length: 6 }, (_, i) => `${pad}if (x === ${i}) return ${i};`).join('\n');
  const code = [
    'export function actions(items: Item[]): { run: () => void } {',
    '  if (!items.length) return none;',
    '  const pick = (x: number) => {', branches('    '), '  };',
    '  const kept = items.filter((item) => item.a && item.b || item.c);',
    '  items.forEach(function (x) {', branches('    '), '  });',
    '  return {', '    run(x: number) {', branches('      '), '    },', '  };',
    '}',
  ].join('\n');
  const counts = Object.fromEntries(digest('a.ts', code).functions.map((f) => [f.name, f.decisions]));
  expect(counts).toMatchObject({ actions: 1, pick: 6 });

  const wrapped = [
    'export const Row = memo(function Row({', '  x,', '}: {', '  x: number;', '}) {',
    '  if (!x) return null;',
    '  const pick = () => {', branches('    '), '  };',
    '  return pick();',
    '});',
  ].join('\n');
  expect(digest('a.tsx', wrapped).functions).toEqual([{ name: 'Row', decisions: 1 }, { name: 'pick', decisions: 6 }]);
  expect(digest('a.tsx', wrapped.replace('memo(function Row({', 'forwardRef<Ref, Props>(function Row({')).functions[0]).toEqual({ name: 'Row', decisions: 1 });

  const python = 'def outer(x):\n    if x:\n        pass\n    def inner(y):\n        if y:\n            pass\n    return inner\n';
  expect(digestSource('a.py', python, analysableCode(python, '.py')).functions).toEqual([{ name: 'outer', decisions: 1 }, { name: 'inner', decisions: 1 }]);
});

test('stays within 40 and reaches every part even when one busy part fills all four signal quotas', () => {
  const busy = Array.from({ length: 60 }, (_, i) => file(`big/f${i}.ts`, 'big', { importedByCount: 10 + i, edits: 5 }));
  const digests = new Map(busy.map(({ path }, i): [string, SourceDigest] =>
    [path, { functions: [{ name: `helper${Math.floor(i / 2)}`, decisions: 20 }], blocks: [] }]));
  const quiet = Array.from({ length: 20 }, (_, i) => file(`p${i}/quiet.ts`, `p${i}`));

  const alone = nominateCandidates(busy, digests, { truncated: false });
  const signalKinds = ['tangled_function', 'duplicate_logic', 'widely_used', 'recently_changed'];
  expect(signalKinds.map((kind) => alone.filter((c) => c.kind === kind).length)).toEqual([8, 8, 4, 4]);

  const found = nominateCandidates([...busy, ...quiet], digests, { truncated: false });
  expect(found).toHaveLength(40);
  expect(new Set(found.map((c) => c.partId)).size).toBe(21);
});

test('samples only files without a signal, and reads an all-signal part under its true reason', () => {
  const files = [
    ...Array.from({ length: 30 }, (_, i) => file(`a/hub${i}.ts`, 'a', { importedByCount: 50 })),
    file('a/plain.ts', 'a'),
    ...Array.from({ length: 8 }, (_, i) => file(`b${i}/hub.ts`, `b${i}`, { importedByCount: 5 })),
  ];
  const found = nominateCandidates(files, new Map(), { truncated: false });
  expect(found.filter((c) => c.kind === 'spot_check').map((c) => c.path)).toEqual(['a/plain.ts']);
  expect(new Set(found.map((c) => c.partId)).size).toBe(9);
});

test('nominates dead files, thin wrappers and untested hubs, never entrypoints, configs or scripts', () => {
  const loaded = [
    'src/main.ts', 'src/index.ts', 'src/app.tsx', 'src/cli.ts', 'src/server.ts', 'src/engine-main.ts', 'vite.config.ts', '.eslintrc.cjs',
    'db/migrations/001.ts', 'scripts/release.mjs', 'web/pages/about.tsx', 'web/app/x/page.tsx', 'pkg/__init__.py', 'go/orphan.go',
    'src/mcp.ts', 'web/app/global-error.tsx', 'web/app/sitemap.ts', 'web/app/root.tsx', 'site/settings.py',
  ];
  const files = [
    ...loaded.map((path) => file(path, 'a', { lines: 10, importedByCount: 0 })),
    file('src/orphan.ts', 'a', { importedByCount: 0 }),
    file('src/pass.ts', 'a', { lines: 8, importsCount: 1, importedByCount: 2 }),
    file('src/branchy.ts', 'a', { lines: 8, importsCount: 1, importedByCount: 2, complexity: 5 }),
    file('src/big.ts', 'a', { lines: 400, importedByCount: 1, hasMatchingTest: false }),
    file('src/core.ts', 'a', { importedByCount: 7, hasMatchingTest: false, complexity: 4 }),
    file('lib/index.ts', 'a', { lines: 300, importedByCount: 90, hasMatchingTest: false }),
    file('src/types.ts', 'a', { importedByCount: 90, hasMatchingTest: false }),
    file('src/tested.ts', 'a', { lines: 400, importedByCount: 1 }),
  ];
  const found = nominateCandidates(files, new Map(), { truncated: false });
  const of = (kind: string) => found.filter((c) => c.kind === kind).map((c) => c.path).sort();
  expect(of('dead_file')).toEqual(['src/orphan.ts']);
  expect(of('thin_wrapper')).toEqual(['src/pass.ts']);
  expect(of('untested_hub')).toEqual(['src/big.ts', 'src/core.ts']);
  expect(nominateCandidates(files, new Map(), { truncated: true }).filter((c) => c.kind === 'dead_file')).toEqual([]);
});
