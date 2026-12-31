import type { InboxItem } from '@relay-v3/contract';
import { PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { projectPanel } from './home/global-inbox-model';
import { byGroup, inboxHref, tomorrow9am } from './inbox-model';

const NOW = new Date(2026, 11, 31, 23, 30).getTime();
const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt: NOW - 1000, readAt: null,
  priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'highFailedRun', ...over,
});

test('tomorrow 9:00 AM is the next local calendar day, across a month and year end and just after midnight', () => {
  expect(tomorrow9am(NOW)).toBe(new Date(2027, 0, 1, 9).getTime());
  expect(tomorrow9am(new Date(2026, 2, 3, 0, 5).getTime())).toBe(new Date(2026, 2, 4, 9).getTime());
});

test('each item opens where it is dealt with', () => {
  const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
  expect(href({ kind: 'baseline', entityId: 'main', alertKey: 'highBaselineFailed' })).toBe('#/p/p1/work?panel=checks');
  expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
  expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
  expect(href({ kind: 'chat', sessionId: 'c1' as never, paired: true })).toBe('#/p/p1/work?view=worktrees&worktree=c1');
  expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
  expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
  expect(href({ kind: 'playbook', runId: 'run1' as never })).toBe('#/p/p1/lead');
});

test('rows group by type in the fixed order, the most urgent and newest first within one, with no empty group', () => {
  const groups = byGroup([
    item('remind', { alertKey: 'highReminder', priority: 'high' }),
    item('older', { alertKey: 'highQuestion', priority: 'high', occurredAt: NOW - 5000 }),
    item('held', { alertKey: 'highHeldBuild', priority: 'high' }),
    item('ask', { alertKey: 'highApproval', priority: 'high' }),
  ], (each) => each);
  expect(groups.map(({ group, rows }) => [group, rows.map((each) => each.entityId)]))
    .toEqual([['decisions', ['ask', 'older']], ['blocked', ['held']], ['reminders', ['remind']]]);

  const panel = projectPanel('p-b', PARITY_LIVE, { projects: [], host: PARITY_HOST });
  expect(byGroup(panel.rows, ({ item }) => item).map(({ group, rows }) => [group, rows.map(({ item }) => item.kind)]))
    .toEqual([['decisions', ['github_review', 'question', 'worker_join']], ['blocked', ['github_ci', 'github_conflict']], ['system', ['preview_down']]]);
  expect(panel.snoozed.map(({ item }) => item.kind)).toEqual(['slice', 'sign_in']);
});
