import { expect, test } from 'vitest';
import { mergeLookClosely, MOST_LOOK_CLOSELY, reviewRound } from './dual-review';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testProject, testRunner, workflow } from './fixture';
import { loadReviewHistory } from './review-scope';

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

test('runner-third-repeat-stop: a peer blocker counts once per merged review across restarts', async () => {
  const conn = testProject();
  const models = ['first', 'second', 'third'].map(model => ({ runner: 'claude' as const, model }));
  const { adapters, calls } = scriptedAdapters();
  const record = conn.prepare("UPDATE step_dispatches SET config_json = json_set(config_json, '$.defectKeys', json(?)) WHERE id = ?");
  const runner = () => testRunner(conn, { ...adapters, review: {
    async run(context) {
      const route = models[context.reserved?.length ?? 0]!;
      context.routed(route);
      const key = route.model === 'second' ? 'class:stale-read' : 'class:other-' + context.attempt;
      record.run(JSON.stringify([key]), context.dispatchId);
      return { outcome: 'succeeded', route, verdict: 'changes_needed' };
    },
  } });
  addSlice(conn, 's1');
  runner().start('s1', workflow('feature', {}, { review: { models, parallelModels: 3 }, repair: { max_retries: 4 } }));
  await runner().advance('s1');
  await runner().advance('s1');
  const first = runtimeRow(conn, 's1');
  expect(JSON.parse(String(first.settled_review_json))).toHaveLength(1);
  expect(loadReviewHistory(conn, String(first.run_id), models[0]!).previous?.defectKeys).toEqual(['class:other-1']);
  expect(await runner().run('s1')).toEqual({ status: 'held' });
  expect(calls).toEqual(['build', 'repair', 'repair']);
  expect(sliceRow(conn, 's1')).toMatchObject({
    state: 'active', step: 'review',
    hold: { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'review', key: 'class:stale-read' } } },
  });
  expect(conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE kind = 'hold'").get()).toEqual({ n: 1 });
});
