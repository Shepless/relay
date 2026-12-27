// @vitest-environment jsdom
import type { InboxItem } from '@relay-v3/contract';
import { act, useState, type ComponentProps } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useInboxActions } from './inbox-actions';
import { InboxPanel } from './InboxPanel';

const SESSION = '00000000-0000-4000-8000-000000000001' as NonNullable<InboxItem['sessionId']>;
const item = (entityId: string, over: Partial<InboxItem> = {}): InboxItem => ({
  kind: 'report', entityId, occurrence: '1', title: entityId, subtitle: 'Lead', occurredAt: 1, readAt: null,
  priority: 'normal', badge: 'Report ready', canDismiss: true, canSnooze: true, alertKey: 'highFailedRun', actions: [{ verb: 'open', label: 'Open' }], ...over,
});
const ASK = item('7', { kind: 'question', title: 'Any day?', priority: 'high', badge: 'Question', alertKey: 'highQuestion', canDismiss: false, sessionId: SESSION, actions: [{ verb: 'answer', label: 'Answer', cardId: 7 }] });
const NOTE = item('Weekly', { badge: 'Reminder', alertKey: 'highReminder' });
const ROWS = [NOTE, ASK].map((each) => ({ projectId: 'p1', item: each }));

type Lists = Pick<ComponentProps<typeof InboxPanel>, 'rows' | 'snoozed'>;
/** Lists what the server reports next. */
let report: (lists: Lists) => void;
function Panel() {
  const [lists, setLists] = useState<Lists>({ rows: ROWS, snoozed: [] });
  report = setLists;
  return <InboxPanel {...lists} actions={useInboxActions()} />;
}

const all = () => Array.from(document.querySelectorAll('button'));
const press = (label: string) => act(async () => all().find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)!.click());
const tabs = () => Array.from(document.querySelectorAll('[aria-label="Show"] button'), (each) => each.textContent);
const titles = () => Array.from(document.querySelectorAll('h4'), (each) => each.textContent);
const bar = (label: string) => Array.from(document.querySelectorAll('section')).find((each) => each.getAttribute('aria-label') === label)!.querySelector<HTMLButtonElement>('[aria-expanded]')!;
const toggle = (label: string) => act(async () => bar(label).click());
const sections = () => Array.from(document.querySelectorAll('section'), (each) => [each.getAttribute('aria-label'), bar(each.getAttribute('aria-label')!).getAttribute('aria-expanded')]);

afterEach(unmountPages);

test('what waits is grouped by type under Needs you and Snoozed, with no Done, Clear all or empty group', async () => {
  const held = item('Held', { badge: 'Held build', alertKey: 'highHeldBuild' });
  function Grouped() {
    return <InboxPanel rows={[...ROWS, { projectId: 'p1', item: held }]} snoozed={[]} uncarried={60} actions={useInboxActions()} />;
  }
  renderOnWire(<Grouped />);
  expect(tabs()).toEqual(['Needs you63', 'Snoozed']);
  expect(sections()).toEqual([['Decisions & approvals', 'true'], ['Blocked work', 'true'], ['Reminders', 'true']]);
  for (const [label, icon] of [['Decisions & approvals', 'message-circle-question'], ['Blocked work', 'triangle-alert'], ['Reminders', 'pin']] as const) {
    expect(bar(label).querySelector(`svg.lucide-${icon}`), label).not.toBeNull();
  }
  expect(titles()).toEqual(['Any day?', 'Held', 'Weekly']);
  expect(document.body.textContent).not.toContain('Clear all');
  await toggle('Blocked work');
  expect(titles()).toEqual(['Any day?', 'Weekly']);
});

test('what is snoozed, dismissed or answered moves at once with live counts, and Undo brings it back', async () => {
  const wire = renderOnWire(<Panel />);
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);

  await press('Dismiss');
  expect(tabs()).toEqual(['Needs you1', 'Snoozed']);
  await wire.answer('chat.inbox', {});
  await act(async () => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('chat.inbox').at(-1)).toMatchObject({ op: 'unarchive', entityId: 'Weekly' });
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);

  await act(async () => all().filter((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')[1]!.click());
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);

  await press('Answer');
  const card = { kind: 'question', id: 7, ordinal: 1, turnId: 1, at: 1, streaming: false, title: 'Any day?', questionKind: 'approval', state: 'open', options: [{ id: 'y', label: 'Yes' }], answer: null };
  await wire.answer('chat.transcript', { items: [card], turnMeta: [], queued: [], more: false, hasMoreBefore: false, hasMoreAfter: false, oldestOrdinal: 1, newestOrdinal: 1 });
  await press('Yes');
  await wire.answer('chat.send', { ok: true });
  expect(tabs()).toEqual(['Needs you', 'Snoozed1']);
  expect(document.body.textContent).toContain('All caught up');
});

test('a snoozed item is back under Needs you once the server lists the same occurrence again', async () => {
  renderOnWire(<Panel />);
  await act(async () => all().filter((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')[1]!.click());
  await act(async () => report({ rows: [...ROWS], snoozed: [] })); // an unrelated change, reported before the snooze
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);
  await act(async () => report({ rows: [ROWS[1]!], snoozed: [{ ...ROWS[0]!, until: 2 }] }));
  expect(tabs()).toEqual(['Needs you1', 'Snoozed1']);
  await act(async () => report({ rows: ROWS, snoozed: [] }));
  expect(tabs()).toEqual(['Needs you2', 'Snoozed']);
  expect(titles()).toEqual(['Any day?', 'Weekly']);
});
