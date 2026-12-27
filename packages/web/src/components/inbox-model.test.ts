import type { InboxItem } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { byPriority, inboxHref, tomorrow9am } from './inbox-model';

const NOW = new Date(2026, 11, 31, 23, 30).getTime();
const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Inbox', occurredAt: NOW - 1000, readAt: null,
  priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, actions: [{ verb: 'open', label: 'Open work' }], alertKey: 'lowQuickTask', ...over,
});

test('tomorrow 9:00 AM is the next local calendar day, across a month and year end and just after midnight', () => {
  expect(tomorrow9am(NOW)).toBe(new Date(2027, 0, 1, 9).getTime());
  expect(tomorrow9am(new Date(2026, 2, 3, 0, 5).getTime())).toBe(new Date(2026, 2, 4, 9).getTime());
});

test('each item opens where it is dealt with', () => {
  const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
  expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
  expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
  expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
  expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
  expect(href({ kind: 'trigger', runId: 'run1' as never })).toBe('#/p/p1/triggers?trigger=x&run=run1');
});

test('rows group by priority, newest first within one', () => {
  const groups = byPriority([
    item('done'),
    item('reply', { priority: 'normal' }),
    item('older', { priority: 'high', occurredAt: NOW - 5000 }),
    item('ask', { priority: 'high' }),
    item('land', { priority: 'high', occurredAt: NOW - 2000 }),
  ], (each) => each);
  expect(Object.values(groups).map((rows) => rows.map((each) => each.entityId))).toEqual([['ask', 'land', 'older'], ['reply'], ['done']]);
});
