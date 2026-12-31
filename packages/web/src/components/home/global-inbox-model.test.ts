import { inboxDestination, type GlobalInbox, type InboxItem } from '@relay-v3/contract';
import { PARITY_DECISIONS, PARITY_HOST } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { highBadge, homeInbox, projectFromHost, type HomeScope } from './global-inbox-model';

const item = (entityId: string, occurredAt: number, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt, readAt: null,
  priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
});
const project = (projectId: string) => ({
  projectId, engine: 'cold' as const, summary: { title: projectId.toUpperCase(), active: 0, queued: 0, releaseReady: 0, updatedAt: 1 },
});
const head = (projectId: string, items: InboxItem[], over: Partial<GlobalInbox['projects'][number]> = {}): GlobalInbox['projects'][number] => ({
  projectId, syncedAt: 1, stale: false, counts: { high: items.filter((each) => each.priority === 'high').length }, items, ...over,
});

test('a full head says how many it leaves out, and what is missing or stale is said', () => {
  const questions = Array.from({ length: 50 }, (_, n) => item(`q${n}`, n, { priority: 'high' }));
  const inbox: GlobalInbox = {
    projects: [
      head('a', questions, { counts: { high: 55 } }),
      head('b', [], { stale: true }),
      head('gone', [item('ghost', 10, { priority: 'high' })]),
    ],
  };
  const model = homeInbox(inbox, [project('a'), project('b'), project('c')]);
  expect(model.rows).toHaveLength(50);
  expect(model.more).toEqual([{ projectId: 'a', project: 'A', count: 5 }]);
  expect(model.stale).toEqual(['B']);
  expect(model.unreported).toBe(1);
});

test('each pill narrows rows and counts alike, and a host alert counts once, under the project it names or the Host, in Home and in that project\'s own Inbox', () => {
  const high = (entityId: string, at = 1) => item(entityId, at, { priority: 'high' });
  // a GitHub alert of sleeping project `b`, which the server reads without waking it
  const pr = item('b#7', 4, { kind: 'github_ci', priority: 'high', canSnooze: false, alertKey: 'highGithubCi' });
  const inbox: GlobalInbox = {
    host: { items: [{ item: high('sign-in', 9) }, { projectId: 'a', item: high('preview', 8) }, { projectId: 'gone', item: high('ghost') }, { projectId: 'b', item: pr }], snoozed: [] },
    projects: [
      // the head carries fewer High items than the engine counted
      head('a', [high('ask'), item('reply', 2, { priority: 'normal' })], { counts: { high: 5 } }),
      head('b', [high('held'), item('shipped', 3, { priority: 'low' })]),
    ],
  };
  const projects = [project('a'), project('b')];
  const shown = (scope?: HomeScope) => {
    const { rows } = homeInbox(inbox, projects, scope);
    return [rows.map((row) => `${row.project}:${row.item.entityId}${row.host ? '*' : ''}`).sort(), highBadge(inbox, projects, scope)];
  };
  expect(shown()).toEqual([['A:ask', 'A:preview*', 'A:reply', 'B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 8]);
  expect(shown({ projectId: 'a' })).toEqual([['A:ask', 'A:preview*', 'A:reply'], 5]);
  expect(shown('host')).toEqual([['Host:sign-in*'], 1]);
  expect(shown({ projectId: 'b' })).toEqual([['B:b#7*', 'B:held', 'B:shipped'], 2]);
  // the project's own Inbox takes only what its engine does not know of
  const own = projectFromHost(inbox, 'b');
  expect(own.rows.map((row) => row.item.entityId)).toEqual(['sign-in', 'b#7']);
  // the preview is listed, so it is not among what is left out
  expect(homeInbox(inbox, projects).more).toEqual([{ projectId: 'a', project: 'A', count: 3 }]);

  const panel = projectFromHost({ ...inbox, host: PARITY_HOST }, 'p1');
  const items = panel.rows.map(({ item, projectId, host, ...pull }) => {
    expect(host).toBe(true);
    return { ...item, projectId: projectId ?? undefined, ...pull };
  });
  const snoozed = panel.snoozed.map(({ item, projectId, until }) => ({ item: { ...item, projectId: projectId ?? undefined }, until }));
  const destinations = [...items, ...snoozed.map(({ item }) => item)].map(inboxDestination);
  expect(JSON.parse(JSON.stringify({ items, snoozed, destinations }))).toEqual(PARITY_DECISIONS);
});
