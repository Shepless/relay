// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { cleanChatTitle, LeadRailChats } from './LeadRailChats';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = '11111111-2222-4333-8444-555555555555' as SessionId;
const B = '66666666-7777-4888-8999-000000000000' as SessionId;
const chat = (sessionId: SessionId, title: string, over: object = {}) => ({ sessionId, title, role: 'lead' as const, state: 'idle' as const, done: false, folder: null, updatedAt: 0, ...over });

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

/** The docked bar on a wire that never answers: only what the bar shows and calls out is under test. */
function renderBar(props: Partial<Parameters<typeof LeadRailChats>[0]> = {}) {
  let events: { opened(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: () => undefined, close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const opened: SessionId[] = [];
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() =>
    root.render(
      <TransportProvider socket={socket}>
        <LeadRailChats
          projectId="p1"
          leadChats={[chat(A, 'I just added **relay** (`/home/relay`)', { isPrimaryLead: true }), chat(B, '# Plan the release', { unread: true })]}
          known
          opened={A}
          onOpenChat={(id) => void opened.push(id)}
          onLeaveChat={() => undefined}
          {...props}
        />
      </TransportProvider>,
    ),
  );
  return { opened };
}

const bar = () => document.querySelector('section[aria-label="Chats"]')!;
const trigger = () => bar().querySelector<HTMLButtonElement>('[data-slot="popover-trigger"]')!;
const popover = () => document.querySelector('[data-slot="popover-content"]');

test('cleanChatTitle drops inline Markdown syntax and keeps the words', () => {
  expect(cleanChatTitle('I just added **relay** (`/home/relay`)')).toBe('I just added relay (/home/relay)');
  expect(cleanChatTitle('## Fix the *flaky* test_one and snake_case_name')).toBe('Fix the flaky test_one and snake_case_name');
  expect(cleanChatTitle('> ~~old~~ [the docs](https://x.dev/a_b) __now__')).toBe('old the docs now');
  expect(cleanChatTitle('plain title')).toBe('plain title');
});

test('the docked bar says the open chat (Markdown stripped) and the chat count, and opens the chats upward; picking one opens it and closes the popover', () => {
  const { opened } = renderBar();
  expect(trigger().textContent).toBe('I just added relay (/home/relay)· 2 chats');
  expect(bar().querySelector('[aria-label="Other chats unread"]')).not.toBeNull();
  expect(popover()).toBeNull();

  act(() => trigger().click());
  expect(popover()?.getAttribute('data-side')).toBe('top');
  expect(Array.from(popover()!.querySelectorAll('[role="radio"]')).map((each) => each.textContent)).toEqual(['Active 2', 'Archived']);
  act(() => Array.from(popover()!.querySelectorAll('button')).find((each) => each.textContent === 'Plan the release')!.click());
  expect(opened).toEqual([B]);
  expect(popover()).toBeNull();
});

test('the + starts a new chat only when the screen gives it a way to, and a chat not yet open reads New chat', () => {
  const onNewChat = vi.fn();
  renderBar({ onNewChat, opened: null, leadChats: [chat(A, 'Only one')] });
  expect(trigger().textContent).toBe('New chat· 1 chat');
  act(() => bar().querySelector<HTMLButtonElement>('button[aria-label="Start a new chat"]')!.click());
  expect(onNewChat).toHaveBeenCalledOnce();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';

  renderBar();
  expect(bar().querySelector('button[aria-label="Start a new chat"]')).toBeNull();
});
