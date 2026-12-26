import type { GlobalInbox, InboxItem } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { globalInboxModel, headsByProject, leftOut, waitingOn } from './global-inbox-model';

const item = (entityId: string, occurredAt: number, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', bucket: 'activity', title: entityId, subtitle: 'Inbox', occurredAt, readAt: null, ...over,
});
const project = (projectId: string, needs = 0) => ({
  projectId, engine: 'cold' as const, summary: { title: projectId.toUpperCase(), active: 0, queued: 0, needs, releaseReady: 0, updatedAt: 1 },
});
const head = (projectId: string, items: InboxItem[], over: Partial<GlobalInbox['projects'][number]> = {}): GlobalInbox['projects'][number] => ({
  projectId, syncedAt: 1, stale: false, counts: { needs: 0, ready: 0, unread: 0 }, items, ...over,
});

test('rows order newest first across projects by bucket, routine finishes group per project, and what is missing or stale is said', () => {
  const inbox: GlobalInbox = {
    projects: [
      head('a', [item('old', 1, { bucket: 'needs_you' }), item('a1', 3), item('a2', 4), item('land', 2, { bucket: 'ready_to_land' })], { counts: { needs: 3, ready: 1, unread: 2 } }),
      head('b', [item('new', 9, { bucket: 'needs_you' }), item('b1', 5)], { stale: true, counts: { needs: 1, ready: 0, unread: 1 } }),
      head('gone', [item('ghost', 10, { bucket: 'needs_you' })]),
    ],
  };
  const model = globalInboxModel(inbox, [project('a'), project('b'), project('c')]);
  expect(model.needs.map((row) => [row.project, row.item.entityId, row.stale])).toEqual([['B', 'new', true], ['A', 'old', false]]);
  expect(model.ready.map((row) => row.item.entityId)).toEqual(['land']);
  expect(model.activity.map(({ projectId, entry }) => [projectId, entry.type])).toEqual([['b', 'item'], ['a', 'group']]);
  expect(model.counts).toEqual({ needs: 4, ready: 1, activity: 3 });
  expect(model.stale).toEqual(['B']);
  expect(model.unreported).toBe(1);
});

test('each filter says only what its own section leaves out of a full head', () => {
  const questions = Array.from({ length: 50 }, (_, n) => item(`q${n}`, n, { bucket: 'needs_you' }));
  const left = (needs: number, ready: number) => {
    const model = globalInboxModel({ projects: [head('a', questions, { counts: { needs, ready, unread: 0 } })] }, [project('a')]);
    return (['all', 'needs', 'ready', 'activity'] as const).map((filter) => leftOut(model, filter).map(({ count }) => count));
  };
  expect(left(50, 1)).toEqual([[1], [], [1], []]);
  expect(left(51, 0)).toEqual([[1], [1], [], []]);
  expect(left(53, 2)).toEqual([[5], [3], [2], []]);
});

test('a card counts what the reported head counts, and the summary until there is one', () => {
  const inbox: GlobalInbox = { projects: [head('a', [], { counts: { needs: 3, ready: 0, unread: 0 } }), head('b', [], { syncedAt: null, stale: true })] };
  expect([project('a', 1), project('b', 2), project('c', 5)].map((each) => waitingOn(each, headsByProject(inbox).get(each.projectId)))).toEqual([3, 2, 5]);
});
