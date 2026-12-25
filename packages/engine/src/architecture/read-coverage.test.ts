import { expect, test } from 'vitest';
import { addReadPaths, eligiblePaths, stillAudited, unionReceipts } from './read-coverage';

test('reads become unique scanned repo paths, however each runner wrote them and whichever checkout it read', () => {
  const scanned = new Set(['src/a.ts', 'src/b.ts']);
  const covered = new Set<string>();
  addReadPaths(covered, ['src/a.ts', '/trees/one/src/a.ts', 'README.md', '../src/b.ts', '/trees/two/src/b.ts'], '/trees/one', scanned);
  expect([...covered]).toEqual(['src/a.ts']);
  addReadPaths(covered, ['/trees/two/src/a.ts', '/trees/two/src/b.ts'], '/trees/two', scanned);
  expect([...covered]).toEqual(['src/a.ts', 'src/b.ts']);
});

test('last-read times drop deleted and changed files', () => {
  const prior = { 'kept.ts': 1, 'changed.ts': 1, 'deleted.ts': 1 };
  const scanned = new Set(['kept.ts', 'changed.ts']);
  expect(stillAudited(prior, scanned, ['changed.ts'])).toEqual({ 'kept.ts': 1 });
});

test('coverage counts everything but tests, or the tests when nothing else is there', () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path }));
  expect([...eligiblePaths(files('src/a.ts', 'src/a.test.ts', 'tests/b.ts'))]).toEqual(['src/a.ts']);
  expect([...eligiblePaths(files('src/a.test.ts', 'tests/b.ts'))]).toEqual(['src/a.test.ts', 'tests/b.ts']);
  expect(eligiblePaths([]).size).toBe(0);
});

test('Reader receipts join the reads that still hold, and no file has two Readers', () => {
  const prior = { 'kept.ts': 1, 'changed.ts': 1, 'reread.ts': 1, 'deleted.ts': 1 };
  const scanned = new Set(['kept.ts', 'changed.ts', 'reread.ts', 'new.ts']);
  expect(unionReceipts(prior, [['reread.ts'], ['new.ts', 'deleted.ts']], 2, scanned, ['changed.ts', 'reread.ts']))
    .toEqual({ 'kept.ts': 1, 'reread.ts': 2, 'new.ts': 2 });
  expect(() => unionReceipts(prior, [['new.ts'], ['new.ts']], 2, scanned, [])).toThrow('new.ts');
});
