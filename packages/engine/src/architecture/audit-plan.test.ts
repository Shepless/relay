import { expect, test } from 'vitest';
import type { InputEnvelope } from './audit-capacity';
import { AUTO_MAX_CHUNKS, HARD_MAX_CHUNKS, HARD_MAX_SESSIONS, planDeepAudit } from './audit-plan';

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

test('starts up to 8 groups, asks above that and stops above 32 with nothing to launch', () => {
  const groups = (count: number) => plan(files('a', count * 40));
  expect(groups(AUTO_MAX_CHUNKS).state).toBe('ready');
  expect(groups(AUTO_MAX_CHUNKS + 1).state).toBe('confirm');
  const most = plan([...files('a', 30 * 40), ...files('b', 40, 'apps'), ...files('c', 40, 'root')], 1000, true);
  expect(most).toMatchObject({ state: 'confirm', chunks: HARD_MAX_CHUNKS });
  expect(most.passes).toHaveLength(HARD_MAX_SESSIONS);
  expect(plan(files('a', 2000))).toMatchObject({ state: 'blocked', chunks: 50, passes: [] });
  // Within the lower bound, yet no two files share a group.
  expect(plan(files('a', 33, 'web', 600))).toMatchObject({ state: 'blocked', chunks: 33, passes: [] });
});

test('refuses rather than truncates or drops, and spends nothing on nothing', () => {
  expect(plan(files('a', 1, 'web', 1001))).toMatchObject({ state: 'blocked', passes: [] });
  expect(planDeepAudit({ files: files('a', 1), parts: PARTS, envelope: { ok: false, reason: 'unknown' }, mapDue: true }))
    .toMatchObject({ state: 'blocked', reason: 'unknown' });
  expect(plan([])).toEqual({ state: 'empty', chunks: 0, passes: [] });
  expect(() => plan([...files('a', 1), ...files('a', 1)])).toThrow('twice');
});
