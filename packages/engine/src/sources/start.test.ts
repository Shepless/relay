import { RPC_CATALOG, type SessionId, type SliceId, type WorkSourceAdapter } from '@relay-v3/contract';
import { createLocalItem, linkForRequest, openProjectDatabase, RoadmapStore } from '@relay-v3/storage';
import { expect, onTestFinished, test } from 'vitest';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { idleMergeQueue, workflow } from '../pipeline/fixture';
import { planSource, quickTasksSource } from '../views/plan';
import type { Snapshots } from '../views/session';
import { workHandlers } from './handlers';
import { LocalWorkSource } from './local-work';
import { startDigest, WorkStarter, type StartRequest } from './start';
import { WorkService } from './work';

const PLAN = '## Outcome\nDone.\nSimpler because: reuses a path.\n## Acceptance\n- [ ] Done (proof: tests | id: done)';
const KEY = { source: 'relay-local', namespace: '', remoteId: 'item-1' };
const slice = (key: string, deps: string[] = []) => ({ key, title: `Slice ${key}`, plan: PLAN, deps });

function subject() {
  const conn = openProjectDatabase(':memory:', () => 1);
  onTestFinished(() => conn.db.close());
  conn.transaction(() => createLocalItem(conn, { id: 'item-1', title: 'Item', body: '' }, 1));
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(), worktrees: { removeForRun: async () => undefined }, settled: async () => undefined,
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
  // the plan view carries the item's key on the started plan only, so its badge leads back to the item
  const shown = planSource(conn).load().milestones;
  expect(shown.map((each) => each.ticket)).toEqual([undefined, KEY]);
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
  const { link } = starter.start(quick());
  expect(() => starter.start({ ...quick(), previewDigest: 'stale' })).toThrow('changed since you previewed');
  expect(() => starter.start({ ...quick(), importDigest: link.requestDigest, key: { ...KEY, namespace: 'other' } })).toThrow('already used for different work');
  expect(() => starter.start(quick('Something else'))).toThrow('already used for different work');
  const shown = plan([slice('a')]);
  expect(() => starter.start({ ...shown, previewDigest: startDigest(plan([slice('b')])) })).toThrow('changed since you previewed');
  expect(() => starter.start({ ...shown, alsoInTx: () => { throw new Error('reservation failed'); } })).toThrow('reservation failed');
  expect([count('milestones'), count('work_links')]).toEqual([0, 1]);
});

test('promoting a linked quick task moves its link onto the new milestone, keeping its origin, and the views follow the link', async () => {
  const { conn, pipeline, starter } = subject();
  const [plans, quicks] = [planSource(conn), quickTasksSource(conn)];
  const emptyPlan = plans.load();
  const { link } = starter.start(quick());
  const sliceId = link.sliceId as SliceId;
  const linkChanged = new Map([['work_links', new Set([link.id])]]);
  const listed = quicks.update(quicks.load(), linkChanged);
  expect(listed.tasks.map((task) => task.ticket)).toEqual([KEY]);
  await pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId, unqueue: true });
  const { revision } = conn.prepare('SELECT revision FROM slices WHERE id = ?').get(sliceId) as { revision: number };
  const { milestoneId } = await pipeline.handlers['roadmap.promote']({ sliceId, revision });
  expect(linkForRequest(conn, 'q1')).toMatchObject({ id: link.id, kind: 'plan', sliceId: null, milestoneId, remoteId: 'item-1', requestDigest: link.requestDigest });
  // the link's own change re-reads the plan it now belongs to and the quick list it left
  expect(plans.update(emptyPlan, linkChanged).milestones).toMatchObject([{ milestoneId, ticket: KEY }]);
  expect(quicks.update(listed, linkChanged).tasks).toEqual([]);
});

test('the work procedures browse, read, edit, start and answer every source refusal as a fault', async () => {
  const { conn, pipeline } = subject();
  const local = new LocalWorkSource(conn, () => 5);
  const readOnly: WorkSourceAdapter = { capabilities: { edit: false }, list: (input) => local.list(input), read: (key) => local.read(key) };
  const bound = (integrationKey: string) => ({ areaBinding: () => ({ integrationKey, connectionId: null, source: 'saved' as const }) });
  const factories = { local: () => local, readOnly: () => readOnly };
  const paired: string[] = [];
  const pairing = { start: async (sessionId: string) => { paired.push(sessionId); return undefined as never; } };
  const starter = new WorkStarter(conn, pipeline, () => null, () => 5, pairing);
  const handlers = (key: string) => workHandlers(new WorkService(bound(key), factories), starter);
  const { 'work.get': get, 'work.act': act } = handlers('local');
  const getOut = async (input: Parameters<typeof get>[0], h = get) => RPC_CATALOG['work.get'].output.parse(await h(input));
  const actOut = async (input: Parameters<typeof act>[0], h = act) => RPC_CATALOG['work.act'].output.parse(await h(input));

  const made = await actOut({ op: 'create', title: 'Second', body: 'Why' });
  if (made.op !== 'saved') throw new Error('not saved');
  const first = await getOut({ op: 'list', limit: 1 });
  expect(first).toMatchObject({ op: 'list', canEdit: true, rows: [{}] });
  if (first.op !== 'list' || first.next === null) throw new Error('no second page');
  expect(await getOut({ op: 'list', cursor: first.next })).toMatchObject({ rows: [{}], next: null });
  expect(await getOut({ op: 'read', key: KEY })).toMatchObject({ op: 'read', detail: { row: { title: 'Item' }, rev: '1' } });
  expect(await actOut({ op: 'edit', key: KEY, title: 'Renamed', body: '', rev: '1' })).toMatchObject({ op: 'saved', detail: { row: { title: 'Renamed' } } });
  expect(await actOut({ op: 'edit', key: KEY, title: 'Stale', body: '', rev: '1' })).toMatchObject({ op: 'fault', fault: { code: 'conflict' } });

  const ro = handlers('readOnly');
  expect(await getOut({ op: 'list' }, ro['work.get'])).toMatchObject({ op: 'list', canEdit: false });
  expect(await actOut({ op: 'create', title: 'x' }, ro['work.act'])).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });
  expect(await getOut({ op: 'list' }, handlers('unbound')['work.get'])).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });

  const missing = { ...KEY, remoteId: 'gone' };
  expect(await actOut({ op: 'quick', key: missing, requestId: 'q-missing', intent: 'Fix it' })).toMatchObject({ op: 'fault', fault: { code: 'not_found' } });
  expect(await actOut({ op: 'quick', key: KEY, requestId: 'q1', intent: 'Fix it' })).toMatchObject({ op: 'started', started: { kind: 'quick', repeated: false } });
  expect(await actOut({ op: 'plan', key: made.detail.row.key, requestId: 'p1', milestoneTitle: 'Rework', slices: [slice('a')] }))
    .toMatchObject({ op: 'started', started: { kind: 'plan', sliceId: null, repeated: false } });
  await expect(act({ op: 'quick', key: KEY, requestId: 'q2', intent: 'Fix it', previewDigest: 'stale' })).rejects.toThrow('changed since you previewed');
  await expect(act({ op: 'pair', key: KEY, requestId: 'pair1', sessionId: '33333333-3333-4333-8333-333333333333' as SessionId, previewDigest: 'stale' })).rejects.toThrow('changed since you previewed');
  expect(paired).toEqual([]);
});
