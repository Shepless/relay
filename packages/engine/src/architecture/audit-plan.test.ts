import { expect, test } from 'vitest';
import type { InputEnvelope } from './audit-capacity';
import { planDeepAudit } from './audit-plan';

const PARTS = [
  { id: 'web', path: 'packages/web' }, { id: 'apps', path: 'apps/web' }, { id: 'root', path: '.' },
];
const envelope = (sourceBytes: number): InputEnvelope => ({ ok: true, sourceBytes, promptBytes: sourceBytes * 2 });
const files = (folder: string, count: number, partId: string | null = 'web', bytes = 10) =>
  Array.from({ length: count }, (_, at) => ({ path: `${folder}/f${String(at).padStart(4, '0')}.ts`, partId, bytes }));
const plan = (list: ReturnType<typeof files>, sourceBytes = 1000, mapDue = false) =>
  planDeepAudit({ files: list, parts: PARTS, envelope: envelope(sourceBytes), mapDue });
const readers = (result: ReturnType<typeof plan>) => result.passes.flatMap((pass) => (pass.kind === 'reader' ? [pass] : []));

test('gives every eligible file one Reader, the same way for any input order', () => {
  const list = [
    ...files('packages/web/src/screens', 25), ...files('packages/web/src/ui', 25), ...files('apps/web/src/screens', 3, 'apps'),
    ...files('scripts', 2, null), { path: 'packages/web/src/ui/a.test.ts', partId: 'web', bytes: 10 },
  ];
  const result = plan(list, 1000, true);
  expect(plan([...list].reverse(), 1000, true)).toEqual(result);
  // Folders stay whole, and a test file has no owner.
  expect(readers(result).map(({ label, partId, files: own }) => [label, partId, own.length])).toEqual([
    ['scripts', null, 2], ['web/screens (1)', 'apps', 3], ['web/screens (2)', 'web', 25], ['web/ui', 'web', 25],
  ]);
  expect(readers(result).flatMap((pass) => pass.files).sort()).toEqual(list.map((file) => file.path).filter((path) => !path.includes('.test.')).sort());
  expect(result.passes.map((pass) => pass.kind)).toEqual(['map', 'reader', 'reader', 'reader', 'reader', 'structure', 'synthesis']);
});

test('splits a flat folder evenly at 40 files and at the byte limit, with seams from three parts', () => {
  const sizes = (result: ReturnType<typeof plan>) => readers(result).map((pass) => pass.files.length);
  expect(sizes(plan(files('a', 40)))).toEqual([40]);
  expect(sizes(plan(files('a', 41)))).toEqual([21, 20]);
  expect(sizes(plan(files('a', 5, 'web', 400)))).toEqual([2, 2, 1]);
  const three = plan([...files('a', 1), ...files('b', 1, 'apps'), ...files('c', 1, 'root')]);
  expect(three.passes.map((pass) => pass.kind)).toContain('seams');
});

test('plans any number of groups as ready: 9, 33 and 50 Readers', () => {
  for (const count of [9, 33, 50]) {
    const result = plan(files('a', count * 40), 1000, true);
    expect(result).toMatchObject({ state: 'ready', chunks: count });
    expect(result.passes).toHaveLength(count + 3);
  }
  // No two files share a group, far past the old limit.
  expect(plan(files('a', 60, 'web', 600))).toMatchObject({ state: 'ready', chunks: 60 });
});

test('refuses rather than truncates or drops, and spends nothing on nothing', () => {
  expect(plan(files('a', 1, 'web', 1001))).toMatchObject({ state: 'blocked', passes: [] });
  expect(planDeepAudit({ files: files('a', 1), parts: PARTS, envelope: { ok: false, reason: 'unknown' }, mapDue: true }))
    .toMatchObject({ state: 'blocked', reason: 'unknown' });
  expect(plan([])).toEqual({ state: 'empty', chunks: 0, passes: [] });
  expect(() => plan([...files('a', 1), ...files('a', 1)])).toThrow('twice');
});
