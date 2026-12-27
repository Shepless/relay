import type { GlobalInbox, InboxItem } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { highBadge, homeInbox, type HomeScope } from './global-inbox-model';

const item = (entityId: string, occurredAt: number, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', bucket: 'activity', title: entityId, subtitle: 'Inbox', occurredAt, readAt: null, ...over,
});
const project = (projectId: string) => ({
  projectId, engine: 'cold' as const, summary: { title: projectId.toUpperCase(), active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 },
});
const head = (projectId: string, items: InboxItem[], over: Partial<GlobalInbox['projects'][number]> = {}): GlobalInbox['projects'][number] => ({
  projectId, syncedAt: 1, stale: false, counts: { needs: 0, ready: 0, unread: 0 }, items, ...over,
});

test('a full head says how many it leaves out, and what is missing or stale is said', () => {
  const questions = Array.from({ length: 50 }, (_, n) => item(`q${n}`, n, { bucket: 'needs_you' }));
  const inbox: GlobalInbox = {
    projects: [
      head('a', questions, { counts: { needs: 53, ready: 2, unread: 0, high: 51 } }),
      head('b', [], { stale: true }),
      head('gone', [item('ghost', 10, { bucket: 'needs_you' })]),
    ],
  };
  const model = homeInbox(inbox, [project('a'), project('b'), project('c')]);
  expect(model.rows).toHaveLength(50);
  expect(model.more).toEqual([{ projectId: 'a', project: 'A', count: 5 }]);
  expect(model.stale).toEqual(['B']);
  expect(model.unreported).toBe(1);
});

test('each pill narrows rows and counts alike, and a host alert counts once, under the project it names or the Host', () => {
  const high = (entityId: string, at = 1) => item(entityId, at, { priority: 'high' });
  const inbox: GlobalInbox = {
    host: { items: [{ item: high('sign-in', 9) }, { projectId: 'a', item: high('preview', 8) }, { projectId: 'gone', item: high('ghost') }], snoozed: [], done: [] },
    projects: [
      // the head carries fewer High items than the engine counted
      head('a', [high('ask'), item('reply', 2, { priority: 'normal' })], { counts: { needs: 0, ready: 0, unread: 0, high: 5 } }),
      head('b', [high('held'), item('shipped', 3, { priority: 'low' })]),
    ],
  };
  const projects = [project('a'), project('b')];
  const shown = (scope?: HomeScope) => {
    const { rows } = homeInbox(inbox, projects, scope);
    return [rows.map((row) => `${row.project}:${row.item.entityId}${row.host ? '*' : ''}`).sort(), highBadge(inbox, projects, scope)];
  };
  expect(shown()).toEqual([['A:ask', 'A:preview*', 'A:reply', 'B:held', 'B:shipped', 'Host:sign-in*'], 7]);
  expect(shown({ projectId: 'a' })).toEqual([['A:ask', 'A:preview*', 'A:reply'], 5]);
  expect(shown('host')).toEqual([['Host:sign-in*'], 1]);
});
