import { inboxDestination, type GlobalInbox, type InboxItem } from '@relay-v3/contract';
import { PARITY_DECISIONS, PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { highBadge, homeInbox, projectPanel, type HomeScope } from './global-inbox-model';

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
    const { rows, high } = homeInbox(inbox, projects, scope);
    return [rows.map((row) => `${row.project}:${row.item.entityId}${row.host ? '*' : ''}`).sort(), high];
  };
  expect(shown()).toEqual([['A:ask', 'A:preview*', 'A:reply', 'B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 8]);
  expect(shown({ projectId: 'a' })).toEqual([['A:ask', 'A:preview*', 'A:reply', 'Host:sign-in*'], 6]);
  expect(shown('host')).toEqual([['Host:sign-in*'], 1]);
  expect(shown({ projectId: 'b' })).toEqual([['B:b#7*', 'B:held', 'B:shipped', 'Host:sign-in*'], 3]);
  expect(projects.map(({ projectId }) => highBadge(inbox, projects, { projectId }))).toEqual([5, 2]);
  // the preview is listed, so it is not among what is left out
  expect(homeInbox(inbox, projects).more).toEqual([{ projectId: 'a', project: 'A', count: 3 }]);

  const global = { projects: [head('p1', [high('stale')], { stale: true, counts: { high: 99 } })], host: PARITY_HOST };
  const panel = projectPanel('p1', null, global);
  expect(panel.high).toBe(4);
  const items = panel.rows.map((row) => {
    if (!('host' in row)) throw new Error('Unexpected cached project row');
    const { item, projectId, host, ...pull } = row;
    expect(host).toBe(true);
    return { ...item, projectId: projectId ?? undefined, ...pull };
  });
  const snoozed = panel.snoozed.map(({ item, projectId, until }) => ({ item: { ...item, projectId: projectId ?? undefined }, until }));
  const cleared = projectPanel('p1', { items: [], snoozed: [], more: [], counts: { high: 0, normal: 0, low: 0 } }, global);
  expect(cleared).toEqual(panel);
  const live = projectPanel('p1', PARITY_LIVE, global);
  expect(live).toEqual({
    high: 6, uncarried: 1,
    rows: [{ projectId: 'p1', item: PARITY_LIVE.items[0] }, ...panel.rows],
    snoozed: [{ projectId: 'p1', ...PARITY_LIVE.snoozed[0] }, ...panel.snoozed],
  });
  const destinations = [...items, ...snoozed.map(({ item }) => item)].map(inboxDestination);
  expect(JSON.parse(JSON.stringify({ items, snoozed, destinations }))).toEqual(PARITY_DECISIONS);
});
