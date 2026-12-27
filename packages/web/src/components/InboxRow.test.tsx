// @vitest-environment jsdom
import type { InboxItem } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { useInboxActions } from './inbox-actions';
import { InboxRow, type InboxRowData } from './InboxRow';

const SLICE = '11111111-1111-4111-8111-111111111111';
const item = (over: Partial<InboxItem>): InboxItem => ({
  kind: 'slice', entityId: 'a', occurrence: '1', title: 'Build one', subtitle: 'On hold', occurredAt: 1, readAt: null,
  priority: 'high', badge: 'Held build', canDismiss: false, canSnooze: true, alertKey: 'highHeldBuild', actions: [{ verb: 'open', label: 'Open build' }], ...over,
});
const ROWS: readonly InboxRowData[] = [
  { projectId: 'p1', item: item({ sliceId: SLICE as NonNullable<InboxItem['sliceId']>, actions: [{ verb: 'retry', label: 'Try again' }, { verb: 'open', label: 'Open build' }] }) },
  { projectId: 'p1', item: item({ kind: 'checks', entityId: 'c', title: 'Checks', priority: 'normal', badge: 'Check Health', canDismiss: true, alertKey: 'normalCheckHealth', actions: [{ verb: 'fix_checks', label: 'Fix it' }, { verb: 'ask_checks', label: 'Ask Lead' }] }) },
  { projectId: null, project: 'Host', item: item({ kind: 'host_update', entityId: 'relay', title: 'Update', priority: 'low', badge: 'Host update', canDismiss: true, alertKey: 'normalHostUpdate', actions: [{ verb: 'update', label: 'Update' }] }) },
];

function List() {
  const actions = useInboxActions();
  return <>{ROWS.map((row) => <InboxRow key={row.item.entityId} row={row} actions={actions} />)}</>;
}

const card = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="listitem"]')).find((each) => each.querySelector('h4')?.textContent === title);
const buttons = (title: string) => Array.from(card(title)!.querySelectorAll('button'), (each) => each.getAttribute('aria-label') ?? each.textContent);
const press = (title: string, label: string) => act(async () => {
  Array.from(card(title)!.querySelectorAll('button')).find((each) => (each.getAttribute('aria-label') ?? each.textContent) === label)!.click();
});
const SNOOZE = 'Snooze until tomorrow 9:00 AM';

afterEach(() => {
  unmountPages();
  window.location.hash = '';
});

test('every waiting item is a card with its reason and its buttons, and a live blocker is never offered Dismiss', () => {
  renderOnWire(<List />);
  expect(buttons('Build one')).toEqual(['Try again', 'Open build', SNOOZE]);
  expect(buttons('Checks')).toEqual(['Fix it', 'Ask Lead', SNOOZE, 'Dismiss']);
  expect(card('Build one')!.textContent).toContain('Held build');
  expect(card('Build one')!.querySelector('p')!.textContent).toBe('On hold');
  expect(document.querySelectorAll('[aria-label="Unread"]')).toHaveLength(3);
});

test('a snoozed row says when it is back, opens on press and can be brought back now', () => {
  const held = item({ title: 'Later', sliceId: SLICE as NonNullable<InboxItem['sliceId']> });
  function Snoozed() {
    return <InboxRow row={{ projectId: 'p1', item: held }} actions={useInboxActions()} state={{ view: 'snoozed', until: 1 }} />;
  }
  const wire = renderOnWire(<Snoozed />);
  expect(buttons('Later')).toEqual(['Open: Later', 'Bring back now']);
  expect(card('Later')!.querySelector('p')!.textContent).toMatch(/^Back /);
  act(() => card('Later')!.querySelector('button')!.click());
  expect(window.location.hash).toContain(`slice=${SLICE}`);
  act(() => card('Later')!.querySelectorAll('button')[1]!.click());
  expect(wire.calls('chat.inbox')).toMatchObject([{ op: 'unsnooze', entityId: 'a' }]);
});

test('each button does what it declares, a host item is triaged by the server, and a refusal brings the card back', async () => {
  const wire = renderOnWire(<List />);
  await press('Build one', 'Try again');
  expect(wire.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  expect(card('Build one')).toBeUndefined();
  await wire.fail('pipeline.retry', 'It moved on');
  expect(card('Build one')).toBeDefined();

  await press('Checks', 'Fix it');
  expect(wire.calls('chat.inbox')).toEqual([{ op: 'fixChecks' }]);
  expect(card('Checks')).toBeUndefined();

  await press('Update', 'Update');
  expect(window.location.hash).toContain('settings=server.updates');
  await press('Update', 'Dismiss');
  expect(wire.calls('global.inbox.triage')).toEqual([{ op: 'archive', kind: 'host_update', entityId: 'relay', occurrence: '1' }]);
  expect(card('Update')).toBeUndefined();
});
