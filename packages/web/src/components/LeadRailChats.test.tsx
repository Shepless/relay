// @vitest-environment jsdom
import { pageRoot, unmountPages } from '../transport/fake-wire';
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { LeadRailChats, openChatTitle } from './LeadRailChats';
const A = '11111111-2222-4333-8444-555555555555' as SessionId;
const B = '66666666-7777-4888-8999-000000000000' as SessionId;
const chat = (sessionId: SessionId, title: string, over: object = {}) => ({ sessionId, title, role: 'lead' as const, state: 'idle' as const, done: false, folder: null, updatedAt: 0, ...over });
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); });

/** A window below `md`, where the title opens the chats as a bottom sheet. */
const phoneScreen = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

/** The top bar's switcher on a wire that never answers: only what it shows and calls out is under test. */
function renderBar(props: Partial<Parameters<typeof LeadRailChats>[0]> = {}) {
  let events: { opened(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: () => undefined, close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const opened: SessionId[] = [];
  const calls: string[] = [];
  const root = pageRoot();
  act(() =>
    root.render(
      <TransportProvider socket={socket}>
        <LeadRailChats
          projectId="p1"
          leadChats={[chat(A, 'I just added **relay** (`/home/relay`)', { isPrimaryLead: true }), chat(B, '# Plan the release', { unread: true })]}
          known
          opened={A}
          status={<span data-testid="status" />}
          onOpenChat={(id) => void opened.push(id)}
          onLeaveChat={() => undefined}
          onNewChat={() => void calls.push('new')}
          onSearch={() => void calls.push('search')}
          {...props}
        />
      </TransportProvider>,
    ),
  );
  return { opened, calls };
}
const trigger = () => document.querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!;
const popover = () => document.querySelector('[data-slot="popover-content"]');
test('openChatTitle names the open chat (Markdown stripped), New chat before one is open, else Lead', () => {
  const chats = [chat(A, 'I just added **relay** (`/home/relay`)'), chat(B, '# Plan the release')];
  expect(openChatTitle(chats, A)).toBe('I just added relay (/home/relay)');
  expect(openChatTitle(chats, B)).toBe('Plan the release');
  expect(openChatTitle(chats, null)).toBe('New chat');
  expect(openChatTitle(chats, '99999999-0000-4000-8000-000000000000' as SessionId)).toBe('Lead');
});
test('New chat and Search this chat sit above the chats and each closes the popover; only Search keeps focus from returning to the trigger', async () => {
  const { calls } = renderBar();
  const action = (label: string) => Array.from(popover()!.querySelectorAll('button')).find((each) => each.textContent?.startsWith(label))!;
  const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
  act(() => trigger().click());
  act(() => action('New chat').click());
  expect(popover()).toBeNull();
  await settle();
  expect(document.activeElement).toBe(trigger());
  act(() => trigger().click());
  act(() => action('Search this chat').click());
  expect(popover()).toBeNull();
  await settle();
  expect(document.activeElement).not.toBe(trigger());
  expect(calls).toEqual(['new', 'search']);
});
test('a phone user can switch chats or start a new one', () => {
  phoneScreen();
  const { opened, calls } = renderBar();
  expect(trigger()).toBeNull();
  const title = document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
  act(() => title.click());
  const touch = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => each.textContent === label)!;
  const row = touch('Plan the release');
  act(() => row.click());
  expect(opened).toEqual([B]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => title.click());
  act(() => touch('New chat').click());
  expect(calls).toEqual(['new']);
});
