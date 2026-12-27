// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { TooltipProvider } from '../ui/tooltip';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ToastRegion } from '../components/relay/ToastRegion';
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider, useTransport } from '../transport/react';
import { useStore } from '../transport/store';
import { Inbox } from './Inbox';

const NOW = new Date(2026, 11, 26, 12).getTime();
const TOMORROW = new Date(2026, 11, 27, 9).getTime();
const SESSION = '00000000-0000-4000-8000-000000000001';
const ASK = { kind: 'question', entityId: '7', occurrence: '1:1', bucket: 'needs_you', title: 'Any day?', subtitle: 'Lead', occurredAt: NOW, readAt: null, sessionId: SESSION, priority: 'normal', badge: 'Question', canDismiss: true, canSnooze: true,
  alertKey: 'normalReply', actions: [{ verb: 'answer', label: 'Answer', cardId: 7 }] };
const INBOX = { items: [ASK], counts: { needs: 1, ready: 0, unread: 0 }, more: [], done: [], snoozed: [] };
const REF = { kind: 'question', entityId: '7', occurrence: '1:1' };

// an icon button's name first, then a button's text
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
  ?? Array.from(document.querySelectorAll('button')).find((each) => each.textContent === label)!;
const press = (label: string) => act(async () => button(label).click());

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  window.location.hash = '#/p/p1/inbox';
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  unmountPages();
  vi.useRealTimers();
  window.location.hash = '';
});

/** The Inbox beside the app's one toast stack, as `App` mounts them. */
function Beside() {
  const socket = useTransport();
  const toasts = useStore(socket.toasts, (all) => all);
  useEffect(() => void socket.pushToast({ tone: 'warning', title: 'High load', body: 'CPU 95%' }), [socket]);
  return <><Inbox projectId="p1" /><ToastRegion toasts={toasts} onDismiss={(id) => socket.dismissToast(id)} /></>;
}
const text = () => document.body.textContent;

test('Snooze is one tap to tomorrow 9:00 AM and Dismiss is one tap, each taken back by an Undo that shares the notifications\' stack', async () => {
  const screen = renderOnWire(<Beside />);
  expect(document.querySelector('[aria-label="Loading inbox"]')).not.toBeNull();
  await screen.show('inbox', INBOX);
  for (const [tap, op, undo, extra] of [['Snooze until tomorrow 9:00 AM', 'snooze', 'unsnooze', { until: TOMORROW }], ['Dismiss', 'archive', 'unarchive', {}]] as const) {
    await press(tap);
    expect(screen.calls('chat.inbox').at(-1)).toEqual({ op, ...REF, ...extra });
    await screen.answer('chat.inbox', { needs: [] });
    expect(button('Undo').closest('[aria-label="Notifications"]')?.textContent).toContain('High load');
    await press('Undo');
    expect(screen.calls('chat.inbox').at(-1)).toEqual({ op: undo, ...REF });
    await screen.answer('chat.inbox', { needs: [] });
    expect(button('Undo')).toBeUndefined();
  }
});

test('Done and Snoozed list what the project says, on a device that did neither, and take it back from there', async () => {
  const screen = renderOnWire(<Inbox projectId="p1" />);
  const empty = { ...INBOX, items: [] };
  await screen.show('inbox', { ...empty, more: [{ source: 'snoozed', at: TOMORROW, id: '50' }, { source: 'archived', at: NOW, id: '40' }] });
  await press('Show more snoozed items');
  await screen.show('inbox', { ...empty, snoozed: [{ item: ASK, until: TOMORROW }] });
  await press('Bring back now');
  expect(screen.calls('chat.inbox').at(-1)).toEqual({ op: 'unsnooze', ...REF });
  act(() => {
    window.location.hash = '#/p/p1/inbox?tab=done';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await press('Show older items marked done');
  await screen.show('inbox', { ...empty, done: [{ item: ASK, at: NOW, how: 'done' }] });
  await press('Move back');
  expect(screen.calls('chat.inbox').at(-1)).toEqual({ op: 'unarchive', ...REF });
});

test('older finished builds never hide that nothing needs the owner, and an empty first page still leads to older questions', async () => {
  const screen = renderOnWire(<Inbox projectId="p1" />);
  const older = { source: 'question', at: 1201, id: '1201' };
  await screen.show('inbox', { ...INBOX, items: [], more: [{ source: 'completion', at: 5, id: 'x' }] });
  expect(text()).toContain('All caught up');
  await screen.show('inbox', { ...INBOX, items: [], more: [older] });
  expect(text()).not.toContain('All caught up');
  await press('Show older questions');
  await screen.show('inbox', { ...INBOX, more: [{ ...older, at: 9, id: '9' }] }); // the page just subscribed to
  expect(text()).toContain('Any day?');
  await press('Next');
  expect(text()).not.toContain('Any day?');
  await screen.show('inbox', { ...INBOX, items: [] });
  await press('Previous');
  await screen.show('inbox', INBOX);
  expect(text()).toContain('Any day?');
});

test('a live boundary change drops the previous controls while the replacement loads and if it fails', async () => {
  const { sent, events, socket } = openWire<{ type: string; subId: string; view?: { after?: { id: string } } }>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Inbox projectId="p1" /></TooltipProvider></TransportProvider>));
  const latest = () => sent.findLast(({ type }) => type === 'view.sub')!;
  const show = (subId: string, rev: number, id: string, items = [ASK]) => act(async () => events?.message(JSON.stringify({
    type: 'view.patch', subId, rev, view: { name: 'inbox', value: { ...INBOX, items,
      more: [{ source: 'question', at: NOW, id }] } },
  })));
  const head = latest().subId;
  await show(head, 1, '8', []);
  await press('Show older questions');
  const older = latest().subId;
  await show(older, 1, '7');
  await show(head, 2, '7');
  expect(sent).toContainEqual({ type: 'view.unsub', subId: older });
  expect(latest().view?.after?.id).toBe('7');
  const answers = () => Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Answer');
  expect(answers()).toHaveLength(1);
  await act(async () => events?.message(JSON.stringify({ type: 'sub.error', subId: latest().subId, error: { code: 'failed', message: 'Offline' } })));
  expect(button('Retry')).toBeDefined();
  expect(answers()).toHaveLength(1);
});

test('a view that fails after it was read says so and offers Retry, until it recovers', async () => {
  const screen = renderOnWire(<Inbox projectId="p1" />);
  await screen.show('inbox', INBOX);
  await screen.failView('inbox', 'Engine stopped');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Engine stopped');
  expect(text()).toContain('Any day?');
  await press('Retry');
  await screen.show('inbox', INBOX);
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

test('an inline answer is sent to the exact card the item stands for', async () => {
  const screen = renderOnWire(<Inbox projectId="p1" />);
  await screen.show('inbox', INBOX);
  await press('Answer');
  const card = { kind: 'question', ordinal: 1, turnId: 1, at: NOW, streaming: false, title: 'Any day?', questionKind: 'approval', state: 'open', options: [{ id: 'y', label: 'Yes' }], answer: null };
  await screen.answer('chat.transcript', {
    items: [{ ...card, id: 6 }, { ...card, id: 7 }], turnMeta: [], queued: [], more: false, hasMoreBefore: false, hasMoreAfter: false, oldestOrdinal: 1, newestOrdinal: 2,
  });
  await press('Yes');
  expect(screen.calls('chat.send')).toEqual([{ kind: 'answer', sessionId: SESSION, answers: { 'Any day?': 'Yes' }, cardIds: [7], leaveOthers: true }]);
});
