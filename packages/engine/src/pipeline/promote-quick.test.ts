import { openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import type { Snapshots } from '../views/session';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { idleMergeQueue, workflow } from './fixture';
import { writeMove } from './fsm';
import { RuntimeStore } from './runtime';

/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
async function queuedTask() {
  const conn = openProjectDatabase(':memory:', () => 1);
  const removed: string[] = [];
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    worktrees: { removeForRun: async (runId: string) => void removed.push(runId) },
    settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const [id] = (await pipeline.handlers['pipeline.build']({ target: 'quick', intent: 'Fix the header' })).queued;
  const sliceId = id as NonNullable<typeof id>;
  const roadmap = new RoadmapStore(conn);
  const revision = roadmap.attachRecord('slices', sliceId, 1, 'designs/a.html', 'Use it');
  const one = (sql: string) => conn.prepare(sql).get() as Record<string, unknown>;
  const promote = (more: { revision?: number; stopIfActive?: boolean; milestoneTitle?: string } = {}) =>
    pipeline.handlers['roadmap.promote']({ sliceId, revision, ...more });
  /** As the engine leaves a task it is building. */
  const building = (): string => conn.transaction(() => {
    writeMove(conn, { sliceId, event: 'started', to: 'active', at: 2 });
    return new RuntimeStore(conn).openRun(sliceId, workflow('quick'), 2);
  });
  return { conn, pipeline, sliceId, revision, removed, one, promote, building };
}

test.each([['planned', {}], ['queued', { stopIfActive: true }]] as const)('a %s quick task moves into a new milestone with its id and attachments', async (from, more) => {
  const { pipeline, sliceId, promote, one } = await queuedTask();
  if (from === 'planned') await pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId, unqueue: true });
  const made = await promote({ ...more, milestoneTitle: 'Header rework' });
  expect(made).toMatchObject({ sliceId, revision: 3 });
  expect(one('SELECT id, code, title FROM milestones')).toEqual({ id: made.milestoneId, code: 'M1', title: 'Header rework' });
  expect(one('SELECT milestone_id, position, state, workflow_slug FROM slices')).toEqual({ milestone_id: made.milestoneId, position: 1, state: 'planned', workflow_slug: null });
  expect(one('SELECT slice_id, path FROM record_attachments')).toEqual({ slice_id: sliceId, path: 'designs/a.html' });
});

test('a building task is stopped only when confirmed, keeps its run history and waits for a plan', async () => {
  const { conn, pipeline, sliceId, removed, one, promote, building } = await queuedTask();
  const runId = building();
  await expect(promote()).rejects.toThrow('Stop before moving to a milestone');
  expect(removed).toEqual([]);
  expect(one('SELECT state, milestone_id FROM slices')).toEqual({ state: 'active', milestone_id: null });

  const { milestoneId } = await promote({ stopIfActive: true });
  expect(removed).toEqual([runId]);
  expect(one('SELECT state, slice_id FROM runs')).toEqual({ state: 'stopped', slice_id: sliceId });
  expect(one('SELECT state, hold_code FROM slices')).toEqual({ state: 'planned', hold_code: null });
  const ready = () => Promise.all([{ target: 'ready' }, { target: 'ready', milestoneId }].map((input) => pipeline.handlers['pipeline.build'](input as { target: 'ready' })));
  expect(await ready()).toEqual([{ queued: [] }, { queued: [] }]);
  conn.prepare("INSERT INTO acceptance_checks (slice_id, position, check_key, text) VALUES (?, 1, 'done', 'Done')").run(sliceId);
  expect((await ready())[0]).toEqual({ queued: [sliceId] });
});

test('a held task also needs confirmation', async () => {
  const { conn, sliceId, promote, building, one } = await queuedTask();
  building();
  conn.transaction(() => writeMove(conn, { sliceId, event: 'stopped', at: 3, hold: { code: 'stopped', reason: 'Stopped by the owner' } }));
  await expect(promote()).rejects.toThrow('Stop before moving to a milestone');
  await promote({ stopIfActive: true });
  expect(one('SELECT hold_code FROM slices')).toEqual({ hold_code: null });
});

test.each([
  ['a building', 'is active', null],
  ['a stopped (held) planned', 'Stop before archiving', "UPDATE slices SET state = 'planned', hold_code = 'stopped', hold_message = 'Stopped by the owner', hold_since = 3"],
] as const)('archiving %s task puts it back only when confirmed, removes its workspace, keeps its run and leaves it archived', async (_, why, hold) => {
  const { conn, pipeline, sliceId, removed, one, building } = await queuedTask();
  const runId = building();
  if (hold) conn.prepare(hold).run();
  const archive = (stopIfActive?: boolean) => pipeline.handlers['roadmap.archiveSlice']({ sliceId, archived: true, ...(stopIfActive === undefined ? {} : { stopIfActive }) });
  await expect(archive()).rejects.toThrow(why);
  expect(removed).toEqual([]);
  await archive(true);
  expect(removed).toEqual([runId]);
  expect(one('SELECT state, archived_at IS NOT NULL AS archived FROM slices')).toEqual({ state: 'planned', archived: 1 });
  expect(one('SELECT state FROM runs')).toEqual({ state: 'stopped' });
});

test.each([
  ['a stale revision', {}, { revision: 1 }, 'at revision'],
  ['a completed task', { state: 'completed' }, {}, 'Quick task is already finished'],
  ['a released task', { state: 'released' }, {}, 'Quick task is already finished'],
])('refuses %s without stopping or moving anything', async (_, set, more, why) => {
  const { conn, removed, one, promote, building } = await queuedTask();
  building();
  if ('state' in set) conn.prepare('UPDATE slices SET state = ?').run(set.state);
  await expect(promote({ stopIfActive: true, ...more })).rejects.toThrow(new RegExp(why, 'i'));
  expect(removed).toEqual([]);
  expect(one('SELECT milestone_id FROM slices')).toEqual({ milestone_id: null });
  expect(one('SELECT count(*) AS n FROM milestones')).toEqual({ n: 0 });
});
