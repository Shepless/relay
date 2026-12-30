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
  { projectId: 'p1', item: item({ kind: 'playbook', entityId: 'c', title: 'Audit', badge: 'Failed run', canDismiss: true, alertKey: 'highFailedRun', actions: [{ verb: 'retry', label: 'Run again' }] }) },
  { projectId: 'p1', host: true, item: item({ kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1', title: 'Checks failed on pull request #7', badge: 'GitHub checks failed', canDismiss: true, canSnooze: false, alertKey: 'highGithubCi', actions: [{ verb: 'open', label: 'Fix' }] }) },
  { projectId: null, project: 'Host', item: item({ kind: 'sign_in', entityId: 'claude', title: 'Expired', badge: 'Sign-in expired', alertKey: 'highSignIn', actions: [{ verb: 'sign_in', label: 'Sign in' }] }) },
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
  expect(buttons('Audit')).toEqual(['Run again', SNOOZE, 'Dismiss']);
  // a GitHub alert may be dismissed, never snoozed
  expect(buttons('Checks failed on pull request #7')).toEqual(['Fix', 'Dismiss']);
  expect(card('Build one')!.textContent).toContain('Held build');
  expect(card('Build one')!.querySelector('p')!.textContent).toBe('On hold');
  expect(document.querySelectorAll('[aria-label="Unread"]')).toHaveLength(4);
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

test('each button does what it declares, a host item is triaged by the server (a GitHub alert dismissed with Undo), and a refusal brings the card back', async () => {
  const wire = renderOnWire(<List />);
  await press('Build one', 'Try again');
  expect(wire.calls('pipeline.retry')).toEqual([{ target: 'slice', sliceId: SLICE }]);
  expect(card('Build one')).toBeUndefined();
  await wire.fail('pipeline.retry', 'It moved on');
  expect(card('Build one')).toBeDefined();

  await press('Audit', 'Dismiss');
  expect(wire.calls('chat.inbox')).toEqual([{ op: 'archive', kind: 'playbook', entityId: 'c', occurrence: '1' }]);
  expect(card('Audit')).toBeUndefined();

  await press('Checks failed on pull request #7', 'Dismiss');
  expect(wire.calls('global.inbox.triage')).toEqual([{ op: 'dismiss', kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1' }]);
  expect(wire.calls('chat.inbox')).toHaveLength(1);
  expect(card('Checks failed on pull request #7')).toBeUndefined();
  await wire.answer('global.inbox.triage', { ok: true });
  await act(async () => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('global.inbox.triage').at(-1)).toEqual({ op: 'undismiss', kind: 'github_ci', entityId: 'p1#7', occurrence: 'h1|lint#1' });
  expect(card('Checks failed on pull request #7')).toBeDefined();

  await press('Expired', 'Sign in');
  expect(window.location.hash).toContain('settings=subscriptions');
  await press('Expired', SNOOZE);
  expect(wire.calls('global.inbox.triage')).toMatchObject([{ op: 'dismiss' }, { op: 'undismiss' }, { op: 'snooze', kind: 'sign_in', entityId: 'claude', occurrence: '1' }]);
  expect(card('Expired')).toBeUndefined();
});
