import type { SliceId } from '@relay-v3/contract';
import { createLocalItem, linkForRequest, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { workflow } from '../pipeline/fixture';
import type { Snapshots } from '../views/session';
import { startDigest, WorkStarter, type StartRequest } from './start';

const PLAN = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
const KEY = { source: 'relay-local', namespace: '', remoteId: 'item-1' };
const slice = (key: string, deps: string[] = []) => ({ key, title: `Slice ${key}`, plan: PLAN, deps });

function subject() {
  const conn = openProjectDatabase(':memory:', () => 1);
  conn.transaction(() => createLocalItem(conn, { id: 'item-1', title: 'Item', body: '' }, 1));
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: { on: () => undefined, resume: () => undefined }, worktrees: { removeForRun: async () => undefined }, settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const starter = new WorkStarter(conn, pipeline, () => null, () => 5);
  const count = (table: string): number => (conn.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { conn, pipeline, starter, count };
}

const plan = (slices: unknown[], requestId = 'r1'): StartRequest => ({ key: KEY, requestId, how: 'plan', milestoneTitle: 'Rework', slices });
const quick = (intent = 'Fix the header', requestId = 'q1'): StartRequest => ({ key: KEY, requestId, how: 'quick', intent });

test('a diamond plan with an outside edge starts as one milestone, its slices, their deps and one link', () => {
  const { conn, starter, count } = subject();
  const outside = '11111111-1111-4111-8111-111111111111';
  const roadmap = new RoadmapStore(conn);
  roadmap.addMilestone({ id: '22222222-2222-4222-8222-222222222222', title: 'Earlier', position: 1 });
  roadmap.addPlannedSlices('22222222-2222-4222-8222-222222222222', [{ id: outside, title: 'Earlier', plan: PLAN, kind: null, workflow: null }]);
  const { link, repeated } = starter.start(plan([slice('a', [outside]), slice('b', ['a']), slice('c', ['a']), slice('d', ['b', 'c'])]));
  expect(repeated).toBe(false);
  expect(link).toMatchObject({ kind: 'plan', remoteId: 'item-1', sliceId: null, sessionId: null });
  expect(count('slices')).toBe(5);
  expect(count('slice_dependencies')).toBe(5);
  expect(conn.prepare('SELECT count(*) AS n FROM slices WHERE milestone_id = ?').get(link.milestoneId)).toEqual({ n: 4 });
});

test('a second press answers the same work and writes nothing', () => {
  const { starter, count } = subject();
  const first = starter.start(plan([slice('a')]));
  const writes = [count('slices'), count('milestones'), count('work_links')];
  const again = starter.start(plan([slice('a')]));
  expect(again).toEqual({ link: first.link, repeated: true });
  expect([count('slices'), count('milestones'), count('work_links')]).toEqual(writes);
  const q = starter.start(quick());
  expect(starter.start(quick()).link.id).toBe(q.link.id);
  expect(count('work_links')).toBe(2);
});

test.each([
  ['a dependency cycle', plan([slice('a', ['b']), slice('b', ['a'])])],
  ['a dependency on a slice that does not exist', plan([slice('a', ['00000000-0000-4000-8000-000000000000'])])],
])('%s writes no milestone, slices or link', (_, request) => {
  const { starter, count } = subject();
  expect(() => starter.start(request)).toThrow();
  expect([count('milestones'), count('slices'), count('work_links')]).toEqual([0, 0, 0]);
});

test('changed text is refused, under one request id and against what was previewed', () => {
  const { starter, count } = subject();
  starter.start(quick());
  expect(() => starter.start(quick('Something else'))).toThrow('already used for different work');
  const shown = plan([slice('a')]);
  expect(() => starter.start({ ...shown, previewDigest: startDigest(plan([slice('b')])) })).toThrow('changed since you previewed');
  expect([count('milestones'), count('work_links')]).toEqual([0, 1]);
});

test('promoting a linked quick task moves its link onto the new milestone, keeping its origin', async () => {
  const { conn, pipeline, starter } = subject();
  const { link } = starter.start(quick());
  const sliceId = link.sliceId as SliceId;
  await pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId, unqueue: true });
  const { revision } = conn.prepare('SELECT revision FROM slices WHERE id = ?').get(sliceId) as { revision: number };
  const { milestoneId } = await pipeline.handlers['roadmap.promote']({ sliceId, revision });
  expect(linkForRequest(conn, 'q1')).toMatchObject({ id: link.id, kind: 'plan', sliceId: null, milestoneId, remoteId: 'item-1', requestDigest: link.requestDigest });
});
