// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { LeadChat } from './LeadChat';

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
async function openChat() {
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
  say({ type: 'stream.delta', subId: sent.findLast((message) => message.type === 'stream.sub')?.subId, seq: 1, stream: { name: 'chat', chunk: { items: [], more: false } } });
  act(() => frame?.());
  /** Answers the latest draft save, which a handover waits for. */
  const saved = () => say({ type: 'rpc.answer', callId: sent.findLast((message) => message.call?.input.set === 'draft')?.callId, answer: { name: 'chat.update', output: { ok: true, draftRevision: 4 } } });
  return {
    list, updates, saved,
    lose: () => act(() => events?.closed()),
    reopen: () => act(() => (retry?.(), events?.opened())),
  };
}

const find = (text: string) => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.trim() === text);
const click = (text: string) => act(async () => find(text)?.click());
const openMeter = () => act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Context use unknown"]')?.click());
const page = () => document.body.textContent ?? '';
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
  expect(page()).toContain(why);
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
