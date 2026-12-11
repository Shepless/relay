// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { cleanChatTitle, LeadRailChats, openChatTitle } from './LeadRailChats';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = '11111111-2222-4333-8444-555555555555' as SessionId;
const B = '66666666-7777-4888-8999-000000000000' as SessionId;
const chat = (sessionId: SessionId, title: string, over: object = {}) => ({ sessionId, title, role: 'lead' as const, state: 'idle' as const, done: false, folder: null, updatedAt: 0, ...over });

const roots: Root[] = [];
afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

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

test('cleanChatTitle drops inline Markdown syntax and keeps the words', () => {
  expect(cleanChatTitle('I just added **relay** (`/home/relay`)')).toBe('I just added relay (/home/relay)');
  expect(cleanChatTitle('## Fix the *flaky* test_one and snake_case_name')).toBe('Fix the flaky test_one and snake_case_name');
  expect(cleanChatTitle('> ~~old~~ [the docs](https://x.dev/a_b) __now__')).toBe('old the docs now');
  expect(cleanChatTitle('plain title')).toBe('plain title');
});

test('openChatTitle names the open chat (Markdown stripped), New chat before one is open, else Lead', () => {
  const chats = [chat(A, 'I just added **relay** (`/home/relay`)'), chat(B, '# Plan the release')];
  expect(openChatTitle(chats, A)).toBe('I just added relay (/home/relay)');
  expect(openChatTitle(chats, null)).toBe('New chat');
  expect(openChatTitle(chats, '99999999-0000-4000-8000-000000000000' as SessionId)).toBe('Lead');
});

test('the dropdown says how many chats there are and a dot while another is unread, and opens the chats downward; picking one opens it and closes the popover', () => {
  const { opened } = renderBar();
  expect(trigger().textContent).toBe('2 chats');
  expect(trigger().querySelector('[aria-label="Other chats unread"]')).not.toBeNull();
  expect(popover()).toBeNull();

  act(() => trigger().click());
  expect(popover()?.getAttribute('data-side')).toBe('bottom');
  expect(Array.from(popover()!.querySelectorAll('[role="radio"]')).map((each) => each.textContent)).toEqual(['Active 2', 'Archived']);
  act(() => Array.from(popover()!.querySelectorAll('button')).find((each) => each.textContent === 'Plan the release')!.click());
  expect(opened).toEqual([B]);
  expect(popover()).toBeNull();
});

test('New chat and Search this chat sit above the chats and each closes the popover; only Search keeps focus from returning to the trigger', async () => {
  const { calls } = renderBar();
  const action = (label: string) => Array.from(popover()!.querySelectorAll('button')).find((each) => each.textContent?.startsWith(label))!;
  // the popover hands focus back a tick after it closes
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

test('Search this chat is left out while no chat is open', () => {
  renderBar({ opened: null, onSearch: null });
  act(() => trigger().click());
  expect(popover()!.textContent).not.toContain('Search this chat');
});

test('on a desktop the connection dot, the ellipsized title and the dropdown button are one tight group; picking a row is 44 px tall, 32 px from xl, with a ⋯ that fits', () => {
  renderBar();
  const title = document.querySelector('h1')!;
  expect(title.className).toContain('min-w-0 truncate');
  expect(title.parentElement?.className).toContain('gap-2');
  expect(Array.from(title.parentElement!.children).map((each) => each.getAttribute('data-testid') ?? each.tagName)).toEqual(['status', 'H1', 'BUTTON']);

  act(() => trigger().click());
  const row = Array.from(popover()!.querySelectorAll('li > button')).find((each) => each.textContent === 'Plan the release')!;
  expect(row.className).toContain('min-h-11');
  expect(row.className).toContain('xl:min-h-8');
  expect(row.className).toContain('hover:bg-secondary');
  expect(row.className).not.toContain('ring-');
  expect(popover()!.querySelector('button[aria-label^="Chat actions"]')?.className).toContain('max-xl:size-11');
});

test('on a phone the title, led by the dot, opens the chats as a bottom sheet with 44 px actions and 52 px rows', () => {
  phoneScreen();
  const { opened, calls } = renderBar();
  expect(trigger()).toBeNull();
  const title = document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!;
  expect(title.firstElementChild?.getAttribute('data-testid')).toBe('status');
  expect(title.textContent).toBe('I just added relay (/home/relay)');

  act(() => title.click());
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(sheet.textContent).toContain('Chats');
  const touch = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((each) => each.textContent === label)!;
  expect(touch('New chat').className).toContain('h-11');
  expect(touch('Search this chat').className).toContain('h-11');
  const row = touch('Plan the release');
  expect(row.className).toContain('min-h-13');
  expect(sheet.querySelector('button[aria-label^="Chat actions"]')?.className).toContain('size-11');
  expect(sheet.querySelector('[role="radio"]')?.parentElement?.className).toContain('h-11');

  act(() => row.click());
  expect(opened).toEqual([B]);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  act(() => title.click());
  act(() => touch('New chat').click());
  expect(calls).toEqual(['new']);
});
