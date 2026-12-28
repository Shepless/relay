import { expect, test } from 'vitest';
import { mergeLookClosely, MOST_LOOK_CLOSELY, reviewRound } from './dual-review';

test('dual-review callouts are taken in turn from each reviewer, attributed, a shared hunk kept once, capped at 5', () => {
  const a = { by: 'opus', items: [1, 2, 3, 4].map((n) => ({ file: `a${n}.ts`, note: 'a' })) };
  const b = { by: 'gpt', items: [{ file: 'a1.ts', note: 'dup' }, ...[1, 2, 3].map((n) => ({ file: `b${n}.ts`, note: 'b' }))] };
  const merged = mergeLookClosely([a, b]);
  expect(merged).toHaveLength(MOST_LOOK_CLOSELY);
  expect(merged.map(({ file, by }) => `${by}:${file}`)).toEqual(['opus:a1.ts', 'opus:a2.ts', 'gpt:b1.ts', 'opus:a3.ts', 'gpt:b2.ts']);
  expect(mergeLookClosely([{ by: 'x', items: [] }])).toEqual([]);
});

test('a review round keeps prior approvals still configured and runs only the rest; with every slot approved all review afresh', () => {
  const [a, b, c] = [{ runner: 'claude', model: 'a' }, { runner: 'codex', model: 'b' }, { runner: 'claude', model: 'c' }] as const;
  expect(reviewRound([], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a, b, c], 2)).toEqual({ kept: [a], lanes: 1 });
  expect(reviewRound([c], [a, b], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a, b], [a, b, c], 2)).toEqual({ kept: [], lanes: 2 });
  expect(reviewRound([a], [a], 2)).toEqual({ kept: [], lanes: 1 });
  expect(reviewRound([], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
  expect(reviewRound([a, b], [a, b, c], 3)).toEqual({ kept: [a, b], lanes: 1 });
  expect(reviewRound([a, b, c], [a, b, c], 3)).toEqual({ kept: [], lanes: 3 });
});
