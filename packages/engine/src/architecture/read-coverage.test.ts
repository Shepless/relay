import { expect, test } from 'vitest';
import { readPaths, stillAudited } from './read-coverage';

test('reads become unique scanned repo paths, however the runner wrote them', () => {
  const scanned = new Set(['src/a.ts', 'src/b.ts']);
  expect(readPaths(['src/a.ts', '/repo/src/a.ts', '/repo/src/b.ts', 'README.md', '../src/b.ts'], '/repo', scanned))
    .toEqual(['src/a.ts', 'src/b.ts']);
});

test('last-read times drop deleted and changed files', () => {
  const prior = { 'kept.ts': 1, 'changed.ts': 1, 'deleted.ts': 1 };
  const scanned = new Set(['kept.ts', 'changed.ts']);
  expect(stillAudited(prior, scanned, ['changed.ts'])).toEqual({ 'kept.ts': 1 });
});
