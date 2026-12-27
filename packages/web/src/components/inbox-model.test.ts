import type { InboxCursor, InboxItem } from '@relay-v3/contract';
import { describe, expect, test } from 'vitest';
import { activitySections, byPriority, inboxHref, needsOf, olderOf, tomorrow9am } from './inbox-model';

const NOW = new Date(2026, 11, 31, 23, 30).getTime();
const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'completion', entityId, occurrence: '1', bucket: 'activity', title: entityId, subtitle: 'Inbox', occurredAt: NOW - 1000, readAt: null, ...over,
});

test('tomorrow 9:00 AM is the next local calendar day, across a month and year end and just after midnight', () => {
  expect(tomorrow9am(NOW)).toBe(new Date(2027, 0, 1, 9).getTime());
  expect(tomorrow9am(new Date(2026, 2, 3, 0, 5).getTime())).toBe(new Date(2026, 2, 4, 9).getTime());
});

describe('project Inbox filters', () => {
  test('Needs you holds what waits on the owner, ready releases included; Activity groups only routine finishes by day and milestone', () => {
    const items = [
      item('ask', { kind: 'question', bucket: 'needs_you' }),
      item('ship', { kind: 'release', bucket: 'ready_to_land' }),
      item('a'),
      item('quick', { subtitle: 'Quick task · Waiting to merge' }),
      item('quick2', { subtitle: 'Quick task · Waiting to merge' }),
      item('pr', { subtitle: 'Inbox · Pull request open' }),
      item('b', { occurredAt: NOW - 2000 }),
      item('old', { occurredAt: NOW - 3 * 86_400_000 }),
    ];
    expect(needsOf(items).map((each) => each.entityId)).toEqual(['ask', 'ship']);
    const sections = activitySections(items, NOW).map((section) => ({
      label: section.label,
      entries: section.entries.map((entry) => (entry.type === 'group' ? `${entry.title} [${entry.items.map((each) => each.entityId).join()}]` : entry.item.entityId)),
    }));
    expect(sections).toEqual([
      { label: 'Today', entries: ['Inbox: 2 builds finished [a,b]', 'quick', 'quick2', 'pr'] },
      { label: 'Earlier', entries: ['old'] },
    ]);
  });

  test('each item opens where it is dealt with', () => {
    const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
    expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
    expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
    expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
    expect(href({ kind: 'release' })).toBe('#/p/p1/releases');
    expect(href({ kind: 'trigger', runId: 'run1' as never })).toBe('#/p/p1/triggers?trigger=x&run=run1');
  });
});

test('only the tab a source lists under carries on from it', () => {
  const more: InboxCursor[] = [{ source: 'completion', at: 1, id: 'a' }, { source: 'question', at: 1, id: '7' }];
  expect(olderOf(more, 'needs')).toEqual([more[1]]);
  expect(olderOf(more, 'activity')).toEqual([more[0]]);
});

test('rows group by priority, newest first within one; a source still filing only a bucket is placed by it', () => {
  const groups = byPriority([
    item('done'),
    item('reply', { priority: 'normal' }),
    item('older', { priority: 'high', occurredAt: NOW - 5000 }),
    item('ask', { bucket: 'needs_you' }),
    item('land', { bucket: 'ready_to_land', occurredAt: NOW - 2000 }),
  ], (each) => each);
  expect(Object.values(groups).map((rows) => rows.map((each) => each.entityId))).toEqual([['ask', 'land', 'older'], ['reply'], ['done']]);
});
