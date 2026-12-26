// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { LeadChat } from '../screens/LeadChat';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { draftChannel } from './draft-transfer';
import { trackedHandover } from './handover-state';
import { attachmentKey, attachmentStore } from './lead-chat-state';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));

const OLD = '11111111-2222-4333-8444-555555555555' as SessionId;
const NEW = '66666666-7777-4888-8999-000000000000' as SessionId;
const OTHER = '99999999-7777-4888-8999-000000000000' as SessionId;
const REQUEST = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';

const chat = (sessionId: SessionId, extra: object = {}) => ({ sessionId, title: 'Lead', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0, ...extra });
const handover = (phase: string, successorId: SessionId | null = null) => ({ phase, requestId: REQUEST, reason: null, successorId, sourceMode: null });
const preparing = chat(OLD, { isPrimaryLead: true, handover: handover('preparing') });
const successor = chat(NEW, { isPrimaryLead: true, handover: { ...handover('idle'), incoming: { from: OLD, itemId: 1, capturedAt: 0, sourceMode: 'fork' } } });
/** Newer than either Lead chat, so a fallback to the newest would land here. */
const other = chat(OTHER, { isPrimaryLead: false });

type Sent = {
  readonly type: string;
  readonly subId?: string;
  readonly callId?: number;
  readonly projectId?: string | null;
  readonly sessionId?: string | null;
  readonly call?: { readonly name: string; readonly input: { readonly sessionId?: string } };
  readonly view?: { readonly name: string };
  readonly stream?: { readonly sessionId?: string };
};

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  sessionStorage.clear();
});

/** One tab: its own socket on a fake wire, showing Lead Chat. */
function tab() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  let retry: (() => void) | undefined;
  let frame: (() => void) | undefined;
  const frames: FrameScheduler = { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) };
  const timer = (callback: () => void) => ((retry = callback), () => (retry = undefined));
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer });
  act(() => events?.opened());
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(createElement(TransportProvider, { socket, children: createElement(TooltipProvider, { children: createElement(LeadChat, { projectId: 'p-a' }) }) })));
  let rev = 0;
  const list = (...chats: object[]) => {
    const subId = sent.findLast((message) => message.view?.name === 'chats')?.subId;
    rev += 1;
    act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev, view: { name: 'chats', value: { chats, folders: [], more: false } } })));
  };
  const calls = (name: string, sessionId: SessionId) => sent.filter((message) => message.call?.name === name && message.call.input.sessionId === sessionId);
  /** Answers the latest `chat.item` read of `sessionId`. */
  const read = async (sessionId: SessionId, summary: object, extra: object = {}) => {
    const call = calls('chat.item', sessionId).at(-1);
    const output = { chat: summary, options: {}, draftText: '', draftRevision: 1, ...extra };
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name: 'chat.item', output } })));
  };
  const committed = (archived = chat(OLD, { handover: handover('committed', NEW), archivedAt: 5 })) => read(OLD, archived);
  /** Delivers the followed chat's catch-up: its handover brief alone, as a chat just taken over holds. */
  const brief = () => {
    const subId = sent.findLast((message) => message.type === 'stream.sub')?.subId;
    const item = { id: 1, ordinal: 1, turnId: null, at: 0, streaming: false, kind: 'lead_handover', from: OLD, capturedAt: 0, sourceMode: 'fork', text: 'Brief' };
    act(() => events?.message(JSON.stringify({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items: [item], more: false } } })));
    act(() => frame?.());
  };
  const box = () => host.querySelector('textarea') as HTMLTextAreaElement;
  /** Types `text` and presses Enter; answers a function that refuses that send. */
  const send = async (text: string) => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    act(() => { setValue?.call(box(), text); box().dispatchEvent(new Event('input', { bubbles: true })); });
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    const call = sent.findLast((message) => message.call?.name === 'chat.send');
    return () => act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message: 'No' } })));
  };
  return {
    box, send, socket, brief, sent, list, calls, read, committed, host,
    /** The chat whose stream the tab last followed. */
    open: () => sent.findLast((message) => message.type === 'stream.sub')?.stream?.sessionId,
    watching: () => sent.findLast((message) => message.type === 'client.watching')?.sessionId,
    lose: () => act(() => events?.closed()),
    reopen: () => act(() => (retry?.(), events?.opened())),
    unmount: () => act(() => root.unmount()),
  };
}

const button = (host: HTMLElement, text: string) => Array.from(host.querySelectorAll('button')).find((each) => each.textContent?.trim() === text);

test('a committed handover moves each tab to its successor, never to the newest chat, and only once it is named', async () => {
  const first = tab();
  const second = tab();
  for (const each of [first, second]) {
    each.list(preparing);
    await each.read(OLD, preparing);
  }
  second.list(other, preparing);
  first.list(other, successor);
  // the old chat stays, watched and streamed, until the server says where it went
  expect(first.open()).toBe(OLD);
  expect(first.watching()).toBe(OLD);
  await first.committed();
  expect(first.open()).toBe(NEW);
  expect(first.watching()).toBe(NEW);
  expect(second.open()).toBe(OLD);
  expect(second.watching()).toBe(OLD);
});

test('the running attempt outlives a dropped connection and a reload, and a lookup lost on the wire is asked again', async () => {
  const before = tab();
  before.list(preparing);
  expect(trackedHandover('p-a')).toEqual({ sourceId: OLD, requestId: REQUEST });
  before.unmount();
  const after = tab();
  after.list(other, successor);
  expect(after.open()).toBe(OLD);
  after.lose();
  await act(async () => undefined);
  after.reopen();
  await act(async () => undefined);
  await after.committed();
  expect(after.open()).toBe(NEW);
  after.list(other, successor);
  expect(trackedHandover('p-a')).toBeNull();
});

test('an archived chat stays open read-only in its tab, with a way back to the current chat', async () => {
  const screen = tab();
  screen.list(preparing);
  await screen.read(OLD, preparing);
  screen.list(successor);
  await screen.committed();
  await screen.read(NEW, successor);
  screen.brief();
  await act(async () => button(screen.host, 'Open archived chat')?.click());
  await screen.read(OLD, chat(OLD, { handover: handover('committed', NEW), archivedAt: 5 }));
  screen.list(other, successor);
  expect(screen.open()).toBe(OLD);
  expect(screen.watching()).toBe(OLD);
  expect(screen.host.querySelector('textarea')).toBeNull();
  await act(async () => button(screen.host, 'Back to current chat')?.click());
  expect(screen.open()).toBe(NEW);
});

test('unsent files and unsaved or returned text follow the chat that took over', async () => {
  const screen = tab();
  screen.list(preparing);
  await screen.read(OLD, preparing);
  const files = attachmentStore(screen.socket);
  const file = { key: files.allocateKey(), name: 'a.txt', kind: 'code' as const, preview: null, path: 'uploads/a.txt', error: null };
  const refuse = await screen.send('Ship it');
  act(() => files.add(attachmentKey('p-a', OLD), file));
  const drafts = draftChannel(screen.socket, 'p-a');
  act(() => drafts.change(OLD, 'half typed', () => undefined));
  screen.list(successor);
  // nothing moves while the switch is still being looked up
  expect(files.get(attachmentKey('p-a', OLD))).toHaveLength(1);
  await screen.committed();
  expect(files.get(attachmentKey('p-a', NEW))).toEqual([file]);
  expect(drafts.recovery(NEW)?.text).toBe('half typed');
  // the send from the old chat fails late: its text comes back to the box the owner is now in
  await screen.read(NEW, successor);
  await refuse();
  expect(screen.box().value).toContain('Ship it');
});
