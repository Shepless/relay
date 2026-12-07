// @vitest-environment jsdom
import type { SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { SlideOverProvider } from '../layouts/slide-over';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { LeadChat } from './LeadChat';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);

const CHAT = '11111111-2222-4333-8444-555555555555' as SessionId;
const summary = (state: string) => ({ sessionId: CHAT, title: 'Plan M6/03', role: 'lead', state, done: false, folder: null, updatedAt: 0 });
type Sent = {
  readonly type: string;
  readonly subId?: string;
  readonly callId?: number;
  readonly call?: { readonly name: string; readonly input: unknown };
  readonly view?: { readonly name: string };
  readonly stream?: { readonly after?: number };
};

/**
 * The Lead Chat on a socket over a fake wire: `sent` is what it sent, `say` answers as the server, `flush` runs the
 * batched stream frame, `lose` drops the wire and `reopen` opens the next one.
 */
function renderLeadChat() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  let frame: (() => void) | undefined;
  let retry: (() => void) | undefined;
  const frames: FrameScheduler = { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) };
  const timer = (callback: () => void) => ((retry = callback), () => (retry = undefined));
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer });
  act(() => events?.opened());
  const say = (message: object) => act(() => events?.message(JSON.stringify(message)));
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root.render(
      <TransportProvider socket={socket}>
        <TooltipProvider>
          <SlideOverProvider>
            <LeadChat projectId="p-a" />
          </SlideOverProvider>
        </TooltipProvider>
      </TransportProvider>,
    ),
  );
  const subOf = (name: string) => sent.find((message) => message.view?.name === name || (message.type === 'stream.sub' && name === 'chat'))?.subId;
  const callOf = (name: string) => sent.findLast((message) => message.call?.name === name);
  const answerCall = async (call: Sent | undefined, output: object) =>
    act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name: call?.call?.name, output } })));
  const answer = async (name: string, output: object) => answerCall(callOf(name), output);
  const chats = (state: string, rev: number) =>
    say({ type: 'view.patch', subId: subOf('chats'), rev, view: { name: 'chats', value: { chats: [summary(state)], folders: [], more: false } } });
  const flush = () => act(() => frame?.());
  const lose = () => act(() => events?.closed());
  const reopen = () => act(() => (retry?.(), events?.opened()));
  return { root, sent, say, subOf, callOf, answer, answerCall, chats, flush, lose, reopen };
}

/** A chat open on opus, its catch-up delivered: the owner's question and Lead's answer. */
async function openChat(screen: ReturnType<typeof renderLeadChat>) {
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { turns: [{ id: 1, author: 'owner', text: 'Plan it', at: 0 }], more: true } } });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 2, stream: { name: 'chat', chunk: { turns: [{ id: 2, author: 'agent', text: 'Planned.', at: 0 }], more: false } } });
  screen.flush();
}

const feedText = () => document.querySelector('[role="list"]')?.textContent ?? '';
const press = (box: HTMLTextAreaElement) => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const openPicker = () => act(() => button('Provider, model and effort').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const menuItem = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((item) => item.textContent === label);
  if (found === undefined) throw new Error(`no menu item ${label}`);
  return found;
};

const button = (label: string) => {
  const found = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (found === null) throw new Error(`no button labelled ${label}`);
  return found;
};

function type(text: string) {
  const box = document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setValue?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return box;
}

afterEach(() => {
  document.body.innerHTML = '';
});

test("Lead Chat follows the newest Lead chat's stream, sends, steers and stops it, and a mid-thread model change is saved with a prompt-cache cue that clears on send", async () => {
  const screen = renderLeadChat();
  const { root, sent, callOf, chats } = screen;
  await openChat(screen);
  expect(sent.find((message) => message.type === 'stream.sub')).toMatchObject({ stream: { name: 'chat', projectId: 'p-a', sessionId: CHAT } });
  expect(button('Provider, model and effort').textContent).toContain('opus');
  expect(feedText()).toContain('Planned.');

  // Effort changed mid-thread: saved on the chat at once, with the cue; the model never moves without the owner's pick.
  openPicker();
  const high = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((radio) => radio.textContent === 'high');
  act(() => high?.click());
  expect(callOf('chat.update')?.call?.input).toEqual({ set: 'option', sessionId: CHAT, key: 'effort', value: 'high' });
  expect(sent.filter((message) => message.call?.name === 'chat.update')).toHaveLength(1);
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Effort medium → high');
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  await press(type('Add a fourth check'));
  expect(callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Add a fourth check' });
  await screen.answer('chat.send', { ok: true });
  expect(document.querySelector('[role="status"]')).toBeNull();

  // While Lead replies, a typed message steers it and an empty box offers Stop.
  chats('running', 2);
  act(() => button('Stop').click());
  expect(callOf('chat.end')?.call?.input).toEqual({ how: 'stop', sessionId: CHAT });
  type('Only the composer');
  act(() => button('Steer').click());
  await act(async () => undefined);
  expect(callOf('chat.send')?.call?.input).toEqual({ kind: 'steer', sessionId: CHAT, text: 'Only the composer' });
  act(() => root.unmount());
});

test('a dropped connection keeps the open chat and its feed, resumes its stream past what was shown, opens no new chat, and a message that fails to send stays in the box', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  const subs = () => screen.sent.filter((message) => message.type === 'stream.sub');

  screen.lose();
  expect(feedText()).toContain('Planned.');
  const box = type('Keep this');
  await press(box);
  expect(box.value).toBe('Keep this');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('The connection to Relay was lost');

  screen.reopen();
  expect(subs()).toHaveLength(2);
  expect(subs()[1]?.stream?.after).toBe(2);
  expect(feedText()).toContain('Planned.');
  await press(box);
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Keep this' });
  await screen.answer('chat.send', { ok: true });
  expect(box.value).toBe('');
  expect(screen.callOf('chat.open')).toBeUndefined();
  act(() => screen.root.unmount());
});

test('the picker lists one provider per runner and moves the chat only when a model is picked, with the cue; attached files upload and go with the message', async () => {
  const uploads: string[] = [];
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  vi.stubGlobal('fetch', (url: string) => (uploads.push(url), Promise.resolve(reply(url.endsWith('/init') ? { uploadId: 'u1' } : { path: 'uploads/u1/notes.md' }))));
  const screen = renderLeadChat();
  await openChat(screen);
  const signedIn = (id: string, runner: string, label: string) => ({ id, runner, label, signedIn: true, usage: null });
  const subscriptions = [signedIn('s1', 'claude', 'Claude Max'), signedIn('s2', 'codex', 'ChatGPT Pro'), signedIn('s3', 'codex', 'ChatGPT Team')];
  screen.say({ type: 'view.patch', subId: screen.subOf('subscriptions'), rev: 1, view: { name: 'subscriptions', value: { subscriptions } } });

  openPicker();
  const probes = screen.sent.filter((message) => message.call?.name === 'global.subscriptions.probe');
  expect(probes.map((probe) => probe.call?.input)).toEqual([{ id: 's1' }, { id: 's2' }]);
  await screen.answerCall(probes[0], { models: ['opus', 'sonnet'] });
  await screen.answerCall(probes[1], { models: ['gpt-5.5'] });

  // Browsing a provider changes nothing; picking one of its models moves the chat and raises the cue.
  act(() => menuItem('ChatGPT Pro').click());
  expect(screen.callOf('chat.update')).toBeUndefined();
  expect(document.querySelector('[role="status"]')).toBeNull();
  act(() => menuItem('gpt-5.5').click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'codex', model: 'gpt-5.5' });
  await screen.answer('chat.update', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Model opus → gpt-5.5');
  act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File(['# notes'], 'notes.md')], configurable: true });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
  expect(uploads).toEqual(['/api/uploads/init', '/api/uploads/u1/chunk', '/api/uploads/u1/complete']);
  await press(type('Read my notes'));
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Read my notes', attachments: ['uploads/u1/notes.md'] });
  await screen.answer('chat.send', { ok: true });
  expect(document.querySelector('[role="status"]')).toBeNull();
  vi.unstubAllGlobals();
  act(() => screen.root.unmount());
});
