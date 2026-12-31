import type { InboxItem } from '@relay-v3/contract';
import { PARITY_HOST, PARITY_LIVE } from '@relay-v3/contract/testing';
import { expect, test } from 'vitest';
import { projectPanel } from './home/global-inbox-model';
import { inboxHref, inboxType, tomorrow9am } from './inbox-model';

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
  expect(href({ kind: 'question', sessionId: 'c1' as never, ordinal: 42 })).toBe('#/p/p1/lead?chat=c1&at=42');
  expect(href({ kind: 'chat', sessionId: 'c1' as never, occurrence: '23' })).toBe('#/p/p1/lead?chat=c1&at=23');
  expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
  expect(href({ kind: 'chat', sessionId: 'c1' as never, paired: true, occurrence: '23' })).toBe('#/p/p1/work?view=worktrees&worktree=c1&at=23');
  expect(href({ kind: 'question', sessionId: 'c1' as never, paired: true })).toBe('#/p/p1/work?view=worktrees&worktree=c1');
  expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
  expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
  expect(href({ kind: 'playbook', runId: 'run1' as never })).toBe('#/p/p1/lead?run=run1');
});

test('each item falls under one type filter, pull-request alerts under PRs whatever their alert group', () => {
  const types = [
    item('remind', { alertKey: 'highReminder' }),
    item('ask', { alertKey: 'highApproval' }),
    item('held', { alertKey: 'highHeldBuild' }),
    item('ship', { alertKey: 'highRelease' }),
  ].map(inboxType);
  expect(types).toEqual(['System', 'Approvals', 'Blocked', 'Releases']);

  const panel = projectPanel('p-b', PARITY_LIVE, { projects: [], host: PARITY_HOST });
  expect(panel.rows.map(({ item }) => [item.kind, inboxType(item)]).sort()).toEqual([
    ['github_ci', 'PRs'], ['github_conflict', 'PRs'], ['github_review', 'PRs'], ['preview_down', 'System'], ['question', 'Approvals'], ['worker_join', 'Approvals'],
  ]);
  expect(panel.snoozed.map(({ item }) => item.kind)).toEqual(['slice', 'sign_in']);
});
