import type { InboxItem } from '@relay-v3/contract';
import { describe, expect, test } from 'vitest';
import { activitySections, inboxHref, needsOf, parseDealt, rememberDealt, standingDealt, tomorrow9am, type Dealt } from './inbox-model';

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
      item('quick', { subtitle: 'Quick task' }),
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
      { label: 'Today', entries: ['Inbox: 2 builds finished [a,b]', 'quick', 'pr'] },
      { label: 'Earlier', entries: ['old'] },
    ]);
  });

  test('each item opens where it is dealt with', () => {
    const href = (over: Partial<InboxItem>) => inboxHref('p1', item('x', over));
    expect(href({ kind: 'question', sessionId: 'c1' as never, sliceId: 's1' as never })).toBe('#/p/p1/lead?chat=c1');
    expect(href({ sliceId: 's1' as never })).toBe('#/p/p1/work?slice=s1');
    expect(href({ kind: 'release', releaseId: 'r1' })).toBe('#/p/p1/releases?release=r1');
    expect(href({ kind: 'train' })).toBe('#/p/p1/releases');
    expect(href({ kind: 'trigger', runId: 'run1' as never })).toBe('#/p/p1/triggers?trigger=x&run=run1');
  });
});

test('Done and Snoozed keep one entry an item until it is listed again or its snooze ends, and unreadable storage is empty', () => {
  const done: Dealt = { item: item('a'), how: 'done', at: NOW };
  const snoozed: Dealt = { item: item('b'), how: 'snoozed', at: NOW, until: tomorrow9am(NOW) };
  const list = rememberDealt(rememberDealt([done], snoozed), done);
  expect(list).toEqual([done, snoozed]);
  expect(standingDealt(list, [], NOW)).toEqual([done, snoozed]);
  expect(standingDealt(list, [item('a')], tomorrow9am(NOW))).toEqual([]);
  expect(standingDealt(list, [item('a', { occurrence: '2' })], NOW)).toEqual([done, snoozed]);
  expect(parseDealt(JSON.stringify(list))).toEqual(list);
  expect([parseDealt('{'), parseDealt(null), parseDealt('[{"how":"done"}]')]).toEqual([[], [], []]);
});
