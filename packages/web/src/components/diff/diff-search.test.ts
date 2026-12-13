import { expect, test } from 'vitest';
import { findDiffMatches, lineKey, MATCH_CAP, matchesByLine, pairSplitLines } from './diff-search';
import type { DiffFileData, DiffLineData } from './diff-state';

const line = (kind: DiffLineData['kind'], text: string): DiffLineData => ({ kind, oldLine: kind === 'add' ? null : 1, newLine: kind === 'del' ? null : 1, text });
const fileOf = (path: string, lines: DiffLineData[]): DiffFileData => ({
  path, oldPath: null, status: 'modified', binary: false, additions: 0, deletions: 0, truncated: false, truncatedReason: null, slices: [],
  hunks: [{ header: '@@', oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines }],
});

test('findDiffMatches finds every case-insensitive hit in order, none for an empty query', () => {
  const files = [fileOf('a.ts', [line('add', 'Backoff(backoff)'), line('context', 'x')]), fileOf('b.ts', [line('del', 'BACKOFF')])];
  expect(findDiffMatches(files, 'backoff').map(({ path, line: at, start }) => [path, at, start])).toEqual([['a.ts', 0, 0], ['a.ts', 0, 8], ['b.ts', 0, 0]]);
  expect(findDiffMatches(files, '')).toEqual([]);
});

test('findDiffMatches stops at the cap', () => {
  expect(findDiffMatches([fileOf('a.ts', [line('add', 'a'.repeat(MATCH_CAP + 50))])], 'a')).toHaveLength(MATCH_CAP);
});

test('matchesByLine groups hits under their line', () => {
  const grouped = matchesByLine(findDiffMatches([fileOf('a.ts', [line('add', 'aa')])], 'a'));
  expect(grouped.get(lineKey('a.ts', 0, 0))).toHaveLength(2);
});

test('pairSplitLines lines removals up with following additions and leaves gaps for the unpaired', () => {
  const rows = pairSplitLines([line('context', 'c'), line('del', 'd1'), line('del', 'd2'), line('add', 'a1'), line('add', 'a2'), line('add', 'a3'), line('del', 'd3')]);
  expect(rows.map((row) => [row.left?.line.text ?? null, row.right?.line.text ?? null])).toEqual([['c', 'c'], ['d1', 'a1'], ['d2', 'a2'], [null, 'a3'], ['d3', null]]);
  expect(rows[1]?.left?.at).toBe(1);
});
