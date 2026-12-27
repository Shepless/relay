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
  priority: 'normal', badge: 'Report ready', canDismiss: true, canSnooze: true, alertKey: 'normalReport', actions: [{ verb: 'open', label: 'Open' }], ...over,
});
const ASK = item('7', { kind: 'question', title: 'Any day?', priority: 'high', canDismiss: false, sessionId: SESSION, actions: [{ verb: 'answer', label: 'Answer', cardId: 7 }] });
const ROWS = [item('Weekly'), ASK].map((each) => ({ projectId: 'p1', item: each }));

type Lists = Pick<ComponentProps<typeof InboxPanel>, 'rows' | 'snoozed'>;
/** Lists what the server reports next. */
let report: (lists: Lists) => void;
function Panel() {
  const [lists, setLists] = useState<Lists>({ rows: ROWS, snoozed: [] });
  report = setLists;
  return <InboxPanel {...lists} done={[]} actions={useInboxActions()} />;
}

const all = () => Array.from(document.querySelectorAll('button'));
const press = (label: string) => act(async () => all().find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)!.click());
const tabs = () => Array.from(document.querySelectorAll('[aria-label="Show"] button'), (each) => each.textContent);
const titles = () => Array.from(document.querySelectorAll('h4'), (each) => each.textContent);
const bar = (label: string) => document.querySelector<HTMLButtonElement>(`section[aria-label="${label}"] [aria-expanded]`)!;
const toggle = (label: string) => act(async () => bar(label).click());

afterEach(unmountPages);

test('what is snoozed, dismissed or answered moves at once with live counts, and Undo brings it back', async () => {
  const wire = renderOnWire(<Panel />);
  expect(tabs()).toEqual(['To do2', 'Snoozed', 'Done']);
  // High first, and alone open
  expect(Array.from(document.querySelectorAll('section'), (each) => [each.getAttribute('aria-label'), bar(each.getAttribute('aria-label')!).getAttribute('aria-expanded')]))
    .toEqual([['High', 'true'], ['Normal', 'false']]);
  expect(titles()).toEqual(['Any day?']);
  await toggle('High');
  expect(titles()).toEqual([]);
  await toggle('High');
  await toggle('Normal');
  expect(titles()).toEqual(['Any day?', 'Weekly']);

  await press('Dismiss');
  expect(tabs()).toEqual(['To do1', 'Snoozed', 'Done1']);
  await wire.answer('chat.inbox', {});
  await act(async () => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('chat.inbox').at(-1)).toMatchObject({ op: 'unarchive', entityId: 'Weekly' });
  expect(tabs()).toEqual(['To do2', 'Snoozed', 'Done']);

  await act(async () => all().filter((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')[1]!.click());
  expect(tabs()).toEqual(['To do1', 'Snoozed1', 'Done']);

  await press('Answer');
  const card = { kind: 'question', id: 7, ordinal: 1, turnId: 1, at: 1, streaming: false, title: 'Any day?', questionKind: 'approval', state: 'open', options: [{ id: 'y', label: 'Yes' }], answer: null };
  await wire.answer('chat.transcript', { items: [card], turnMeta: [], queued: [], more: false, hasMoreBefore: false, hasMoreAfter: false, oldestOrdinal: 1, newestOrdinal: 1 });
  await press('Yes');
  await wire.answer('chat.send', { ok: true });
  expect(tabs()).toEqual(['To do', 'Snoozed1', 'Done1']);
  expect(document.body.textContent).toContain('All caught up');
  await press('Done1');
  expect(document.body.textContent).toContain('You answered');
});

test('a snoozed item is back in To do once the server lists the same occurrence again', async () => {
  renderOnWire(<Panel />);
  await toggle('Normal');
  await act(async () => all().find((each) => each.getAttribute('aria-label') === 'Snooze until tomorrow 9:00 AM')!.click());
  await act(async () => report({ rows: [...ROWS], snoozed: [] })); // an unrelated change, reported before the snooze
  expect(tabs()).toEqual(['To do1', 'Snoozed1', 'Done']);
  await act(async () => report({ rows: [ROWS[0]!], snoozed: [{ ...ROWS[1]!, until: 2 }] }));
  expect(tabs()).toEqual(['To do1', 'Snoozed1', 'Done']);
  await act(async () => report({ rows: ROWS, snoozed: [] }));
  expect(tabs()).toEqual(['To do2', 'Snoozed', 'Done']);
  expect(titles()).toEqual(['Any day?', 'Weekly']);
});

test('counts past what is carried decrement by one, a capped Done shows a plus, and only Normal and Low clear at once', async () => {
  const cleared: string[] = [];
  function Capped() {
    return <InboxPanel rows={[...ROWS, { projectId: 'p1', item: item('Tidy', { priority: 'low' }) }]} snoozed={[]} done={[{ projectId: 'p1', item: item('Old'), at: 1, how: 'done' }]} doneHasMore
      totals={{ high: 1, normal: 60, low: 1 }} onClearPriority={(priority) => cleared.push(priority)} actions={useInboxActions()} />;
  }
  renderOnWire(<Capped />);
  for (const [label, icon] of [['High', 'arrow-up'], ['Normal', 'arrow-right'], ['Low', 'arrow-down']] as const) {
    expect(bar(label).querySelector(`svg.lucide-${icon}`), label).not.toBeNull();
    expect(bar(label).closest('h3')!.textContent).toBe(bar(label).textContent); // Clear all is no part of the heading
  }
  expect(tabs()).toEqual(['To do62', 'Snoozed', 'Done1+']);
  expect(all().filter((each) => each.textContent === 'Clear all').map((each) => each.getAttribute('aria-label'))).toEqual(['Clear all Normal', 'Clear all Low']);
  await press('Clear all Normal');
  expect(cleared).toEqual(['normal']);
  expect(bar('Normal').getAttribute('aria-expanded')).toBe('false'); // clearing leaves the group shut
  await toggle('Normal');
  await press('Dismiss');
  expect(tabs()).toEqual(['To do61', 'Snoozed', 'Done1+']);
  expect(bar('Normal').textContent).toBe('Normal59');
});
