import { expect, test } from 'vitest';
import { auditedAfter, readPaths } from './read-coverage';

test('reads become unique scanned repo paths, however the runner wrote them', () => {
  const scanned = new Set(['src/a.ts', 'src/b.ts']);
  expect(readPaths(['src/a.ts', '/repo/src/a.ts', '/repo/src/b.ts', 'README.md', '../src/b.ts'], '/repo', scanned))
    .toEqual(['src/a.ts', 'src/b.ts']);
});

test('last-read times drop deleted and changed files, and stamp what was just read', () => {
  const prior = { 'kept.ts': 1, 'changed.ts': 1, 'reread.ts': 1, 'deleted.ts': 1 };
  const scanned = new Set(['kept.ts', 'changed.ts', 'reread.ts']);
  expect(auditedAfter(prior, ['reread.ts'], scanned, ['changed.ts', 'reread.ts'], 9)).toEqual({ 'kept.ts': 1, 'reread.ts': 9 });
});
