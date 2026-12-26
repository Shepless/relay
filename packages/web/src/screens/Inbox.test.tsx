// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Inbox } from './Inbox';

const NOW = new Date(2026, 11, 26, 12).getTime();
const SESSION = '00000000-0000-4000-8000-000000000001';
const ASK = { kind: 'question', entityId: '7', occurrence: '1:1', bucket: 'needs_you', title: 'Any day?', subtitle: 'Lead', occurredAt: NOW, readAt: null, sessionId: SESSION };
const INBOX = { items: [ASK], counts: { needs: 1, ready: 0, unread: 0 }, more: [] };
const REF = { kind: 'question', entityId: '7', occurrence: '1:1' };

// an icon button's name first: the "Done" tab reads the same as the Done action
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
  localStorage.clear();
  window.location.hash = '';
});

test('Snooze is one tap to tomorrow 9:00 AM and Done is one tap, each taken back by Undo with the same item identity', async () => {
  const screen = renderOnWire(<Inbox projectId="p1" />);
  expect(document.querySelector('[aria-label="Loading inbox"]')).not.toBeNull();
  await screen.show('inbox', INBOX);
  for (const [tap, op, undo, extra] of [['Snooze until tomorrow 9:00 AM', 'snooze', 'unsnooze', { until: new Date(2026, 11, 27, 9).getTime() }], ['Done', 'archive', 'unarchive', {}]] as const) {
    await press(tap);
    expect(screen.calls('chat.inbox').at(-1)).toEqual({ op, ...REF, ...extra });
    await screen.answer('chat.inbox', { needs: [] });
    await press('Undo');
    expect(screen.calls('chat.inbox').at(-1)).toEqual({ op: undo, ...REF });
    await screen.answer('chat.inbox', { needs: [] });
    expect(button('Undo')).toBeUndefined();
  }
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
  expect(screen.calls('chat.send')).toEqual([{ kind: 'answer', sessionId: SESSION, answers: { 'Any day?': 'Yes' }, cardIds: [7] }]);
});
