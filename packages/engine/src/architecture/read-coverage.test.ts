import { expect, test } from 'vitest';
import { addReadPaths, stillAudited } from './read-coverage';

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
