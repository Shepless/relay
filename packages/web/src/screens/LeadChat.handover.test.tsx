// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi, describe } from 'vitest';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ChatFeed, type ChatActions, type FeedHistory } from '../components/ChatFeed';
import type { ChatItem } from '../components/chat-exchanges';
import { LeadChat } from './LeadChat';
import { renderOnWire, unmountPages } from '../transport/fake-wire';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

const CHAT = '11111111-2222-4333-8444-555555555555' as SessionId;
const REQUEST = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';

const health = (extra: object = {}) => ({
  compactions: 14, manualCompactions: 2, autoCompactions: 12, turns: 40, createdAt: Date.now() - 5 * 24 * 60 * 60 * 1000, freshAfter: 0,
  eligible: true, quietProject: true, suggest: true, blockedBy: null, ...extra,
});
const lead = (handover: object = {}) => ({
  sessionId: CHAT, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0, isPrimaryLead: true,
  handover: { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null, health: health(), ...handover },
});

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly view?: { readonly name: string }; readonly call?: { readonly name: string; readonly input: { readonly set?: string } } };

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  sessionStorage.clear();
});

/** Lead Chat on the primary chat over a fake wire, its feed and draft read. */
async function openChat(items: readonly object[] = []) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  let retry: (() => void) | undefined;
  let frame: (() => void) | undefined;
  const frames: FrameScheduler = { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) };
  const timer = (callback: () => void) => ((retry = callback), () => (retry = undefined));
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><LeadChat projectId="p-a" /></TooltipProvider></TransportProvider>));
  const say = (message: object) => act(() => events?.message(JSON.stringify(message)));
  let rev = 0;
  const list = (chat: object) =>
    say({ type: 'view.patch', subId: sent.findLast((message) => message.view?.name === 'chats')?.subId, rev: ++rev, view: { name: 'chats', value: { chats: [chat], folders: [], more: false } } });
  /** The inputs of every `chat.update` of one kind. */
  const updates = (set: string) => sent.filter((message) => message.call?.name === 'chat.update' && message.call.input.set === set).map((message) => message.call?.input);
  list(lead());
  const read = sent.findLast((message) => message.call?.name === 'chat.item');
  await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: read?.callId, answer: { name: 'chat.item', output: { chat: lead(), options: {}, draftText: '', draftRevision: 3 } } })));
  say({ type: 'stream.delta', subId: sent.findLast((message) => message.type === 'stream.sub')?.subId, seq: 1, stream: { name: 'chat', chunk: { items, more: false } } });
  act(() => frame?.());
  /** Answers the latest draft save, which a handover waits for. */
  const saved = () => say({ type: 'rpc.answer', callId: sent.findLast((message) => message.call?.input.set === 'draft')?.callId, answer: { name: 'chat.update', output: { ok: true, draftRevision: 4 } } });
  /** Refuses the latest `chat.update` of one kind. */
  const refuse = (set: string) =>
    act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: sent.findLast((message) => message.call?.input.set === set)?.callId, error: { code: 'failed', message: 'Refused' } })));
  return {
    list, updates, saved, refuse,
    leave: () => act(() => root.render(null)),
    lose: () => act(() => events?.closed()),
    reopen: () => act(() => (retry?.(), events?.opened())),
  };
}

const find = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text);
const click = (text: string) => act(async () => find(text)?.click());
const openMeter = () => act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Context use unknown"]')?.click());
const page = () => document.body.textContent ?? '';
const alerts = () => Array.from(document.querySelectorAll('[role="alert"]'), (each) => each.textContent);
const box = () => document.querySelector('textarea') as HTMLTextAreaElement;
function type(text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => { setValue?.call(box(), text); box().dispatchEvent(new Event('input', { bubbles: true })); });
}

test('the suggestion hides while typing, and starts a handover only once confirmed', async () => {
  const screen = await openChat();
  expect(page()).toContain('5 days, compacted 14 times.');
  type('half a thought');
  expect(page()).not.toContain('This Lead chat is getting long');
  type('');
  await click('Start fresh with handover');
  expect(screen.updates('handoverStart')).toEqual([]);
  await click('Start fresh');
  expect(screen.updates('handoverStart')).toEqual([]); // the typed-over draft is saved first
  await act(async () => screen.saved());
  expect(screen.updates('handoverStart')).toEqual([
    { set: 'handoverStart', sessionId: CHAT, requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4/), previousRequestId: null, draftRevision: 4 },
  ]);
});

test('Not now puts the suggestion off and leaves the meter offering a fresh chat', async () => {
  const screen = await openChat();
  await click('Not now');
  expect(screen.updates('handoverSuggestion')).toEqual([{ set: 'handoverSuggestion', sessionId: CHAT, choice: 'not_now' }]);
  expect(page()).not.toContain('This Lead chat is getting long');
  await openMeter();
  expect(find('Start fresh with handover')?.disabled).toBe(false);
});

test.each([
  ['busy', 'Lead is replying'],
  ['needs_owner', 'Answer Lead’s question'],
  ['queued', 'queued messages first'],
])('a chat blocked as %s shows no suggestion, and the meter says why it cannot start', async (blockedBy, why) => {
  const screen = await openChat();
  screen.list(lead({ health: health({ suggest: false, blockedBy }) }));
  expect(page()).not.toContain('This Lead chat is getting long');
  await openMeter();
  expect(find('Start fresh with handover')?.disabled).toBe(true);
  expect(document.getElementById(find('Start fresh with handover')?.getAttribute('aria-describedby') ?? '')?.textContent).toContain(why);
});

test('writing keeps the draft, holds sending, survives a reconnect and can be cancelled', async () => {
  const screen = await openChat();
  type('keep me');
  screen.list(lead({ phase: 'preparing', requestId: REQUEST }));
  expect(page()).toContain('Writing handover brief from this chat…');
  expect(document.querySelector('[data-handover-elapsed]')?.textContent).toBe('0:00');
  expect(box().value).toBe('keep me');
  expect(document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled).toBe(true);
  screen.lose();
  expect(find('Cancel')?.disabled).toBe(true);
  screen.reopen();
  await click('Cancel');
  expect(screen.updates('handoverCancel')).toEqual([{ set: 'handoverCancel', sessionId: CHAT, requestId: REQUEST }]);
});

test('a failed handover says nothing was archived, and Retry follows on from that attempt', async () => {
  const screen = await openChat();
  screen.list(lead({ phase: 'failed', requestId: REQUEST, reason: 'timeout' }));
  expect(page()).toContain('Nothing was archived');
  await click('Retry');
  expect(screen.updates('handoverStart')).toEqual([expect.objectContaining({ previousRequestId: REQUEST })]);
});

test('a refused start is no longer shown once the next one goes through', async () => {
  const screen = await openChat();
  await click('Start fresh with handover');
  await click('Start fresh');
  await screen.refuse('handoverStart');
  expect(alerts()).toEqual([expect.stringContaining('Something went wrong on Relay’s side.')]);
  await click('Start fresh with handover');
  await click('Start fresh');
  screen.list(lead({ phase: 'preparing', requestId: REQUEST }));
  expect(screen.updates('handoverStart')).toHaveLength(2);
  expect(alerts()).toEqual([]);
});

test('a dismissed failure puts the suggestion off, and stays dismissed after leaving and returning', async () => {
  const failed = (extra: object = {}) => lead({ phase: 'failed', requestId: REQUEST, reason: 'timeout', health: health(extra) });
  const first = await openChat();
  first.list(failed());
  await click('Dismiss');
  expect(first.updates('handoverSuggestion')).toHaveLength(1);
  expect(alerts()).toEqual([]);
  expect(page()).not.toContain('This Lead chat is getting long');
  first.leave();
  const again = await openChat();
  again.list(failed({ suggest: false }));
  expect(alerts()).toEqual([]);
  again.list(lead({ phase: 'failed', requestId: '1c6d4b2f-8e3a-4f9b-8d7c-2b3c4d5e6f70', reason: 'timeout' }));
  expect(alerts()).toHaveLength(1); // another attempt's failure is news
});

test('a failed handover says why Retry waits', async () => {
  const screen = await openChat();
  screen.list(lead({ phase: 'failed', requestId: REQUEST, reason: 'timeout', health: health({ suggest: false, blockedBy: 'busy' }) }));
  expect(find('Retry')?.disabled).toBe(true);
  expect(alerts()[0]).toContain('Lead is replying. Retry is ready when it finishes.');
});

test('a confirmation interrupted by a reply does not reopen by itself', async () => {
  const screen = await openChat();
  await click('Start fresh with handover');
  expect(page()).toContain('Start fresh with handover?');
  screen.list(lead({ health: health({ suggest: false, blockedBy: 'busy' }) }));
  screen.list(lead());
  expect(page()).toContain('This Lead chat is getting long');
  expect(page()).not.toContain('Start fresh with handover?');
});

test('the suggestion returns once the server ends its own snooze', async () => {
  const screen = await openChat();
  await click('Not now');
  screen.list(lead({ health: health({ suggest: false }) }));
  screen.list(lead());
  expect(page()).toContain('This Lead chat is getting long');
});

test('the suggestion hides while scrolled up, and returns once the feed rests at its end', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(5000);
  try {
    await openChat([{ id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false, kind: 'assistant_message', text: 'Hello' }]);
    const scroll = (top: number) => act(async () => {
      const feed = document.querySelector('[role="list"][aria-label="Chat"]') as HTMLElement;
      feed.scrollTop = top;
      feed.dispatchEvent(new Event('scroll'));
    });
    expect(page()).toContain('This Lead chat is getting long');
    await scroll(1000);
    expect(page()).not.toContain('This Lead chat is getting long');
    await scroll(4400);
    expect(page()).not.toContain('This Lead chat is getting long');
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(page()).toContain('This Lead chat is getting long');
  } finally {
    height.mockRestore();
    vi.useRealTimers();
  }
});

const BRIEF: ChatItem = { kind: 'lead_handover', id: 1, ordinal: 1, turnId: null, at: 1, streaming: false, from: CHAT, capturedAt: 1, sourceMode: 'fork', text: '{}' };
const said = (id: number): ChatItem => ({ kind: 'user_message', id, ordinal: id, turnId: id, at: 1, streaming: false, text: `message ${id}`, source: 'owner', attachments: [] });
const rows = () => Array.from(document.querySelectorAll('[role="list"][aria-label="Chat"] [role="listitem"]'), (row) => row.textContent ?? '');

test('the handover card is the first row of the scrolling chat, ahead of the first message', async () => {
  await openChat([BRIEF, said(2)]);
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toContain('Handed over from previous Lead chat');
  expect(rows()[1]).toContain('message 2');
  expect(document.querySelectorAll('section[aria-label="Handover brief"]')).toHaveLength(1);
});

test('before the first message, the ready prompt follows the card in the same row', async () => {
  await openChat([BRIEF]);
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatch(/Handed over from previous Lead chat.*Lead is ready to carry on/);
});

test('the card waits for the start of the thread, and a jump counts its row', () => {
  const reads = { fileUrl: (path: string) => path, filesExist: () => Promise.resolve([]), loadItemBlob: () => Promise.resolve('') } as unknown as ChatActions;
  const items = Array.from({ length: 20 }, (_, index) => said(index + 2));
  const tops: number[] = [];
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(5000);
  HTMLElement.prototype.scrollTo = ((to: ScrollToOptions) => void tops.push(to.top ?? 0)) as typeof HTMLElement.prototype.scrollTo;
  /** Where a fresh feed scrolls to for one jump, with the start of the thread loaded or not. */
  const jumpedTo = (hasMoreBefore: boolean) => {
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    roots.push(root);
    const history: FeedHistory = { hasMoreBefore, hasGapAfter: true, loadingOlder: false, loadOlder: () => undefined, loadNewer: () => undefined, newest: undefined, showLatest: () => undefined };
    const handover = { itemId: 1, from: CHAT, capturedAt: 1, sourceMode: 'fork' as const, load: () => Promise.resolve('') };
    act(() => root.render(<ChatFeed items={items} turns={new Map()} running={false} actions={reads} readOnly history={history} handover={handover} jump={{ itemId: 12 }} />));
    return tops.at(-1) ?? 0;
  };
  try {
    const partway = jumpedTo(true);
    expect(page()).not.toContain('Handed over from previous Lead chat');
    expect(jumpedTo(false) - partway).toBe(160); // one row further down, at its estimated height
  } finally {
    height.mockRestore();
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  }
});

describe('lead-chat-state', () => {
  afterEach(() => {
    unmountPages();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('/new waits for queued messages, approvals, confirmation and the saved draft before handing over', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
    const wire = renderOnWire(createElement(LeadChat, { projectId: 'p-a' }));
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const chat = { sessionId, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0, isPrimaryLead: true };
    const show = (blockedBy: 'queued' | 'needs_owner' | null) => {
      const health = {
        compactions: 0, manualCompactions: 0, autoCompactions: 0, turns: 2, createdAt: 0, freshAfter: 0,
        eligible: false, quietProject: true, suggest: false, blockedBy,
      };
      const handover = { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null, health };
      return wire.show('chats', { chats: [{ ...chat, handover }], folders: [], more: false });
    };
    await show('queued');
    await wire.answer('chat.item', { chat, options: {}, draftText: '', draftRevision: 3 });
    await wire.stream('chat', { items: [], more: false });
    const box = document.querySelector('textarea')!;
    const enter = () => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    const confirm = () => Array.from(document.querySelectorAll('button')).find(button => button.textContent === 'Start fresh');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '/new');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await enter();
    expect(confirm()).toBeUndefined();
    expect(box.value).toBe('/new');
    await show('needs_owner');
    await enter();
    expect(confirm()).toBeUndefined();
    expect(box.value).toBe('/new');
    await show(null);
    await enter();
    expect(wire.calls('chat.update')).toEqual([]);
    await act(async () => confirm()!.click());
    expect(wire.calls('chat.update')).toEqual([expect.objectContaining({ set: 'draft', sessionId, text: '' })]);
    await wire.answer('chat.update', { ok: true, draftRevision: 4 });
    expect(wire.calls('chat.update').at(-1)).toMatchObject({ set: 'handoverStart', sessionId, draftRevision: 4 });
    expect(wire.calls('chat.open')).toEqual([]);
    expect(wire.calls('chat.send')).toEqual([]);
  });
});
