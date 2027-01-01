// @vitest-environment jsdom
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'vite';
import { DEFAULT_VERSION, DEFAULT_WORKFLOW_TEMPLATES, EMPTY_CAPABILITIES, type SessionId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi, type MockInstance } from 'vitest';
import { setPendingLeadDraft } from '../components/lead-draft-handoff';
import { inboxHref } from '../components/inbox-model';
import { AppShell } from '../layouts/AppShell';
import { navigate, parseHash, projectHref } from '../layouts/nav';
import { measureViewport } from '../testing/measure-viewport';
import type { FrameScheduler } from '../transport/raf-batcher';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { LeadChat } from './LeadChat';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
const CHAT = '11111111-2222-4333-8444-555555555555' as SessionId;
const FRESH = '66666666-7777-4888-8999-000000000000' as SessionId;
const SLICE = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const OTHER_SLICE = '1b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
const summary = (state: string) => ({ sessionId: CHAT, title: 'Plan M6/03', role: 'lead', state, done: false, folder: null, updatedAt: 0 });
type Sent = {
  readonly type: string;
  readonly subId?: string;
  readonly callId?: number;
  readonly projectId?: string;
  readonly call?: { readonly name: string; readonly input: unknown };
  readonly view?: { readonly name: string; readonly sliceId?: string; readonly sliceIds?: string[] };
  readonly stream?: { readonly after?: number };
};

/**
 * A socket over a fake wire: `sent` is what it sent, `say` answers as the server, `flush` runs the batched stream
 * frame, `lose` drops the wire and `reopen` opens the next one.
 */
function fakeRelay() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  let frame: (() => void) | undefined;
  let retry: (() => void) | undefined;
  const frames: FrameScheduler = { request: (callback) => ((frame = callback), 1), cancel: () => (frame = undefined) };
  const timer = (callback: () => void) => ((retry = callback), () => (retry = undefined));
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), { frames, timer });
  act(() => events?.opened());
  const say = (message: object) => act(() => events?.message(JSON.stringify(message)));
  const subOf = (name: string) => sent.find((message) => message.view?.name === name || (message.type === 'stream.sub' && name === 'chat'))?.subId;
  const flush = () => act(() => frame?.());
  const lose = () => act(() => events?.closed());
  const reopen = () => act(() => (retry?.(), events?.opened()));
  return { socket, sent, say, subOf, flush, lose, reopen, events: () => events };
}

/** The Lead Chat on a fake relay, inside the app's top bar when `inShell`; `mount` draws the screen again on the same socket. */
function renderLeadChat(inShell = false) {
  const relay = fakeRelay();
  const { socket, sent, say, subOf } = relay;
  /** Draws the screen on the same socket, so a screen opened again starts from what the socket kept. */
  const mount = () => {
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    act(() =>
      root.render(
        <TransportProvider socket={socket}>
          <TooltipProvider>
            {inShell ? (
              <AppShell location={parseHash('#/p/p-a/lead')} projectTitle="Alpha" attention={undefined} projectChoices={{ projects: [], error: null }} sidebarHeader={<div>Context switcher</div>} version={null} updateTo={null}>
                <LeadChat projectId="p-a" />
              </AppShell>
            ) : (
              <LeadChat projectId="p-a" />
            )}
          </TooltipProvider>
        </TransportProvider>,
      ),
    );
    return root;
  };
  const root = mount();
  const callOf = (name: string) => sent.findLast((message) => message.call?.name === name);
  const answerCall = async (call: Sent | undefined, output: object) =>
    act(async () => relay.events()?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name: call?.call?.name, output } })));
  const answer = async (name: string, output: object) => answerCall(callOf(name), output);
  const chats = (state: string, rev: number) =>
    say({ type: 'view.patch', subId: subOf('chats'), rev, view: { name: 'chats', value: { chats: [summary(state)], folders: [], more: false } } });
  return { ...relay, root, mount, callOf, answer, answerCall, chats };
}
const item = (id: number, kind: 'user_message' | 'assistant_message', text: string) => ({
  id, ordinal: id, turnId: 1, at: 0, streaming: false, kind, text, ...(kind === 'user_message' ? { source: 'owner', attachments: [] } : {}),
});

/** A chat open on opus, its catch-up delivered: the owner's question and Lead's answer, or nothing for an empty chat. */
async function openChat(screen: ReturnType<typeof renderLeadChat>, empty = false) {
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const delta = (seq: number, items: object[], more: boolean) =>
    screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq, stream: { name: 'chat', chunk: { items, more } } });
  delta(1, empty ? [] : [item(1, 'user_message', 'Plan it')], !empty);
  if (!empty) delta(2, [item(2, 'assistant_message', 'Planned.')], false);
  screen.flush();
}
const statusText = () => document.querySelector('[role="status"]')?.textContent ?? null;
const feedText = () => document.querySelector('[role="list"]')?.textContent ?? '';
const press = (box: HTMLTextAreaElement) => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const openPicker = () => act(() => button('Model and effort').click());
const closeMenu = () => act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
const menuItem = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[aria-label$=" models"] [role="radio"]')).find((each) => each.textContent === label);
  if (found === undefined) throw new Error(`no model ${label}`);
  return found;
};
const menuText = () => document.querySelector('[role="dialog"]')?.textContent ?? '';
const maybeButton = (text: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
const effortRadio = (effort: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((radio) => radio.textContent === effort);
const textButton = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button reads ${text}`);
  return found;
};
const followChat = (chat: SessionId) => act(() => navigate(projectHref('p-a', 'lead', { chat }), { replace: true }));
const button = (label: string) => {
  const found = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (found === null) throw new Error(`no button labelled ${label}`);
  return found;
};
function type(text: string, label = 'Message Lead') {
  const box = document.querySelector(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => { setValue?.call(box, text); box.dispatchEvent(new Event('input', { bubbles: true })); });
  return box;
}
const XL = '(min-width: 1280px)';
const BELOW_MD = '(max-width: 767px)';

/** A screen as wide as `xl` (the Lead rail docks), or a phone below `md`; neither is a desktop narrower than `xl`. */
function screenWidth(wide: boolean, phone = false) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: (wide && query === XL) || (phone && (query === BELOW_MD || query === '(max-width: 999px)')) || query === '(min-width: 360px)',
    media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
}

/** The tab shown or hidden, as the browser says through `visibilitychange`; put back after each test. */
let tab: MockInstance | undefined;
const setTab = (state: 'visible' | 'hidden') =>
  act(() => { tab ??= vi.spyOn(document, 'visibilityState', 'get'); tab.mockReturnValue(state); document.dispatchEvent(new Event('visibilitychange')); });
afterEach(() => { document.body.innerHTML = ''; window.history.replaceState(null, '', '/'); vi.unstubAllGlobals(); tab?.mockRestore(); tab = undefined; });
test("Lead Chat follows the newest Lead chat's stream, sends, steers and stops it, and a pick mid-thread waits in the picker for Switch, with no notice over the composer", async () => {
  const screen = renderLeadChat();
  const { root, sent, callOf, chats } = screen;
  const input = (name: string) => callOf(name)?.call?.input;
  await openChat(screen);
  expect(sent.find((message) => message.type === 'stream.sub')).toMatchObject({ stream: { name: 'chat', projectId: 'p-a', sessionId: CHAT } });
  expect(button('Model and effort').textContent).toContain('opus');
  expect(feedText()).toContain('Planned.');
  // Effort picked mid-thread: the picker footer says what a switch costs and offers Switch; nothing is saved, the pill
  // keeps the chat's own route, and no notice or warning dot shows. Done drops the pick.
  openPicker();
  expect(maybeButton('Switch')).toBeUndefined(); // nothing differs yet
  act(() => effortRadio('high')?.click());
  expect(maybeButton('Switch')).toBeDefined();
  act(() => effortRadio('medium')?.click());
  expect(maybeButton('Switch')).toBeUndefined(); // back on the chat's own route
  act(() => effortRadio('high')?.click());
  act(() => textButton('Done').click());
  expect(callOf('chat.update')).toBeUndefined();
  expect(button('Model and effort').textContent).toContain('medium');
  expect(statusText()).toBeNull();
  expect(document.querySelector('[aria-label="Not applied yet"]')).toBeNull();
  await press(type('Add a fourth check'));
  expect(input('chat.send')).toEqual({ kind: 'message', sessionId: CHAT, text: 'Add a fourth check' });
  await screen.answer('chat.send', { ok: true });
  expect(callOf('chat.update')).toBeUndefined();
  // While Lead replies, an empty box offers Stop and a disabled Steer; Enter queues what is typed, and Steer interrupts with it.
  chats('running', 2);
  expect(textButton('Steer').disabled).toBe(true);
  act(() => button('Stop').click());
  expect(input('chat.end')).toEqual({ how: 'stop', sessionId: CHAT });
  await press(type('Then the docs'));
  expect(input('chat.send')).toEqual({ kind: 'message', sessionId: CHAT, text: 'Then the docs' });
  await screen.answer('chat.send', { ok: true });
  type('Only the composer');
  act(() => textButton('Steer').click());
  await act(async () => undefined);
  expect(input('chat.send')).toEqual({ kind: 'steer', sessionId: CHAT, text: 'Only the composer' });
  act(() => root.unmount());
});
test('Switch moves the open chat in place: the same session, one model-switch divider, and the next turn on the new route, never a new chat', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')])]);
  const updates = () => reads(screen.sent);
  openPicker();
  act(() => menuItem('GPT-5.5').click());
  expect(updates()).toEqual([]); // a pick on a started chat waits for Switch
  act(() => textButton('Switch').click());
  expect(updates()).toEqual([{ set: 'move', sessionId: CHAT, runner: 'codex', model: 'gpt-5.5', effort: 'medium' }]);
  await screen.answer('chat.update', { ok: true });
  expect(button('Model and effort').textContent).toContain('GPT-5.5');
  const moved = { kind: 'model_switch', id: 3, ordinal: 3, turnId: null, at: 0, streaming: false, fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5', reason: 'you_chose', status: 'switched' };
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 3, stream: { name: 'chat', chunk: { items: [moved], more: false } } });
  screen.flush();
  expect(document.querySelectorAll('[data-model-switch]')).toHaveLength(1);
  expect(feedText()).toContain('Planned.');
  await press(type('Carry on'));
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Carry on' });
  expect(updates()).toHaveLength(1); // the route is already the chat's: nothing more is saved before the turn
  expect(screen.callOf('chat.open')).toBeUndefined();
  expect(screen.sent.filter((message) => message.type === 'stream.sub')).toHaveLength(1);
  act(() => screen.root.unmount());
});
test('a pick made before the open chat has caught up waits for Switch, since the chat may have history', async () => {
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  openPicker();
  act(() => effortRadio('high')?.click());
  expect(screen.callOf('chat.update')).toBeUndefined();
  act(() => textButton('Switch').click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'claude', model: 'opus', effort: 'high' });
  act(() => screen.root.unmount());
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
  expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/Relay can’t be reached.*This page lost its connection to Relay\./);
  screen.reopen();
  expect(subs()).toHaveLength(2);
  expect(subs()[1]?.stream?.after).toBe(0); // just before the owner's latest message, whose turn a retry or edit revises
  expect(feedText()).toContain('Planned.');
  await press(box);
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Keep this' });
  await screen.answer('chat.send', { ok: true });
  expect(box.value).toBe('');
  expect(screen.callOf('chat.open')).toBeUndefined();
  act(() => screen.root.unmount());
});
test('messages queued while Lead replies wait in the Queued bar above the composer, not the feed, and each can be edited, made a steer, returned to the composer or removed', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  screen.chats('running', 2);
  const queued = (seq: number, messages: object[]) => {
    screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq, stream: { name: 'chat', chunk: { items: [], more: false, queued: messages } } });
    screen.flush();
  };
  const bar = () => document.querySelector('section[aria-label="Queued"]');
  const input = () => screen.callOf('chat.queue')?.call?.input;
  const row = (turnId: number, text: string, steer = false) => ({ turnId, text, attachments: [], at: 0, steer });
  expect(bar()).toBeNull();
  queued(3, [row(7, 'Then the docs'), row(8, 'And the tests')]);
  expect(bar()?.textContent).toContain('Then the docs');
  expect(bar()?.textContent).toContain('And the tests');
  expect(feedText()).not.toContain('Then the docs');
  act(() => bar()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit"]')[0]!.click());
  const editor = document.querySelector('textarea[aria-label="Edit queued message"]') as HTMLTextAreaElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(editor, 'Then the README');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await press(editor);
  expect(input()).toEqual({ op: 'edit', sessionId: CHAT, turnId: 7, text: 'Then the README' });
  await screen.answer('chat.queue', { queued: [row(7, 'Then the README'), row(8, 'And the tests')] });
  queued(4, [row(7, 'Then the README'), row(8, 'And the tests')]);
  expect(document.querySelector('textarea[aria-label="Edit queued message"]')).toBeNull();
  expect(bar()?.textContent).toContain('Then the README');
  act(() => bar()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Steer now"]')[1]!.click());
  expect(input()).toEqual({ op: 'steerNow', sessionId: CHAT, turnId: 8 });
  queued(5, [row(8, 'And the tests', true), row(7, 'Then the README')]);
  expect(bar()?.querySelectorAll('button[aria-label="Steer now"]')).toHaveLength(1); // a steer is already taken next
  // Return to composer takes the message out of the queue and puts its text in the box
  act(() => bar()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Return to composer"]')[0]!.click());
  expect(screen.callOf('chat.rewind')?.call?.input).toEqual({ sessionId: CHAT, turnId: 8 });
  await screen.answer('chat.rewind', { text: 'And the tests' });
  expect((document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement).value).toBe('And the tests');
  act(() => bar()!.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove"]')[1]!.click());
  expect(input()).toEqual({ op: 'remove', sessionId: CHAT, turnId: 7 });
  queued(6, []);
  expect(bar()).toBeNull();
  act(() => screen.root.unmount());
});
const usage = (id: string, usedPercent: number, resetsAt: number | null = null) => ({ id, label: id, scope: null, usedPercent, resetsAt, status: null, polledAt: 0 });
const model = (id: string, label = id) => ({ id, label });
/** A signed-in subscription whose tool found `models`; `extra` overrides any field, such as its options or status. */
const signedIn = (id: string, label: string, models: object[], extra: object = {}) => ({
  id, label, providerKey: 'acp', launch: { command: id, args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [], models,
  version: DEFAULT_VERSION, quotaWindows: [], ...extra,
});
const sendSubscriptions = (screen: ReturnType<typeof renderLeadChat>, subscriptions: object[], rev = 1) =>
  screen.say({ type: 'view.patch', subId: screen.subOf('subscriptions'), rev, view: { name: 'subscriptions', value: { subscriptions } } });
const composerHint = () => document.body.textContent ?? '';
test("while Lead replies the composer says whether Steer steers or interrupts the chat's subscription, from its advertised capability, and a steered message is marked in the feed", async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  sendSubscriptions(screen, [signedIn('claude', 'Claude Max', [model('opus')], { capabilities: { ...EMPTY_CAPABILITIES, steer: true } })]);
  expect(composerHint()).not.toContain('Steers'); // only while a turn runs
  screen.chats('running', 2);
  expect(composerHint()).toContain('Steers Claude Max');
  sendSubscriptions(screen, [signedIn('claude', 'Claude Max', [model('opus')])], 2);
  expect(composerHint()).toContain('Interrupts Claude Max');
  expect(composerHint()).not.toContain('Steers');
  const steered = (id: number, text: string) => ({ ...item(id, 'user_message', text), turnId: id, steered: true });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 3, stream: { name: 'chat', chunk: { items: [steered(3, 'Use the docs')], more: false } } });
  screen.flush();
  const bubble = (text: string) => Array.from(document.querySelectorAll('article')).find((article) => article.textContent?.includes(text))?.textContent ?? '';
  expect(bubble('Use the docs')).toContain('steered');
  expect(bubble('Plan it')).not.toContain('steered');
  act(() => screen.root.unmount());
});
const probesSent = (screen: ReturnType<typeof renderLeadChat>) => screen.sent.filter((message) => message.call?.name === 'global.subscriptions.probe');
const efforts = () => Array.from(document.querySelectorAll('[aria-label="Effort"] [role="radio"]')).map((radio) => radio.textContent);
test("the picker lists every signed-in subscription, a custom ACP tool too, by its own name with its models' names, its provider's logo, its quota in force and its own efforts, and on a chat with nothing in it a pick applies at once; attached files upload and go with the message", async () => {
  const uploads: string[] = [];
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  vi.stubGlobal('fetch', (url: string) => (uploads.push(url), Promise.resolve(reply(url.endsWith('/init') ? { uploadId: 'u1' } : { path: 'uploads/u1/notes.md' }))));
  const screen = renderLeadChat();
  await openChat(screen, true);
  const thinking = { id: 'think', category: 'thought_level', label: 'Thinking', current: null, values: [model('minimal', 'Minimal'), model('max', 'Max')] };
  sendSubscriptions(screen, [
    signedIn('work', 'OpenCode Work', [model('oc-large', 'OpenCode Large')], { providerKey: 'agy', options: [thinking], quotaWindows: [{ ...usage('5h', 35), scope: 'Gemini' }, { ...usage('week', 97, Date.now() - 60_000), scope: 'Gemini' }, { ...usage('claude', 99), scope: 'Claude & GPT' }] }),
    signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')], { quotaWindows: [usage('5h', 40), usage('week', 90, Date.now() + 60_000)] }),
    signedIn('gemini', 'Gemini', [model('gemini-3-pro')], { auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] } }),
    signedIn('agy', 'Antigravity', []),
  ]);
  openPicker();
  expect(probesSent(screen).map((probe) => probe.call?.input)).toEqual([{ id: 'agy' }]); // only the one with no models is asked again
  const meters = Array.from(document.querySelectorAll('[role="meter"]')).map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('aria-valuenow')]);
  expect(meters).toEqual([['OpenCode Work quota used', '35']]); // the first subscription's tab opens: the chat's claude is not signed in
  act(() => button('ChatGPT Pro').click());
  expect(Array.from(document.querySelectorAll('[role="meter"]')).map((meter) => meter.getAttribute('aria-valuenow'))).toEqual(['90']);
  act(() => button('OpenCode Work').click());
  expect(menuText()).not.toContain('Gemini');
  act(() => menuItem('OpenCode Large').click());
  // medium is not one of its efforts, so the move lands on one it offers rather than keeping one it does not
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'work', model: 'oc-large', effort: 'minimal' });
  await screen.answer('chat.update', { ok: true });
  expect(efforts()).toEqual(['Minimal', 'Max']);
  act(() => effortRadio('Max')?.click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'work', model: 'oc-large', effort: 'max' });
  await screen.answer('chat.update', { ok: true });
  expect(button('Model and effort').textContent).toBe('OpenCode Large·Max');
  expect(document.querySelector('[role="status"]')).toBeNull();
  closeMenu();
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File(['# notes'], 'notes.md')], configurable: true });
  await act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
  expect(uploads).toEqual(['/api/uploads/init', '/api/uploads/u1/chunk', '/api/uploads/u1/complete']);
  await press(type('Read my notes'));
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Read my notes', attachments: ['uploads/u1/notes.md'] });
  act(() => screen.root.unmount());
});
test("a new chat starts on the first model found, then on the owner's Lead default once read, and opening the picker asks again only a tool that found no models and is not being asked", async () => {
  const screen = renderLeadChat();
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [], folders: [], more: false } } });
  sendSubscriptions(screen, [signedIn('claude', 'Claude Max', [], { status: 'probing' }), signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')])]);
  expect(button('Model and effort').textContent).toContain('GPT-5.5');
  await screen.answer('global.settings.get', { settings: { leadDefault: { runner: 'claude', model: 'opus', effort: 'high' } } });
  expect(button('Model and effort').textContent).toContain('opus');
  expect(button('Model and effort').textContent).toContain('high');
  openPicker();
  expect(menuText()).toContain('Reading its models…');
  expect(probesSent(screen)).toEqual([]);
  closeMenu();
  sendSubscriptions(screen, [signedIn('claude', 'Claude Max', [], { status: 'error' }), signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5')])], 2);
  openPicker();
  expect(probesSent(screen).map((probe) => probe.call?.input)).toEqual([{ id: 'claude' }]);
  closeMenu();
  await press(type('Hello'));
  expect(screen.callOf('chat.open')?.call?.input).toEqual({ kind: 'lead' });
  await screen.answer('chat.open', { sessionId: FRESH });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: FRESH, runner: 'claude', model: 'opus', effort: 'high' });
  act(() => screen.root.unmount());
});
test('an opened empty chat with no model, its settings unreadable, starts on the first model found and saves it before the message goes', async () => {
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: '', effort: 'medium' } });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { items: [], more: false } } });
  screen.flush();
  const settings = screen.callOf('global.settings.get');
  await act(async () => void screen.say({ type: 'rpc.error', callId: settings?.callId, error: { code: 'failed', message: 'unreadable' } }));
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5')])]);
  expect(button('Model and effort').textContent).toContain('gpt-5.5');
  expect(statusText()).toBeNull();
  await press(type('Hello'));
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'codex', model: 'gpt-5.5', effort: 'medium' });
  expect(screen.callOf('chat.send')).toBeUndefined();
  await screen.answer('chat.update', { ok: true });
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Hello' });
  act(() => screen.root.unmount());
});
test('a refused /new keeps the current chat and its model', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  await screen.answer('global.settings.get', { settings: { leadDefault: { runner: 'claude', model: 'sonnet', effort: 'high' } } });
  expect(button('Model and effort').textContent).toContain('opus');
  const box = type('/new');
  await press(box);
  expect(box.value).toBe('/new');
  expect(button('Model and effort').textContent).toContain('opus');
  await press(type('Hello'));
  expect(screen.callOf('chat.open')).toBeUndefined();
  expect(screen.callOf('chat.send')?.call?.input).toMatchObject({ sessionId: CHAT, text: 'Hello' });
  act(() => screen.root.unmount());
});
const rail = () => document.querySelector('aside[aria-label="Lead panel"]');

/** What the rail lists: a chat need, and a slice running on the bounded work rail. */
function feedRail(screen: ReturnType<typeof renderLeadChat>) {
  const needs = [{ id: 'n1', sessionId: CHAT, sliceId: null, title: 'Pick a theme', at: 0 }];
  screen.say({ type: 'view.patch', subId: screen.subOf('needs'), rev: 1, view: { name: 'needs', value: { needs } } });
  const composer = {
    sliceId: SLICE, milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'M6', title: 'Composer', state: 'active', hold: null, nextRetryAt: null,
    currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0,
  };
  screen.say({ type: 'view.patch', subId: screen.subOf('workRail'), rev: 1, view: { name: 'workRail', value: { active: [composer], queued: [], playbooks: [], gates: [] } } });
}

const PLAYBOOK_RUN = '99999999-8888-4777-8666-555555555555';
/** A running playbook run on the work rail, as its view carries it. */
function feedPlaybook(screen: ReturnType<typeof renderLeadChat>) {
  const run = {
    runId: PLAYBOOK_RUN, workflowSlug: 'research', title: 'Plan the launch', objective: 'Find the best launch week', state: 'running', error: null,
    createdAt: 0, updatedAt: 0, steps: [{ name: 'research', type: 'agent', output: 'report', status: 'running', sessionId: null, artifacts: [], startedAt: 0, endedAt: null }],
  };
  const subId = screen.sent.findLast((message) => message.view?.name === 'workRail')?.subId;
  screen.say({ type: 'view.patch', subId, rev: 1, view: { name: 'workRail', value: { active: [], queued: [], playbooks: [run], gates: [] } } });
}
const playbookRow = (scope: ParentNode) => Array.from(scope.querySelectorAll<HTMLElement>('[role="button"]')).find((row) => row.textContent?.includes('Plan the launch'))!;
// the slide-over heads itself with the run's subject (its objective's first sentence), the workflow's title in a pill
const playbookSheet = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.querySelector('h2')?.textContent === 'Find the best launch week');
const sheet = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((dialog) =>
  ['Agents', 'Inbox', 'Terminal'].includes(dialog.querySelector('h2')?.textContent ?? '')) ?? null;
const sheetTitle = () => sheet()?.querySelector('h2')?.textContent;
const shortcut = (name: string) => act(() => document.querySelector<HTMLButtonElement>(`button[title="${name}"]`)!.click());
test('a session-less Inbox playbook opens from Work and reopens from Lead after dismissal', async () => {
  screenWidth(false);
  navigate(projectHref('p-a', 'lead'), { replace: true });
  navigate(projectHref('p-a', 'work'));
  const href = inboxHref('p-a', { kind: 'playbook', runId: PLAYBOOK_RUN });
  const returned = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }));
  navigate(href);
  await returned;
  const screen = renderLeadChat();
  try {
    feedPlaybook(screen);
    expect(playbookSheet()).toBeDefined();
    expect(window.location.hash).toBe('#/p/p-a/lead');
    act(() => playbookSheet()!.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.click());
    expect(playbookSheet()).toBeUndefined();
    act(() => navigate(href));
    feedPlaybook(screen);
    expect(playbookSheet()).toBeDefined();
    expect(window.location.hash).toBe('#/p/p-a/lead');
  } finally {
    act(() => screen.root.unmount());
  }
});

test('a stale chat drops its position without losing the linked playbook run', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  act(() => navigate(projectHref('p-a', 'lead', { chat: 'missing', at: '77', run: PLAYBOOK_RUN })));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(screen.callOf('chat.transcript')).toBeUndefined();
  feedPlaybook(screen);
  expect(playbookSheet()).toBeDefined();
  act(() => screen.root.unmount());
});

test('a deleted chat drops its position and the fallback chat accepts a new jump', async () => {
  window.history.replaceState(null, '', projectHref('p-a', 'lead', { chat: FRESH, at: '77' }));
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  const lookup = screen.callOf('chat.item');
  expect(lookup?.call?.input).toEqual({ sessionId: FRESH });
  await act(async () => void screen.say({ type: 'rpc.error', callId: lookup?.callId,
    error: { code: 'failed', reason: 'chat_gone', message: 'This chat no longer exists' } }));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(screen.callOf('chat.item')?.call?.input).toEqual({ sessionId: CHAT });
  await screen.answer('chat.item', { chat: summary('idle'), options: {} });
  const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
  screen.say({ type: 'stream.delta', subId, seq: 1,
    stream: { name: 'chat', chunk: { items: [item(2, 'assistant_message', 'Current reply')], more: false } } });
  screen.flush();
  expect(feedText()).toContain('Current reply');
  expect(screen.callOf('chat.transcript')).toBeUndefined();
  expect(document.querySelector('[data-highlighted]')).toBeNull();
  await act(async () => navigate(projectHref('p-a', 'lead', { chat: CHAT, at: '2' })));
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Current reply');
  act(() => screen.root.unmount());
});

test('a link to an archived chat waits for the list and highlights its own reply', async () => {
  window.history.replaceState(null, '', projectHref('p-a', 'lead', { chat: FRESH, at: '7' }));
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  expect(screen.callOf('chat.item')?.call?.input).toEqual({ sessionId: FRESH });
  expect(window.location.hash).toBe('#/p/p-a/lead');
  await screen.answer('chat.item', { chat: { ...summary('closed'), sessionId: FRESH, archivedAt: 5 }, options: {} });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1,
    stream: { name: 'chat', chunk: { items: [item(7, 'assistant_message', 'Archived reply')], more: false } } });
  screen.flush();
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Archived reply');
  act(() => screen.root.unmount());
});

test('on a phone a playbook run in the Agents sheet closes it and opens the playbook slide-over', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat();
  await openChat(screen);
  shortcut('Agents');
  feedPlaybook(screen);
  act(() => playbookRow(sheet()!).click());
  expect(sheet()).toBeNull();
  feedPlaybook(screen);
  expect(playbookSheet()?.textContent).toContain('Find the best launch week');
  act(() => screen.root.unmount());
});
test('the collapsed inspector lines up with Search and Inbox on desktop', async (context) => {
  screenWidth(true);
  const screen = renderLeadChat(true);
  try {
    await openChat(screen);
    act(() => button('Collapse inspector').click());
    const output = await measureViewport({ createServer, fs, run: promisify(execFile), tempDir: tmpdir(), pathToFileURL },
      context, document.body.innerHTML, 1440, 900, () =>
      ['Search this chat', 'Inbox', 'Show inspector'].map(label => {
        const { top, height } = document.querySelector(`button[aria-label="${label}"]`)!.getBoundingClientRect();
        return [top, height];
      }));
    expect(output).toContain(JSON.stringify([[12, 28], [12, 28], [12, 28]]));
  } finally { act(() => screen.root.unmount()); }
});
test('desktop keeps one global Inbox beside Search when the rail collapses and reopens', async () => {
  screenWidth(true);
  const screen = renderLeadChat(true);
  try {
    await openChat(screen);
    const inbox = button('Inbox');
    expect(button('Search this chat').nextElementSibling).toBe(inbox);
    act(() => button('Collapse inspector').click());
    expect(rail()).toBeNull();
    act(() => button('Show inspector').click());
    expect(rail()!.querySelectorAll('[aria-label="Inspector"] button')).toHaveLength(2);
    act(() => inbox.click());
    expect(sheetTitle()).toBe('Inbox');
    expect(window.location.hash).not.toContain('panel=inbox');
  } finally { act(() => screen.root.unmount()); }
});
test('the phone Lead header puts the global Inbox between the idle Agents count and Terminal', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat(true);
  try {
    await openChat(screen);
    const agents = button('Agents, 0 running');
    expect(agents.textContent).toBe('0');
    const inbox = button('Inbox');
    expect(document.querySelectorAll('button[aria-label^="Inbox"]')).toHaveLength(1);
    expect(button('Search this chat').nextElementSibling).toBe(agents);
    expect(agents.nextElementSibling).toBe(inbox);
    expect(inbox.nextElementSibling).toBe(button('Terminal'));
    act(() => inbox.click());
    expect(inbox.getAttribute('aria-expanded')).toBe('true');
  } finally { act(() => screen.root.unmount()); }
});
test('phone header shortcuts count what waits and runs, and open the named sheet and update the address', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat();
  try {
    await openChat(screen);
    feedRail(screen);
    screen.say({ type: 'view.patch', subId: screen.subOf('inbox'), rev: 1, view: { name: 'inbox', value: { items: [], counts: { high: 3, normal: 0, low: 0 }, more: [], snoozed: [] } } });
    expect(button('Inbox, 3 high priority').textContent).toContain('3');
    expect(button('Agents, 1 running').textContent).toContain('1');
    expect(sheet()).toBeNull();
    shortcut('Terminal');
    expect(sheetTitle()).toBe('Terminal');
    expect(window.location.hash).toContain('panel=terminal');
  } finally { act(() => screen.root.unmount()); }
});
test('a tab picked beside the chat opens no sheet over it once the window narrows, and a shortcut then does', async () => {
  let wide = true;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return wide && query === XL; }, media: query,
    addEventListener: (_: string, listener: () => void) => void listeners.add(listener), removeEventListener: (_: string, listener: () => void) => void listeners.delete(listener),
  }));
  const screen = renderLeadChat();
  try {
    await openChat(screen);
    act(() => Array.from(rail()!.querySelectorAll<HTMLButtonElement>('[aria-label="Inspector"] button')).find((each) => each.textContent === 'Terminal')!.click());
    expect(window.location.hash).toContain('panel=terminal');
    act(() => { wide = false; for (const listener of [...listeners]) listener(); });
    expect(sheet()).toBeNull();
    expect(window.location.hash).not.toContain('panel=');
    shortcut('Agents');
    expect(sheetTitle()).toBe('Agents');
  } finally { act(() => screen.root.unmount()); }
});
test('while the phone Inbox sheet covers the chat it is neither watched nor read; the read then names what was received', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat();
  try {
    await openChat(screen);
    shortcut('Inbox');
    expect(sheetTitle()).toBe('Inbox');
    expect(watched(screen.sent).at(-1)).toBeNull();
    screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 2, view: { name: 'chats', value: { chats: [{ ...summary('idle'), unread: true }], folders: [], more: false } } });
    expect(reads(screen.sent)).toEqual([]);
    await act(async () => void window.history.replaceState(window.history.state, '', '#/p/p-a/lead'));
    await act(async () => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    expect(reads(screen.sent)).toEqual([{ set: 'read', sessionId: CHAT, upToOrdinal: 2 }]);
  } finally { act(() => screen.root.unmount()); }
});
const WORKER = '22222222-3333-4444-8555-666666666666' as SessionId;
const SIDE = '33333333-4444-4555-8666-777777777777' as SessionId;
const worker = (state: string, endedAt: number | null = null) => ({ sessionId: WORKER, agent: 'Coder', title: 'Fix the parser', kind: 'worker', state, startedAt: 1_000, endedAt });
const sideChat = { sessionId: SIDE, agent: 'Architect', title: 'Where should caching live', kind: 'chat', state: 'running', startedAt: 2_000, endedAt: null };

/** The `chats` view as a patch carries it: the open Lead chat, and the agent sessions live beside it (none when `running` is left out). */
function runningPatch(screen: ReturnType<typeof renderLeadChat>, rev: number, running?: readonly object[]) {
  const value = { chats: [summary('idle')], folders: [], more: false, ...(running === undefined ? {} : { running }) };
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev, view: { name: 'chats', value } });
}
const runningSection = () => rail()?.querySelector('section[aria-label="Active"]');
/** An agent's row in Active. */
const runningRow = (title: string) => {
  const found = Array.from(runningSection()?.querySelectorAll<HTMLElement>('[role="button"]') ?? []).find((each) => each.textContent?.includes(title));
  if (found === undefined) throw new Error(`no Active row for ${title}`);
  return found;
};
/** Opens an agent's transcript from its row. */
const openAgent = (title: string) => act(() => runningRow(title).click());
const transcript = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.textContent?.includes('Fix the parser') || each.textContent?.includes('Where should caching live'));
const shown = () => transcript()?.textContent ?? '';
const inTranscript = (selector: string) => Array.from(transcript()?.querySelectorAll(selector) ?? []).map((each) => each.textContent ?? '');
test("the rail's Agents tab lists Lead's working agents live from the chats view, and a row opens its transcript read-only, and drops it once done", async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  expect(runningSection()).toBeFalsy();
  runningPatch(screen, 2, [worker('running'), sideChat]);
  expect(rail()!.querySelector('[aria-label="Inspector"] button')?.textContent).toBe('Agents2 running');
  openAgent('Fix the parser');
  const sub = screen.sent.findLast((message) => message.type === 'stream.sub' && (message.stream as { sessionId?: string } | undefined)?.sessionId === WORKER);
  expect(sub).toBeDefined();
  const asked = { id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false, kind: 'question', title: 'Keep the old parser?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: 'o0', label: 'Keep it' }] };
  const handoff = fenced({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: null });
  const chunk = { items: [asked, item(2, 'assistant_message', `Parser fixed.\n\n${handoff}`)], more: false };
  screen.say({ type: 'stream.delta', subId: sub?.subId, seq: 1, stream: { name: 'chat', chunk } });
  screen.flush();
  expect(shown()).toContain('Parser fixed.');
  expect(shown()).toContain('Keep the old parser?');
  expect(inTranscript('textarea')).toEqual([]);
  expect(inTranscript('button').filter((text) => /Keep it|Other|Send|Move chat|Wait/.test(text))).toEqual([]);
  // a worker that finished leaves the list; the open transcript stays as last listed
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    runningPatch(screen, 3, [worker('done', 61_000)]);
    act(() => void vi.advanceTimersByTime(160));
  } finally { vi.useRealTimers(); }
  expect(runningSection()).toBeFalsy();
  expect(shown()).toContain('Parser fixed.');
  expect(shown()).toContain('done');
  expect(inTranscript('[aria-label="Running"]')).toEqual([]);
  expect(screen.sent.filter((message) => message.call?.name === 'chat.list')).toEqual([]);
  act(() => screen.root.unmount());
});

const THIRD_SLICE = '2b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const fenced = (card: object) => `\`\`\`card\n${JSON.stringify(card)}\n\`\`\``;

/** A turn that added two slices, and whose answer names one of them, another slice and a decision as cards; then the card's live view. */
async function roadmapTurn(screen: ReturnType<typeof renderLeadChat>) {
  await openChat(screen, true);
  const changes = { kind: 'roadmap_changes', id: 2, ordinal: 2, turnId: 1, at: 0, streaming: false, milestones: [], slices: [SLICE, OTHER_SLICE].map((sliceId, n) => ({ sliceId, milestoneId: MILESTONE, op: 'created', title: `Slice ${n}` })) };
  const text = [
    fenced({ type: 'slice', sliceId: SLICE, title: 'Static twin', summary: '' }),
    fenced({ type: 'slice', sliceId: THIRD_SLICE, title: 'Older slice', summary: '' }),
    fenced({ type: 'decision', id: 'theme', question: 'Which theme first?', options: ['Dark'] }),
  ].join('\n\n');
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 2, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Plan it'), changes, item(3, 'assistant_message', text)], more: false } } });
  screen.flush();
  const timing = { createdAt: 0, startedAt: null, endedAt: null, mergeMs: null, currentStepStartedAt: null };
  const live = (sliceId: string, position: number) => ({
    sliceId, milestoneId: MILESTONE, position, title: `Slice ${position}`, state: 'planned', hold: null, nextRetryAt: null,
    workflowSlug: 'feature', currentStep: null, outcome: '', steps: [], checks: { met: 0, total: 0 }, timing,
  });
  const counts = { total: 2, planned: 2, queued: 0, active: 0, waitingOwner: 0, stopped: 0, held: 0, completed: 0, released: 0 };
  const milestones = [{ milestoneId: MILESTONE, code: 'M6', title: 'M6', position: 1, status: 'active', stateCounts: counts }];
  screen.say({ type: 'view.patch', subId: screen.sent.find(message => message.view?.sliceIds?.includes(SLICE))?.subId, rev: 1, view: { name: 'roadmapScope', value: { milestones, slices: [live(SLICE, 0), live(OTHER_SLICE, 1)] } } });
  const subId = screen.sent.find(message => message.view?.sliceIds?.includes(THIRD_SLICE))?.subId;
  return (rev: number, held: boolean) => {
    const slice = {
      ...live(THIRD_SLICE, 3), state: 'active', currentStep: 'build',
      steps: [{ name: 'build', type: 'build', status: 'running' }],
      hold: held ? { code: 'needs_decision', reason: `Review change ${rev}`, since: rev } : null,
    };
    screen.say({ type: 'view.patch', subId, rev, view: { name: 'roadmapScope', value: { milestones, slices: [slice] } } });
  };
}
test('Lead keeps the decision reply after a failed request and submits it once on success', async () => {
  followChat(CHAT);
  const screen = renderLeadChat();
  const update = await roadmapTurn(screen);
  update(1, true);
  const retry = () => textButton('Reply & continue');
  expect(retry().disabled).toBe(true);
  type('  Keep the first version  ', 'Reply');
  act(() => retry().click());
  const call = screen.callOf('pipeline.resolve');
  expect(call).toMatchObject({ projectId: 'p-a', call: { input: { sliceId: THIRD_SLICE, of: 'failure', settle: 'retry', note: 'Keep the first version' } } });
  expect(textButton('Approve as-is').disabled).toBe(true);
  await act(async () => void screen.say({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message: 'Retry failed' } }));
  expect(feedText()).toContain('Something went wrong on Relay’s side.');
  expect(feedText()).not.toContain('Retry failed');
  act(() => retry().click());
  await screen.answer('pipeline.resolve', { ok: true });
  expect(feedText()).not.toContain('Something went wrong on Relay’s side.');
  expect(retry().disabled).toBe(true);
  update(2, false);
  expect(maybeButton('Reply & continue')).toBeUndefined();
  act(() => screen.root.unmount());
  window.location.hash = '';
});
test('a live card row and a slice card open the slice slide-over in Lead Chat, and Open roadmap goes to exactly the card\'s items', async () => {
  const screen = renderLeadChat();
  await roadmapTurn(screen);
  act(() => textButton('Open roadmap').click());
  expect(window.location.hash).toBe(`#/p/p-a/work?tab=roadmap&milestone=${MILESTONE}&hl=${SLICE}%2C${OTHER_SLICE}&hlm=${MILESTONE}`);
  act(() => (document.querySelector(`[data-slice="${OTHER_SLICE}"] button`) as HTMLElement).click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  expect(screen.callOf('roadmap.item')?.call?.input).toEqual({ target: 'slice', sliceId: OTHER_SLICE });
  act(() => textButton('Open slice').click());
  expect(screen.callOf('roadmap.item')?.call?.input).toEqual({ target: 'slice', sliceId: THIRD_SLICE });
  expect(screen.sent.some((message) => message.view?.name === 'slice' && message.view.sliceId === THIRD_SLICE)).toBe(true); // the live slide-over, not the plan-only fallback
  act(() => screen.root.unmount());
  window.location.hash = '';
});
test("live: a reply's footer shows its streamed turnMeta, unchanged by a later model pick, and a switch pending when the chat was left resumes to switched", async () => {
  const screen = renderLeadChat();
  const latest = (match: (message: Sent) => boolean) => screen.sent.findLast(match);
  /** The open chat's catch-up, its items and the `turnMeta` of the turns they ran on, drawn on the next frame. */
  const chunk = (seq: number, items: object[], turnMeta: object[] = []) => {
    const subId = latest((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq, stream: { name: 'chat', chunk: { items, more: false, turnMeta } } });
    screen.flush();
  };
  const open = async (rev: number) => {
    const subId = latest((message) => message.view?.name === 'chats')?.subId;
    screen.say({ type: 'view.patch', subId, rev, view: { name: 'chats', value: { chats: [summary('idle')], folders: [], more: false } } });
    await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  };
  const moved = (status: string) => ({
    kind: 'model_switch', id: 3, ordinal: 3, turnId: null, at: 0, streaming: false,
    fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5.5', reason: 'you_chose', status,
  });
  const ran = {
    turnId: 1, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 4_000, waitMs: 0,
    inputTokens: 900, outputTokens: 120, cacheReadTokens: 100, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null,
    telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
  };
  const footer = () => document.querySelector('[data-reply-footer]')?.textContent;
  const divider = () => document.querySelector('[data-model-switch]')?.textContent;
  const shown = 'Opus · Medium· 4.0s· 900 in / 120 out· 10% cache';
  await open(1);
  chunk(1, [item(1, 'user_message', 'Plan it'), item(2, 'assistant_message', 'Planned.'), moved('pending')], [ran]);
  expect(footer()).toBe(shown);
  expect(divider()).toContain('Context handoff pending');
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')])]);
  openPicker();
  act(() => menuItem('GPT-5.5').click());
  act(() => textButton('Switch').click());
  await screen.answer('chat.update', { ok: true });
  expect(button('Model and effort').textContent).toContain('GPT-5.5');
  expect(footer()).toBe(shown);
  // left while the switch was pending and opened again: the stream resumes just before it, so its update arrives
  act(() => screen.root.unmount());
  const again = screen.mount();
  await open(2);
  expect(divider()).toContain('Context handoff pending');
  expect(latest((message) => message.type === 'stream.sub')?.stream?.after).toBe(2);
  chunk(1, [moved('switched')]);
  expect(divider()).toContain('Switched to GPT-5.5');
  expect(footer()).toBe(shown);
  act(() => again.unmount());
});
const THREAD_USAGE = {
  asOfTurnId: 1, totalTurns: 1, totalInputTokens: 2_000, totalOutputTokens: 2_000, totalCacheReadTokens: 10_000, totalCacheWriteTokens: 0, totalCostUsd: 0, hasPartialTelemetry: false,
  byModel: [{ runner: 'claude' as const, model: 'opus', turns: 1, inputTokens: 2_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 0, costUsd: 0, partialTurns: 0 }],
};
const compacting = (id: number, turnId: number) => ({
  id, ordinal: id, at: 0, turnId, kind: 'model_switch', reason: 'compacted', fromRunner: 'claude', toRunner: 'claude',
  fromModel: 'opus', toModel: 'opus', streaming: true, status: 'pending',
});
const nativeHandoff = { strategy: 'native_compact', beforeTokens: 190000, carriedTokens: null, droppedTurns: 1, droppedToolCalls: 0, attachedDocs: [] };
test('leaving after the compact turn reports done resumes its divider and context update', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  const measured = { ...turnMeta(1), contextUsed: 190_000, contextSize: 200_000 };
  const pending = compacting(3, 2);
  streamChunk(screen, 3, [item(2, 'assistant_message', 'Planned.'), pending], [measured, { ...turnMeta(2), state: 'running' }]);
  streamChunk(screen, 4, [pending], [turnMeta(2)]);
  expect(document.querySelector('[data-model-switch]')?.textContent).toBe('Compacting conversation…');
  expect(button('Context 95% used')).toBeTruthy();
  act(() => screen.root.unmount());
  const again = screen.mount();
  const subId = screen.sent.findLast((message) => message.view?.name === 'chats')?.subId;
  screen.say({ type: 'view.patch', subId, rev: 2, view: { name: 'chats', value: { chats: [summary('idle')], folders: [], more: false } } });
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const resume = screen.sent.findLast((message) => message.type === 'stream.sub')?.stream?.after;
  expect(resume).toBe(2);
  streamChunk(screen, 1, [{ ...pending, streaming: false, status: 'switched', handoff: nativeHandoff }], [turnMeta(2)]);
  expect(document.querySelectorAll('[data-model-switch]')).toHaveLength(1);
  expect(document.querySelector('[data-model-switch] button')?.textContent).toBe('Compacted');
  expect(button('Compacted · updates on next reply')).toBeTruthy();
  act(() => again.unmount());
});
test("live: the composer keeps each chat's context meter, Compact, sent history and unsent draft through switching chats and reopening the screen", async () => {
  screenWidth(true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); // the meter's tooltip measures its arrow
  const screen = renderLeadChat();
  const calls = (name: string) => screen.sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const box = () => document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement;
  const key = (name: string) => act(() => void box().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
  const meter = () => document.querySelector('[data-context-meter]');
  const read = (rev: number, draftText: string) => {
    const subId = screen.sent.findLast((message) => message.view?.name === 'chats')?.subId;
    screen.say({ type: 'view.patch', subId, rev, view: { name: 'chats', value: { chats: [summary('idle'), { ...summary('idle'), sessionId: FRESH }], folders: [], more: false } } });
    return screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' }, draftText, context: { used: 150_000, size: 200_000, quality: 'full' }, threadUsage: THREAD_USAGE });
  };
  const caughtUp = (turnMeta: object[] = []) => {
    const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Plan it')], more: false, turnMeta } } });
    screen.flush();
  };
  // opened: its saved draft back in the box, its context as read, its sent history asked for once
  await read(1, 'half a thought');
  caughtUp();
  expect(box().value).toBe('half a thought');
  expect(meter()?.getAttribute('aria-label')).toBe('Context 75% used');
  expect(calls('chat.sentHistory')).toEqual([{ sessionId: CHAT, limit: 50 }]);
  caughtUp([{ turnId: 1, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: 190_000, contextSize: 200_000, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null }]);
  act(() => (meter() as HTMLButtonElement).click());
  expect(document.querySelector('[data-thread-usage]')!.textContent).toContain('Thread total · 12k in / 2k out');
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent === 'View usage')).toBe(true);
  const compact = () => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.includes('Compact'))!;
  const dividers = () => Array.from(document.querySelectorAll('[data-model-switch]')).map((each) => each.textContent);
  act(() => compact().click());
  expect(calls('chat.compact')).toEqual([{ sessionId: CHAT }]);
  // shown before the call is answered, with the popover out of the way; a refusal takes it back
  expect(dividers()).toEqual(['Compacting conversation…']);
  expect(document.querySelector('[data-thread-usage]')).toBeNull();
  await act(async () => void screen.say({ type: 'rpc.error', callId: screen.callOf('chat.compact')?.callId, error: { code: 'failed', message: 'no slot' } }));
  expect(dividers()).toEqual([]);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  act(() => (meter() as HTMLButtonElement).click());
  act(() => compact().click());
  await screen.answer('chat.compact', { turnId: 2 });
  expect(dividers()).toEqual(['Compacting conversation…']);
  const pending = compacting(2, 2);
  streamChunk(screen, 2, [pending], [{ ...turnMeta(2), state: 'running' }]);
  expect(document.querySelector('[data-model-switch]')?.textContent).toBe('Compacting conversation…');
  expect(dividers()).toHaveLength(1);
  act(() => (meter() as HTMLButtonElement).click());
  expect(textButton('Compacting…').disabled).toBe(true);
  const done = { ...pending, streaming: false, status: 'switched', handoff: nativeHandoff };
  streamChunk(screen, 3, [done], [turnMeta(2)]);
  expect(document.querySelectorAll('[data-model-switch]')).toHaveLength(1);
  expect(document.querySelector('[data-model-switch] button')?.textContent).toBe('Compacted');
  expect(document.querySelector('[data-context-summary]')?.textContent).toBe('Compacted · updates on next reply');
  streamChunk(screen, 4, [{ ...done, id: 3, ordinal: 3, turnId: 3, handoff: { ...nativeHandoff, strategy: 'fresh_handoff', carriedTokens: 10000 } }], [turnMeta(3)]);
  expect(document.querySelector('[data-context-summary]')?.textContent).toContain('(5%) · approx.');
  streamChunk(screen, 5, [{ ...done, id: 4, ordinal: 4, turnId: 4 }], [{ ...turnMeta(4), contextUsed: 40000, contextSize: 200000 }]);
  expect(meter()?.getAttribute('aria-label')).toBe('Context 20% used');
  await press(type('Ship it'));
  await screen.answer('chat.send', { ok: true });
  await screen.answer('chat.sentHistory', { messages: ['Earlier'], more: false });
  key('ArrowUp');
  expect(box().value).toBe('Ship it');
  key('ArrowUp');
  expect(box().value).toBe('Earlier');
  key('ArrowDown');
  key('ArrowDown');
  expect(box().value).toBe('');
  const lastResume = () => screen.sent.findLast((message) => message.type === 'stream.sub')?.stream?.after;
  const leaving = compacting(5, 5);
  streamChunk(screen, 6, [leaving], [{ ...turnMeta(5), state: 'running' }]);
  type('unsent');
  followChat(FRESH);
  expect(calls('chat.update').at(-1)).toEqual({ set: 'draft', sessionId: CHAT, text: 'unsent' });
  await screen.answer('chat.update', { ok: true }); // the next save waits its turn behind this one
  followChat(CHAT);
  expect(box().value).toBe('');
  await read(2, 'unsent');
  expect(lastResume()).toBe(4);
  expect(document.querySelector('[data-model-switch="pending"]')?.textContent).toBe('Compacting conversation…');
  act(() => (meter() as HTMLButtonElement).click());
  expect(textButton('Compacting…').disabled).toBe(true);
  streamChunk(screen, 1, [{ ...leaving, streaming: false }], [{ ...turnMeta(5), state: 'failed' }]);
  expect(document.querySelector('[data-model-switch="pending"]')).toBeNull();
  expect(textButton('Compact').disabled).toBe(false);
  expect(box().value).toBe('unsent');
  expect(calls('chat.sentHistory')).toEqual([CHAT, FRESH, CHAT].map(sessionId => ({ sessionId, limit: 50 })));
  // closing the screen saves the draft; reopening it reads it back
  type('last words');
  act(() => screen.root.unmount());
  expect(calls('chat.update').at(-1)).toEqual({ set: 'draft', sessionId: CHAT, text: 'last words' });
  const again = screen.mount();
  await read(3, 'last words');
  expect(lastResume()).toBe(5);
  expect(box().value).toBe('last words');
  act(() => again.unmount());
});

/** The open chat's next stream chunk: its items and the `turnMeta` of their turns, drawn on the next frame. */
function streamChunk(screen: ReturnType<typeof renderLeadChat>, seq: number, items: object[], turnMeta: object[] = []) {
  const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
  screen.say({ type: 'stream.delta', subId, seq, stream: { name: 'chat', chunk: { items, more: false, turnMeta } } });
  screen.flush();
}
const turnMeta = (turnId: number, replacedKind: string | null = null, supersedesTurnId: number | null = null) => ({
  turnId, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: 'full', replacedKind, supersedesTurnId,
});
const inTurn = (turnId: number, entry: ReturnType<typeof item>) => ({ ...entry, turnId });
test('the toolbar search focuses its input; it searches this chat once typing pauses, counts and lists its matches newest first, and Enter jumps the feed to each, without snapping back to the end', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const snaps: number[] = [];
  let scrolled: () => void = () => undefined;
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(6_000);
  (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = function scrollTo(this: HTMLElement, { top }: { top: number }) {
    Object.defineProperty(this, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => void snaps.push(value) });
    scrolled = () => void this.dispatchEvent(new Event('scroll'));
  };
  const screen = renderLeadChat();
  await openChat(screen);
  const exchanges = Array.from({ length: 30 }, (_, index) => [item(10 + 2 * index, 'user_message', `Ask ${index}`), item(11 + 2 * index, 'assistant_message', `Reply ${index}`)]).flat();
  streamChunk(screen, 3, exchanges);
  act(() => button('Search this chat').click());
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Search messages');
  const box = document.querySelector('input[aria-label="Search messages"]') as HTMLInputElement;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => (setValue?.call(box, 'Reply'), box.dispatchEvent(new Event('input', { bubbles: true }))));
  expect(screen.callOf('chat.search')).toBeUndefined(); // nothing is asked until typing pauses
  act(() => void vi.advanceTimersByTime(150));
  expect(screen.callOf('chat.search')?.call?.input).toEqual({ sessionId: CHAT, query: 'Reply' });
  const match = (itemId: number, snippet: string) => ({ itemId, ordinal: itemId, turnId: 1, kind: 'assistant_message', at: 0, snippet });
  await screen.answer('chat.search', { matches: [match(51, 'Reply 20'), match(13, 'Reply 1')], total: 2 });
  const count = () => document.querySelector('section[aria-label="Search this chat"] [role="status"]')?.textContent;
  expect(count()).toBe('2 matches');
  expect(Array.from(document.querySelectorAll('ul[aria-label="Matches"] li')).map((each) => each.textContent)).toEqual(['LeadReply 20', 'LeadReply 1']);
  // Enter goes to the newest match: its exchange is scrolled to the middle of the feed
  snaps.length = 0;
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(count()).toBe('1 / 2');
  streamChunk(screen, 4, [item(70, 'assistant_message', 'Later')]);
  expect(snaps).toEqual([]);
  act(() => scrolled());
  // Shift + Enter cycles back round; Escape closes the bar
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })));
  expect(count()).toBe('2 / 2');
  act(() => scrolled());
  const picked = document.querySelector<HTMLButtonElement>('ul[aria-label="Matches"] button')!;
  act(() => (picked.focus(), picked.click()));
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })));
  expect(document.activeElement).toBe(box);
  act(() => void picked.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('input[aria-label="Search messages"]')).toBeNull();
  delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  scrollHeight.mockRestore();
  vi.useRealTimers();
  act(() => screen.root.unmount());
});
test('a match not loaded is jumped to by reading only the page around it, scrolled into view, then paged both ways from there, while live replies keep streaming and Scroll to latest returns to them', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = function scrollTo(this: HTMLElement, { top }: { top: number }) { this.scrollTop = top; };
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
  });
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' }, context: { used: 190000, size: 200000, quality: 'full' } });
  // end, far below where the page around a match will reach
  const tail = Array.from({ length: 29 }, (_, index) => [item(843 + 2 * index, 'user_message', `Ask ${index}`), item(844 + 2 * index, 'assistant_message', `Late ${index}`)]).flat();
  const subId = screen.subOf('chat');
  screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items: [...tail, item(901, 'user_message', 'Ask late'), item(902, 'assistant_message', 'Reply late')], more: false, hasMoreBefore: true } } });
  screen.flush();
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })));
  const box = document.querySelector('input[aria-label="Search messages"]') as HTMLInputElement;
  act(() => (Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box, 'parser'), box.dispatchEvent(new Event('input', { bubbles: true }))));
  act(() => void vi.advanceTimersByTime(150));
  await screen.answer('chat.search', { matches: [{ itemId: 12, ordinal: 12, turnId: 1, kind: 'assistant_message', at: 0, snippet: 'Fix the parser' }], total: 1 });
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const transcripts = () => screen.sent.filter((message) => message.call?.name === 'chat.transcript').map((message) => message.call?.input);
  const aroundCall = screen.sent.find((message) => (message.call?.input as { around?: number } | undefined)?.around === 12);
  expect(aroundCall?.call?.input).toEqual({ sessionId: CHAT, around: 12, limit: 100 });
  expect(transcripts().every((input) => (input as { around?: number }).around === 12 || (input as { before?: number }).before === 843)).toBe(true);
  const page = Array.from({ length: 10 }, (_, index) => [item(1 + 2 * index, 'user_message', `Ask ${index}`), item(2 + 2 * index, 'assistant_message', index === 5 ? 'Fix the parser' : `Reply ${index}`)]).flat();
  await screen.answerCall(aroundCall, { items: page, more: false, hasMoreBefore: true, hasMoreAfter: true });
  expect(feedText()).toContain('Fix the parser');
  expect(feedText()).not.toContain('Reply late');
  const feed = document.querySelector<HTMLElement>('[role="list"]')!;
  expect(feed.scrollTop).toBeGreaterThan(0);
  // and paged both ways from where it landed: the page before the window and the page after it are read at once
  expect(transcripts()).toEqual(expect.arrayContaining([{ sessionId: CHAT, before: 1, limit: 100 }, { sessionId: CHAT, after: 20, limit: 100 }]));
  streamChunk(screen, 2, [item(903, 'assistant_message', 'Later')]);
  expect(feedText()).not.toContain('Later');
  const pending = compacting(904, 2);
  streamChunk(screen, 3, [pending], [{ ...turnMeta(2), state: 'running' }]);
  act(() => button('Context 95% used').click());
  expect(textButton('Compacting…').disabled).toBe(true);
  streamChunk(screen, 4, [{ ...pending, streaming: false, status: 'switched', handoff: nativeHandoff }], [turnMeta(2)]);
  expect(document.querySelector('[data-context-summary]')?.textContent).toBe('Compacted · updates on next reply');
  expect(textButton('Compact').disabled).toBe(false);
  expect(document.querySelector('[data-model-switch]')).toBeNull();
  act(() => button('Scroll to latest').click());
  expect(feedText()).toContain('Later');
  expect(feedText()).toContain('Compacted');
  delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  scrollHeight.mockRestore();
  vi.useRealTimers();
  act(() => screen.root.unmount());
});
test('Retry re-runs the latest reply and Edit sends the latest message edited; the replaced turns stay in the feed, muted and marked', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  const input = (name: string) => screen.callOf(name)?.call?.input;
  streamChunk(screen, 3, [], [turnMeta(1)]);
  // Retry while editing leaves the edit, whose turn it replaces
  act(() => textButton('Edit').click());
  act(() => textButton('Retry').click());
  expect(input('chat.retry')).toEqual({ sessionId: CHAT, turnId: 1 });
  expect(document.body.textContent).not.toContain('Editing last message');
  streamChunk(screen, 4, [inTurn(2, item(3, 'assistant_message', 'Planned again.'))], [turnMeta(1, 'retried'), turnMeta(2, null, 1)]);
  expect(feedText()).toContain('Planned.');
  expect(feedText()).toContain('Planned again.');
  expect(Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.trim() === 'Retry')).toHaveLength(1);
  // Edit puts the message in the box under a banner; Cancel leaves it, and Send replaces the retried turn
  const box = () => document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement;
  act(() => textButton('Edit').click());
  expect(box().value).toBe('Plan it');
  expect(document.body.textContent).toContain('Editing last message');
  act(() => textButton('Cancel').click());
  expect(box().value).toBe('');
  expect(document.body.textContent).not.toContain('Editing last message');
  act(() => textButton('Edit').click());
  await press(type('Plan it in two parts'));
  expect(input('chat.edit')).toEqual({ sessionId: CHAT, turnId: 2, text: 'Plan it in two parts', attachments: [] });
  expect(screen.callOf('chat.send')).toBeUndefined();
  await screen.answer('chat.edit', { turnId: 3 });
  expect(document.body.textContent).not.toContain('Editing last message');
  streamChunk(screen, 5, [inTurn(3, item(4, 'user_message', 'Plan it in two parts')), inTurn(3, item(5, 'assistant_message', 'Two parts.'))], [turnMeta(2, 'edited', 1), turnMeta(3, null, 2)]);
  for (const text of ['Plan it', 'Planned.', 'Planned again.', 'Plan it in two parts', 'Two parts.']) expect(feedText()).toContain(text);
  expect(feedText().match(/Edited/g)).toHaveLength(1);
  streamChunk(screen, 6, [inTurn(4, item(6, 'assistant_message', 'Compacted.'))], [turnMeta(4)]);
  act(() => textButton('Retry').click());
  expect(input('chat.retry')).toEqual({ sessionId: CHAT, turnId: 3 });
  act(() => screen.root.unmount());
});
const watched = (sent: readonly Sent[]) => sent.filter((message) => message.type === 'client.watching').map((message) => (message as { sessionId?: string | null }).sessionId);
const reads = (sent: readonly Sent[]) => sent.filter((message) => message.call?.name === 'chat.update').map((message) => message.call?.input);
test('the open chat is watched while its tab is visible, told again after a reconnect, and unwatched when hidden or left', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  expect(watched(screen.sent)).toEqual([CHAT]);
  setTab('hidden');
  expect(screen.sent.at(-1)).toEqual({ type: 'client.watching', projectId: null, sessionId: null });
  setTab('visible');
  screen.lose();
  screen.reopen();
  expect(watched(screen.sent)).toEqual([CHAT, null, CHAT, CHAT]);
  act(() => screen.root.unmount());
  expect(watched(screen.sent).at(-1)).toBeNull();
});
test('a Prototype Lead launched shows a card with its title and branch that opens it', async () => {
  const screen = renderLeadChat();
  await openChat(screen, true);
  const notice = (id: number, shown: object) => ({ id, ordinal: id, turnId: 1, at: 0, streaming: false, kind: 'notice', noticeKind: 'turn_artifact', state: null, text: JSON.stringify(shown) });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 2, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Try it'), notice(2, { type: 'prototype', sessionId: FRESH, title: 'Faster sign-in', branch: 'pair/faster-sign-in' })], more: false } } });
  screen.flush();
  expect(feedText()).toContain('Faster sign-in');
  expect(feedText()).toContain('pair/faster-sign-in');
  act(() => textButton('Open Prototype').click());
  expect(window.location.hash).toBe(projectHref('p-a', 'work', { view: 'worktrees', worktree: FRESH }));
  act(() => screen.root.unmount());
});
test('only a visible connected chat is marked read, including after following a chat link', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  const list = (rev: number, unread: { readonly open: boolean; readonly other: boolean }) =>
    screen.say({
      type: 'view.patch', subId: screen.subOf('chats'), rev,
      view: { name: 'chats', value: { chats: [{ ...summary('idle'), unread: unread.open }, { ...summary('idle'), sessionId: FRESH, title: 'Older', unread: unread.other }], folders: [], more: false } },
    });
  setTab('hidden');
  list(1, { open: true, other: true });
  expect(reads(screen.sent)).toEqual([]);
  // shown while the connection is down: the read waits for the reconnect, with no error
  screen.lose();
  setTab('visible');
  expect(reads(screen.sent)).toEqual([]);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  screen.reopen();
  expect(reads(screen.sent)).toEqual([]); // nothing has arrived yet, so there is no position to read up to
  const delivered = (items: object[]) => {
    const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items, more: false } } });
    screen.flush();
  };
  delivered([item(1, 'user_message', 'Plan it'), item(2, 'assistant_message', 'Planned.')]);
  expect(reads(screen.sent)).toEqual([{ set: 'read', sessionId: CHAT, upToOrdinal: 2 }]);
  list(2, { open: false, other: true });
  followChat(FRESH);
  expect(watched(screen.sent).at(-1)).toBe(FRESH);
  expect(reads(screen.sent)).toHaveLength(1); // nothing of the chat followed to has arrived yet
  delivered([item(9, 'assistant_message', 'Older reply.')]);
  expect(reads(screen.sent).at(-1)).toEqual({ set: 'read', sessionId: FRESH, upToOrdinal: 9 });
  act(() => screen.root.unmount());
});
test('expanding a truncated tool call in Lead Chat requests chat.itemBlob with its sessionId, itemId and projectId and renders the full output', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  const cut = {
    kind: 'tool_call', id: 4, ordinal: 4, turnId: 2, at: 0, streaming: false,
    callId: 'c4', title: 'npm test', toolKind: 'execute', state: 'completed',
    output: 'preview only', outputBlobHash: 'd'.repeat(64), outputTruncated: true,
  };
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 3,
    stream: { name: 'chat', chunk: { items: [inTurn(2, item(3, 'user_message', 'Run checks')), cut, inTurn(2, item(5, 'assistant_message', 'All green.'))], more: false } },
  });
  screen.flush();
  act(() => textButton('1 step').click());
  expect(screen.callOf('chat.itemBlob')).toBeUndefined();
  act(() => textButton('Ran npm test').click());
  const call = screen.callOf('chat.itemBlob');
  expect(call).toMatchObject({ projectId: 'p-a', call: { name: 'chat.itemBlob', input: { sessionId: CHAT, itemId: 4 } } });
  await screen.answerCall(call, { text: 'full test log output' });
  expect(feedText()).toContain('full test log output');
  expect(feedText()).not.toContain('preview only');
  act(() => screen.root.unmount());
});
test('answering an owner-input panel mid-turn settles on the card, never surfaces in the Queued bar alongside queued prose, and updates with the true server outcome', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  screen.chats('running', 2);
  const approval = {
    kind: 'question', id: 4, ordinal: 4, turnId: 1, at: 0, streaming: false,
    title: 'Remove slice "Board"?', questionKind: 'approval', state: 'open', answer: null,
    options: [{ id: '1', label: 'Remove slice' }, { id: '2', label: 'Cancel' }],
  };
  const queued = [{ turnId: 7, text: 'Then check docs', attachments: [], at: 0, steer: false }];
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 3,
    stream: { name: 'chat', chunk: { items: [approval, inTurn(2, item(5, 'user_message', 'Keep going'))], more: false, queued } },
  });
  screen.flush();
  const bar = () => document.querySelector('section[aria-label="Queued"]');
  expect(bar()?.textContent).toContain('Then check docs');
  expect(feedText()).toContain('Needs approval');
  const option = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.includes('Remove slice'));
  act(() => option?.click());
  const sendCall = screen.callOf('chat.send');
  expect(sendCall?.call?.input).toEqual({ kind: 'answer', sessionId: CHAT, answers: { 'Remove slice "Board"?': 'Remove slice' }, cardIds: [4] });
  await screen.answerCall(sendCall, { ok: true });
  expect(feedText()).toContain('Approved· Remove slice');
  // Engine streams the settled card (and later its execution outcome) with no answer turn in queued and no duplicate user_message bubble.
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 4,
    stream: { name: 'chat', chunk: { items: [{ ...approval, state: 'answered', answer: 'Remove slice — removed' }], more: false, queued } },
  });
  screen.flush();
  expect(bar()?.textContent).toContain('Then check docs');
  expect(bar()?.textContent).not.toContain('Remove slice');
  expect(feedText()).toContain('Approved· Remove slice — removed');
  expect(feedText()).not.toContain('Answer: Remove slice');
  act(() => screen.root.unmount());
});
const OTHER_MILESTONE = '11111111-0000-4000-8000-000000000001';
const releaseRow = (over: object = {}) => ({
  releaseId: 'rel-1', milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'Web shell', version: 'v1.2.0', state: 'awaiting_gate', notes: '', notYet: false, notYetNote: null,
  steps: [], lastError: null, publishPhase: null, commitId: null, releasedAt: null, updatedAt: 0, ...over,
});
const releaseApproval = (state: 'open' | 'settled', answer: string | null) => ({
  kind: 'question', id: 2, ordinal: 2, turnId: 1, at: 5_000, streaming: false, title: 'Release milestone "Web shell"?', questionKind: 'approval', state, answer,
  options: [{ id: '1', label: 'Release' }], binding: { kind: 'release', id: MILESTONE },
});
const sliceApproval = (state: 'open' | 'settled', answer: string | null) => ({
  kind: 'question', id: 4, ordinal: 4, turnId: 1, at: 5_000, streaming: false, title: 'Remove slice "Board"?', questionKind: 'approval', state, answer,
  options: [{ id: '1', label: 'Remove slice' }], binding: { kind: 'slice', id: SLICE },
});
const releaseCard = (milestoneId: string, title: string) => fenced({ type: 'release', milestoneId, title, stats: [] });

/** A turn whose release approval is a tool card, with a slice approval beside it and an answer repeating the release as markdown cards. */
async function releaseTurn(screen: ReturnType<typeof renderLeadChat>, approvals: readonly object[]) {
  await openChat(screen, true);
  const reply = item(3, 'assistant_message', [releaseCard(MILESTONE, 'Static twin'), releaseCard(OTHER_MILESTONE, 'Other release')].join('\n\n'));
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 2, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Ship it'), ...approvals, reply], more: false } } });
  screen.flush();
  let rev = 0;
  return (releases: readonly object[]) => screen.say({ type: 'view.patch', subId: screen.subOf('releases'), rev: (rev += 1), view: { name: 'releases', value: { releases } } });
}
test('a tool-posted release approval is one live card that follows the releases view, decides and retries over the wire and links to Releases; a markdown card of its milestone is not drawn twice', async () => {
  const screen = renderLeadChat();
  const show = await releaseTurn(screen, [releaseApproval('open', null)]);
  expect(screen.sent.filter((message) => message.view?.name === 'releases')).toHaveLength(1);
  expect(feedText()).not.toContain('Static twin');
  expect(feedText()).toContain('Other release'); // another milestone's markdown card stays
  expect(feedText()).not.toContain('Needs approval'); // the release card is not a wizard question
  show([releaseRow()]);
  expect(feedText()).toContain('Needs approval');
  act(() => textButton('Publish').click());
  const decide = screen.callOf('release.decide');
  expect(decide).toMatchObject({ projectId: 'p-a', call: { name: 'release.decide', input: { releaseId: 'rel-1', decision: 'go' } } });
  await screen.answerCall(decide, { ok: true });
  // the engine settles the approval as its release starts; the card goes on following the release
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 3,
    stream: { name: 'chat', chunk: { items: [{ ...releaseApproval('settled', 'Releasing'), releaseOutcome: 'releasing' }], more: false } },
  });
  screen.flush();
  show([releaseRow({ state: 'held', publishPhase: 'push', lastError: 'docker push refused' })]);
  expect(feedText()).toContain('Release couldn’t be published');
  act(() => textButton('Try again').click());
  expect(screen.callOf('release.decide')).toMatchObject({ projectId: 'p-a', call: { input: { releaseId: 'rel-1', decision: 'retry' } } });
  show([releaseRow({ state: 'released', releasedAt: 6_000, commitId: 'abcdef1234567890' })]);
  const strip = document.querySelector<HTMLElement>('[role="list"] details:not([open]) > summary');
  expect(strip?.textContent).toContain('Released v1.2.0');
  act(() => strip?.click());
  act(() => textButton('Releases').click());
  expect(window.location.hash).toBe('#/p/p-a/releases');
  window.location.hash = '';
  expect(screen.sent.filter((message) => message.view?.name === 'releases')).toHaveLength(1);
  act(() => screen.root.unmount());
});
test("an approval settled elsewhere clears \"Needs approval\", and a release dismissed on the Releases screen shows Dismissed on its chat card", async () => {
  const screen = renderLeadChat();
  const show = await releaseTurn(screen, [releaseApproval('open', null), sliceApproval('open', null)]);
  show([releaseRow()]);
  expect(feedText()).toContain('Needs approval');
  show([]);
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 3,
    stream: { name: 'chat', chunk: { items: [releaseApproval('settled', 'Dismissed'), sliceApproval('settled', 'Slice removed elsewhere')], more: false } },
  });
  screen.flush();
  expect(feedText()).not.toContain('Needs approval');
  expect(feedText()).toContain('Dismissed: these slices were not released.');
  act(() => screen.root.unmount());
});
const options = () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
const chosen = () => options().find((option) => option.getAttribute('aria-selected') === 'true')?.textContent ?? '';
const key = (box: HTMLTextAreaElement, name: string) => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })));
const listed = (workflow: (typeof DEFAULT_WORKFLOW_TEMPLATES)[keyof typeof DEFAULT_WORKFLOW_TEMPLATES], scope = 'global') => ({ workflow: { id: `w-${workflow.slug}`, ...workflow }, scope, overridden: false });
/** The workflows in effect for the project: the host's, and a thinking one of the project's own. */
const projectWorkflows = (...rows: object[]) => ({ type: 'view.patch', rev: 1, view: { name: 'projectWorkflows', value: { workflows: rows } } });
const AUDIT = { ...DEFAULT_WORKFLOW_TEMPLATES.research, slug: 'audit', title: 'Audit' };
test('/ at column 0 opens the command menu: /compact is disabled and skipped while Lead replies, /workflow picks a thinking playbook under a live hint and runs it on its brief; a path is sent as text and an unknown command says so inline', async () => {
  const screen = renderLeadChat();
  const { sent, callOf, say, subOf } = screen;
  await openChat(screen);
  screen.chats('running', 2);
  say({ ...projectWorkflows(listed(DEFAULT_WORKFLOW_TEMPLATES.feature), listed(DEFAULT_WORKFLOW_TEMPLATES.research), listed(DEFAULT_WORKFLOW_TEMPLATES.architecture), listed(AUDIT, 'project')), subId: subOf('projectWorkflows') });
  const box = type('/');
  expect(document.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('Commands');
  expect(options().map((option) => option.textContent?.split(/[[A-Z]/)[0])).toEqual(['/workflow', '/abtest', '/btw', '/status', '/usage', '/compact', '/preview', '/new']);
  const compact = options()[5]!;
  expect(compact.getAttribute('aria-disabled')).toBe('true');
  await key(box, 'ArrowDown');
  await key(box, 'ArrowDown');
  await key(box, 'ArrowDown');
  await key(box, 'ArrowDown');
  await key(box, 'ArrowDown'); // past the disabled /compact
  expect(chosen()).toContain('/preview');
  expect(box.getAttribute('aria-activedescendant')).toBe(options()[6]!.id);
  await key(box, 'Escape');
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  type('/w');
  expect(document.querySelector('[role="listbox"]')).toBeNull(); // closed until its / is gone
  type('');
  type('/wo');
  await key(box, 'Tab');
  expect(box.value).toBe('/workflow ');
  expect(document.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('Playbooks');
  expect(Array.from(document.querySelectorAll('[data-slash-hint] [data-state]')).map((arg) => arg.getAttribute('data-state'))).toEqual(['current', 'todo']);
  await key(box, 'Enter');
  expect(box.value).toBe('/workflow research ');
  type('/workflow research Design @M36 cleanly');
  expect(Array.from(document.querySelectorAll('[data-slash-hint] [data-state]')).map((arg) => arg.getAttribute('data-state'))).toEqual(['done', 'current']);
  await press(box);
  expect(callOf('pipeline.runWorkflow')?.call?.input).toEqual({ slug: 'research', objective: 'Design @M36 cleanly', sessionId: CHAT, initiatedBy: 'owner' });
  await screen.answer('pipeline.runWorkflow', { runId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' });
  expect(box.value).toBe('');
  await press(type('/home/me/notes.md is broken'));
  expect(callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: '/home/me/notes.md is broken' });
  await screen.answer('chat.send', { ok: true });
  const sends = sent.filter((message) => message.call?.name === 'chat.send').length;
  await press(type('/deploy now'));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('No command /deploy. Type / to see the commands.');
  expect(sent.filter((message) => message.call?.name === 'chat.send')).toHaveLength(sends);
  act(() => screen.root.unmount());
});
const abTestCard = () => document.querySelector<HTMLElement>('section[aria-label="A/B test"]');
const abTestSlices = [
  { sliceId: SLICE, code: 'M48/01', title: 'Runner', landedFrom: 'a1', landedTo: 'b2', hasControl: true },
  { sliceId: OTHER_SLICE, code: 'M48/02', title: 'Parser', landedFrom: 'b2', landedTo: 'c3', hasControl: true },
];
test('/abtest opens the A/B picker over the composer on the project\'s delivery workflows, ticks the @-mentioned slices, starts the replay into this chat as the owner and closes; Escape dismisses it', async () => {
  Element.prototype.scrollIntoView = () => undefined; // the workflow Select scrolls its chosen option into view
  const screen = renderLeadChat();
  const { callOf, say, subOf, answer } = screen;
  await openChat(screen);
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')])]);
  say({ ...projectWorkflows(listed(DEFAULT_WORKFLOW_TEMPLATES.feature), listed(DEFAULT_WORKFLOW_TEMPLATES.research), listed(AUDIT, 'project')), subId: subOf('projectWorkflows') });
  // typed in full, Enter runs it; nothing is sent to Lead
  const box = type('/abtest');
  await press(box);
  expect(abTestCard()?.querySelector('[role="combobox"]')?.textContent).toBe('Feature');
  expect(box.value).toBe('');
  expect(callOf('chat.send')).toBeUndefined();
  expect(callOf('pipeline.abTest')?.call?.input).toEqual({ op: 'candidates', workflowSlug: 'feature', stepName: 'build' });
  await answer('pipeline.abTest', { op: 'candidates', slices: abTestSlices });
  expect(abTestCard()?.textContent).toContain('Parser');
  await key(box, 'Escape');
  expect(abTestCard()).toBeNull();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // the mention search waits for typing to rest
  type('/abtest @M48/0');
  act(() => void vi.advanceTimersByTime(1000));
  vi.useRealTimers();
  await answer('roadmap.search', { candidates: [{ kind: 'slice', sliceId: OTHER_SLICE, milestoneId: MILESTONE, code: 'M48/02', title: 'Parser' }] });
  await key(box, 'Enter');
  expect(box.value).toBe('/abtest @M48/02 ');
  await press(box);
  await answer('pipeline.abTest', { op: 'candidates', slices: abTestSlices });
  expect(Array.from(abTestCard()!.querySelectorAll('[role="checkbox"]')).map((each) => each.getAttribute('aria-checked'))).toEqual(['false', 'true']);
  act(() => abTestCard()!.querySelector<HTMLButtonElement>('button[aria-label="Model and effort"]')!.click());
  act(() => menuItem('GPT-5.5').click());
  closeMenu();
  await act(async () => textButton('Start replay').click());
  expect(callOf('pipeline.abTest')?.call?.input).toEqual({
    op: 'start', workflowSlug: 'feature', stepName: 'build', challenger: { runner: 'codex', model: 'gpt-5.5', effort: 'medium' }, sliceIds: [OTHER_SLICE], sessionId: CHAT, initiatedBy: 'owner',
  });
  await answer('pipeline.abTest', { op: 'start', runId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' });
  expect(abTestCard()).toBeNull();
  act(() => screen.root.unmount());
});
test('/btw streams a side answer into a dashed card off the thread, with Stop, Copy and Esc; /status shows a live snapshot with Quick Compact and writes nothing; /preview opens the preview', async () => {
  const BTW = '22222222-3333-4444-8555-666666666666';
  const screen = renderLeadChat();
  const { sent, callOf, say, subOf, flush } = screen;
  await openChat(screen);
  const box = await (async () => { const typed = type('/btw why is CI slow?'); await press(typed); return typed; })();
  expect(callOf('chat.btw')?.call?.input).toEqual({ sessionId: CHAT, question: 'why is CI slow?' });
  await screen.answer('chat.btw', { btwSessionId: BTW });
  expect(box.value).toBe('');
  const card = () => document.querySelector('section[aria-label="Side question"]');
  const btwSub = sent.findLast((message) => message.type === 'stream.sub');
  expect(btwSub).toMatchObject({ stream: { name: 'chat', sessionId: BTW } });
  const answer = (seq: number, streaming: boolean) => {
    say({ type: 'stream.delta', subId: btwSub?.subId, seq, stream: { name: 'chat', chunk: { items: [{ ...item(1, 'assistant_message', 'The cache is cold.'), streaming }], more: false } } });
    flush();
  };
  answer(1, true);
  expect(card()?.textContent).toContain('The cache is cold.');
  act(() => button('Stop').click());
  expect(callOf('chat.end')?.call?.input).toEqual({ how: 'stop', sessionId: BTW });
  answer(2, false);
  expect(document.querySelector('button[aria-label="Stop"]')).toBeNull();
  expect(button('Copy the answer')).toBeDefined();
  await key(box, 'Escape');
  expect(card()).toBeNull();
  expect(sent.filter((message) => message.call?.name === 'chat.end')).toHaveLength(1); // a finished answer is left as it ended
  const calls = sent.filter((message) => message.call !== undefined).length;
  type('/status');
  await press(box); // typed out whole, Enter runs it rather than choosing it again
  const status = () => document.querySelector('section[aria-label="Status"]');
  const running = { sliceId: SLICE, milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'M6', title: 'Composer', state: 'active', hold: null, nextRetryAt: null, currentStep: 'build', workflowSlug: 'feature', queuedSeq: null, updatedAt: 0 };
  say({ type: 'view.patch', subId: subOf('workRail'), rev: 1, view: { name: 'workRail', value: { active: [running], queued: [], playbooks: [], gates: [] } } });
  say({ type: 'view.patch', subId: subOf('baseline'), rev: 1, view: { name: 'baseline', value: { standing: 'failing', checkedAt: null } } });
  const snapshot = status()?.textContent;
  expect(snapshot).toContain('1 running · 0 need you · 0 queued');
  for (const word of ['Main branch checks', 'Ask Lead to fix', 'Run checks again']) expect(snapshot).toContain(word);
  expect(sent.filter((message) => message.call !== undefined)).toHaveLength(calls);
  act(() => textButton('Quick Compact').click());
  expect(callOf('chat.compact')?.call?.input).toEqual({ sessionId: CHAT });
  expect(status()).toBeNull();
  expect(feedText()).toContain('Compacting conversation…');
  await press(type('/usage'));
  expect(callOf('global.usage.summary')).toMatchObject({ call: { input: { days: 7 } } });
  act(() => textButton('30d').click());
  expect(callOf('global.usage.summary')?.call?.input).toEqual({ days: 30 });
  act(() => button('Refresh usage').click());
  expect(callOf('global.subscriptions.change')).toMatchObject({ call: { input: { op: 'refreshUsage', force: true } } });
  act(() => void document.querySelector('section[aria-label="Usage"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('section[aria-label="Usage"]')).toBeNull();
  expect(callOf('chat.open')).toBeUndefined();
  await press(type('/preview'));
  expect(window.location.hash).toBe('#/p/p-a/preview');
  window.location.hash = '';
  act(() => screen.root.unmount());
});
test('clicking a reply or reminder card in the Inbox jumps to and highlights its message, switching to its chat first', async ({ onTestFinished }) => {
  screenWidth(true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  window.location.hash = '#/p/p-a/lead?panel=inbox';
  let scrolls = 0;
  (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = function scrollTo(this: HTMLElement, { top }: { top: number }) { scrolls += 1; this.scrollTop = top; };
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
  });
  const screen = renderLeadChat();
  onTestFinished(() => {
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    scrollHeight.mockRestore();
    act(() => screen.root.unmount());
  });
  const otherSummary = { sessionId: FRESH, title: 'Ship M6', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 };
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [summary('idle'), otherSummary], folders: [], more: false } } });
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 1,
    stream: { name: 'chat', chunk: { items: [item(90, 'user_message', 'Latest'), item(91, 'assistant_message', 'Done.')], more: false, hasMoreBefore: true } },
  });
  screen.flush();
  const card = (entityId: string, sessionId: string, title: string, occurrence: string) => ({
    kind: 'chat', entityId, occurrence, title, subtitle: 'New reply', occurredAt: 1, readAt: null, sessionId,
    priority: 'normal', badge: 'Reply', canDismiss: true, canSnooze: true, alertKey: 'highReminder', actions: [{ verb: 'open', label: 'Open chat' }],
  });
  screen.say({ type: 'view.patch', subId: screen.subOf('inbox'), rev: 1, view: { name: 'inbox', value: {
    items: [card('stored', CHAT, 'Newest reply', '92'), card(CHAT, CHAT, 'Colour reply', '13'), card(FRESH, FRESH, 'Release reply', '24')], counts: { high: 0, normal: 0, low: 0 }, more: [], snoozed: [],
  } } });
  expect(sheetTitle()).toBe('Inbox');
  const needRow = (title: string) => sheet()!.querySelector<HTMLButtonElement>(`[aria-label="Show in chat: ${title}"]`)!;

  const followInbox = (at: string) => act(() => navigate(projectHref('p-a', 'lead', { chat: CHAT, at, panel: 'inbox' })));
  followInbox('1.5');
  expect(screen.sent.some(message => message.call?.name === 'chat.transcript' && 'around' in (message.call.input as object))).toBe(false);

  // A position kept from a turn that ended on an item no chat shows lies past the newest one: its reply is still found.
  act(() => needRow('Newest reply').click());
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Done.');

  // Already-open chat: jumps immediately to the unloaded reply and highlights it.
  followInbox('13');
  expect(window.location.hash).toBe('#/p/p-a/lead?panel=inbox');
  act(() => button('Close').click());
  expect(sheet()).toBeNull();
  const openAround = screen.sent.find((message) => message.call?.name === 'chat.transcript' && (message.call.input as { around?: number }).around === 13);
  expect(openAround?.call?.input).toEqual({ sessionId: CHAT, around: 13, limit: 100 });
  await screen.answerCall(openAround, { items: [inTurn(2, item(11, 'user_message', 'Start')), inTurn(2, item(13, 'assistant_message', 'Pick a colour.'))], more: false, hasMoreBefore: true, hasMoreAfter: true });
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Pick a colour.');

  // A search jump replaces the need jump for good: closing search neither scrolls back to the card nor highlights it.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => void vi.useRealTimers());
  act(() => button('Search this chat').click());
  const box = document.querySelector('input[aria-label="Search messages"]') as HTMLInputElement;
  act(() => (Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box, 'Start'), box.dispatchEvent(new Event('input', { bubbles: true }))));
  act(() => void vi.advanceTimersByTime(150));
  await screen.answer('chat.search', { matches: [{ itemId: 11, ordinal: 11, turnId: 2, kind: 'user_message', at: 0, snippet: 'Start' }], total: 1 });
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(document.querySelector('[data-highlighted]')).toBeNull();
  const scrolledBefore = scrolls;
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('input[aria-label="Search messages"]')).toBeNull();
  expect(document.querySelector('[data-highlighted]')).toBeNull();
  expect(scrolls).toBe(scrolledBefore);
  vi.useRealTimers();

  // Switching chats: waits until the target chat catches up before calling chat.transcript around its reply.
  act(() => navigate(projectHref('p-a', 'lead', { panel: 'inbox' }), { replace: true }));
  act(() => needRow('Release reply').click());
  expect(screen.sent.find((message) => message.call?.name === 'chat.transcript' && (message.call.input as { sessionId?: string }).sessionId === FRESH)).toBeUndefined();
  await screen.answer('chat.item', { chat: otherSummary, options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const freshSub = screen.sent.findLast((message) => message.type === 'stream.sub' && (message.stream as { sessionId?: string } | undefined)?.sessionId === FRESH)?.subId;
  screen.say({
    type: 'stream.delta', subId: freshSub, seq: 1,
    stream: { name: 'chat', chunk: { items: [item(80, 'user_message', 'Later')], more: false, hasMoreBefore: true } },
  });
  screen.flush();
  const otherAround = screen.sent.find((message) => message.call?.name === 'chat.transcript' && (message.call.input as { around?: number }).around === 24);
  expect(otherAround?.call?.input).toEqual({ sessionId: FRESH, around: 24, limit: 100 });
  await screen.answerCall(otherAround, {
    items: [inTurn(4, item(23, 'user_message', 'Ship it')), inTurn(4, item(24, 'assistant_message', 'Shipped.'))],
    more: false, hasMoreBefore: true, hasMoreAfter: true,
  });
  expect(document.querySelector('[data-highlighted]')?.textContent).toContain('Shipped.');
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function stubObjectUrls() {
  let seq = 0;
  const revoked: string[] = [];
  const create = vi.fn(() => `blob:shot-${++seq}`);
  const revoke = vi.fn((url: string) => { revoked.push(url); });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
  return { create, revoke, revoked };
}

function pickFiles(files: readonly File[]) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  return act(async () => void input.dispatchEvent(new Event('change', { bubbles: true })));
}

test('unsent attachments (completed, in-flight, and image previews) and the open chat survive LeadChat unmount and remount, revoking only on remove or send', async ({ onTestFinished }) => {
  const urls = stubObjectUrls();
  const pendingUpload = deferred<Response>();
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  let uploadCount = 0;
  vi.stubGlobal('fetch', (url: string) => {
    if (url.endsWith('/init')) return Promise.resolve(reply({ uploadId: `u${++uploadCount}` }));
    if (url.endsWith('/chunk')) return Promise.resolve(reply({}));
    // first file (done.png) finishes at once; second file (flight.png) stays in flight across navigation
    return uploadCount === 1
      ? Promise.resolve(reply({ path: 'uploads/u1/done.png' }))
      : pendingUpload.promise;
  });
  const screen = renderLeadChat();
  const otherSummary = { sessionId: FRESH, title: 'Older chat', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 };
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [summary('idle'), otherSummary], folders: [], more: false } } });
  // switch off the newest chat to FRESH before attaching
  followChat(FRESH);
  await screen.answer('chat.item', { chat: otherSummary, options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const freshSub = () => screen.sent.findLast((message) => message.type === 'stream.sub' && (message.stream as { sessionId?: string } | undefined)?.sessionId === FRESH)?.subId;
  screen.say({ type: 'stream.delta', subId: freshSub(), seq: 1, stream: { name: 'chat', chunk: { items: [], more: false } } });
  screen.flush();

  await pickFiles([new File(['a'], 'done.png', { type: 'image/png' })]);
  await pickFiles([new File(['b'], 'flight.png', { type: 'image/png' })]);
  expect(document.querySelector('[aria-label="Remove done.png"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Remove flight.png"]')).not.toBeNull();
  expect(document.querySelectorAll('[aria-label="Uploading"]')).toHaveLength(1);
  expect(urls.create).toHaveBeenCalledTimes(2);
  expect(urls.revoked).toEqual([]);

  // navigate away (unmount) and return (remount) on the same socket
  act(() => screen.root.unmount());
  expect(urls.revoked).toEqual([]);
  const again = screen.mount();
  onTestFinished(() => { act(() => again.unmount()); });
  screen.say({ type: 'view.patch', subId: screen.sent.findLast((message) => message.view?.name === 'chats')?.subId, rev: 2, view: { name: 'chats', value: { chats: [summary('idle'), otherSummary], folders: [], more: false } } });

  // exact non-latest chat and both chips (including preview URLs and in-flight spinner) are preserved
  expect(screen.sent.findLast((message) => message.type === 'stream.sub')?.stream).toMatchObject({ sessionId: FRESH });
  expect(document.querySelector('[aria-label="Remove done.png"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Remove flight.png"]')).not.toBeNull();
  expect(document.querySelectorAll('[aria-label="Uploading"]')).toHaveLength(1);
  expect(Array.from(document.querySelectorAll('img')).map((img) => img.getAttribute('src'))).toEqual(['blob:shot-1', 'blob:shot-2']);
  expect(urls.create).toHaveBeenCalledTimes(2);

  // in-flight upload finishes after remount
  await act(async () => { pendingUpload.resolve(reply({ path: 'uploads/u2/flight.png' })); });
  await act(async () => {});
  expect(document.querySelectorAll('[aria-label="Uploading"]')).toHaveLength(0);

  // removing one chip revokes only that preview URL
  await act(async () => button('Remove done.png').click());
  expect(urls.revoked).toEqual(['blob:shot-1']);
  expect(document.querySelector('[aria-label="Remove done.png"]')).toBeNull();

  // sending clears the remaining chip and revokes its preview URL
  await press(type('Check this'));
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: FRESH, text: 'Check this', attachments: ['uploads/u2/flight.png'] });
  await screen.answer('chat.send', { ok: true });
  expect(urls.revoked).toEqual(['blob:shot-1', 'blob:shot-2']);
  expect(document.querySelector('[aria-label="Remove flight.png"]')).toBeNull();
});

test('a new unsent chat keeps its selection and attached files across navigation, and clears them on send', async ({ onTestFinished }) => {
  const urls = stubObjectUrls();
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  vi.stubGlobal('fetch', (url: string) =>
    Promise.resolve(reply(url.endsWith('/init') ? { uploadId: 'unew' } : url.endsWith('/chunk') ? {} : { path: 'uploads/unew/draft.png' })),
  );
  const screen = renderLeadChat();
  const emptyChats = (rev: number) => screen.say({
    type: 'view.patch', subId: screen.sent.findLast((message) => message.view?.name === 'chats')?.subId,
    rev, view: { name: 'chats', value: { chats: [], folders: [], more: false } },
  });
  emptyChats(1);
  await pickFiles([new File(['img'], 'draft.png', { type: 'image/png' })]);
  expect(document.querySelector('[aria-label="Remove draft.png"]')).not.toBeNull();

  act(() => screen.root.unmount());
  expect(urls.revoked).toEqual([]);
  const again = screen.mount();
  onTestFinished(() => { act(() => again.unmount()); });
  emptyChats(2);
  expect(screen.sent.some((message) => message.type === 'stream.sub')).toBe(false);
  expect(document.querySelector('[aria-label="Remove draft.png"]')).not.toBeNull();
  expect(document.querySelector('img')?.getAttribute('src')).toBe('blob:shot-1');

  await press(type('Start fresh'));
  await screen.answer('chat.open', { sessionId: FRESH });
  await screen.answer('chat.send', { ok: true });
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: FRESH, text: 'Start fresh', attachments: ['uploads/unew/draft.png'] });
  expect(urls.revoked).toEqual(['blob:shot-1']);
  expect(document.querySelector('[aria-label="Remove draft.png"]')).toBeNull();
});

test('attachments stay isolated per chat across switches and none can be attached before the chat list resolves', async ({ onTestFinished }) => {
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  let seq = 0;
  vi.stubGlobal('fetch', (url: string) =>
    Promise.resolve(reply(url.endsWith('/init') ? { uploadId: `u${++seq}` } : url.endsWith('/chunk') ? {} : { path: `uploads/u${seq}/f.md` })),
  );
  const screen = renderLeadChat();
  onTestFinished(() => { act(() => screen.root.unmount()); });

  // no chat to belong to until the chats view resolves
  expect(document.querySelector<HTMLButtonElement>('[aria-label="Attach files"]')!.disabled).toBe(true);
  await pickFiles([new File(['e'], 'early.md')]);

  const otherSummary = { sessionId: FRESH, title: 'Other chat', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 };
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [summary('idle'), otherSummary], folders: [], more: false } } });
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });

  expect(document.querySelector('[aria-label="Remove early.md"]')).toBeNull();
  await pickFiles([new File(['p'], 'pending.md')]);
  expect(document.querySelector('[aria-label="Remove pending.md"]')).not.toBeNull();

  // switch to FRESH: CHAT's file does not leak
  followChat(FRESH);
  await screen.answer('chat.item', { chat: otherSummary, options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  expect(document.querySelector('[aria-label="Remove pending.md"]')).toBeNull();
  await pickFiles([new File(['o'], 'other.md')]);
  expect(document.querySelector('[aria-label="Remove other.md"]')).not.toBeNull();

  // switch back to CHAT: CHAT keeps pending.md without other.md
  followChat(CHAT);
  expect(document.querySelector('[aria-label="Remove pending.md"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="Remove other.md"]')).toBeNull();
});

test('interactive card drafts (multi-step ApprovalCard, PlaybookRunCard gate note, ChatReleaseCard Not yet note, HandoffCard Wait choice) persist across chat switches and screen remounts', async ({ onTestFinished }) => {
  const urls = stubObjectUrls();
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  vi.stubGlobal('fetch', (url: string) =>
    Promise.resolve(reply(url.endsWith('/init') ? { uploadId: 'uq1' } : url.endsWith('/chunk') ? {} : { path: 'uploads/uq1/spec.png' })),
  );
  const RUN = '99999999-8888-4777-8666-555555555555';
  const otherSummary = { sessionId: FRESH, title: 'Side chat', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 0 };
  const gateNotice = (state: string) => ({
    kind: 'notice', id: 2, ordinal: 2, turnId: 1, at: 0, streaming: false, noticeKind: 'playbook_run', state,
    text: JSON.stringify({
      runId: RUN, workflowSlug: 'research', title: 'Launch check', objective: 'Check readiness', initiatedBy: 'owner', state, error: null,
      steps: [
        { name: 'research', type: 'agent', output: 'report', status: 'succeeded', artifacts: [], sessionId: null, startedAt: null, endedAt: null },
        { name: 'approve', type: 'gate', output: 'none', status: state === 'awaiting_gate' ? 'waiting' : 'succeeded', artifacts: [], sessionId: null, startedAt: null, endedAt: null },
      ],
    }),
  });
  const q1 = { kind: 'question', id: 3, ordinal: 3, turnId: 1, at: 0, streaming: false, title: 'Step one?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: 'o1', label: 'Alpha' }, { id: 'o2', label: 'Beta' }] };
  const q2 = { kind: 'question', id: 4, ordinal: 4, turnId: 1, at: 0, streaming: false, title: 'Step two?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: 'o3', label: 'Gamma' }] };
  const rel = { ...releaseApproval('open', null), id: 5, ordinal: 5, turnId: 1 };
  const handoff = item(6, 'assistant_message', fenced({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: '16:00' }));
  const chatItems = [item(1, 'user_message', 'Review everything'), gateNotice('awaiting_gate'), q1, q2, rel, handoff];

  const screen = renderLeadChat();
  const pushChats = (rev: number) =>
    screen.say({ type: 'view.patch', subId: screen.sent.findLast((m) => m.view?.name === 'chats')?.subId, rev, view: { name: 'chats', value: { chats: [summary('idle'), otherSummary], folders: [], more: false } } });
  const pushReleases = (rev: number, rows: readonly object[]) =>
    screen.say({ type: 'view.patch', subId: screen.sent.findLast((m) => m.view?.name === 'releases')?.subId, rev, view: { name: 'releases', value: { releases: rows } } });
  const typeBox = (label: string, value: string) => {
    const area = document.querySelector(`textarea[aria-label="${label}"]`) as HTMLTextAreaElement;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(area, value);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  pushChats(1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { items: chatItems, more: false } } });
  screen.flush();
  pushReleases(1, [releaseRow()]);

  // Interact with all four cards on CHAT
  typeBox('Note for the next steps', 'Keep docs short');
  act(() => textButton('Alpha').click());
  act(() => textButton('Next').click());
  act(() => textButton('Other…').click());
  typeBox('Your answer', 'Wait for QA');
  const qPicker = document.querySelector('[data-slot="card"] input[type="file"]') as HTMLInputElement;
  Object.defineProperty(qPicker, 'files', { value: [new File(['spec'], 'spec.png', { type: 'image/png' })], configurable: true });
  await act(async () => void qPicker.dispatchEvent(new Event('change', { bubbles: true })));
  act(() => textButton('Not yet').click());
  typeBox('Why not yet (optional)', 'Hold until Friday');
  act(() => textButton('Wait until 16:00').click());

  // Switch to FRESH
  followChat(FRESH);
  await screen.answer('chat.item', { chat: otherSummary, options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const freshSub = screen.sent.findLast((m) => m.type === 'stream.sub' && (m.stream as { sessionId?: string } | undefined)?.sessionId === FRESH)?.subId;
  screen.say({ type: 'stream.delta', subId: freshSub, seq: 1, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Other chat'), item(2, 'assistant_message', 'Hello.')], more: false } } });
  screen.flush();
  expect(feedText()).not.toContain('Question 2 of 2');
  expect(feedText()).not.toContain('Hold until Friday');

  // Navigate away (unmount LeadChat) and return (remount on same socket), then switch back to CHAT
  act(() => screen.root.unmount());
  const again = screen.mount();
  onTestFinished(() => { act(() => again.unmount()); });
  pushChats(2);
  followChat(CHAT);
  const chatSubAgain = screen.sent.findLast((m) => m.type === 'stream.sub' && (m.stream as { sessionId?: string } | undefined)?.sessionId === CHAT)?.subId;
  screen.say({ type: 'stream.delta', subId: chatSubAgain, seq: 1, stream: { name: 'chat', chunk: { items: chatItems, more: false } } });
  screen.flush();
  pushReleases(2, [releaseRow()]);

  // All four cards restore their exact state
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Note for the next steps"]')?.value).toBe('Keep docs short');
  expect(feedText()).toContain('Question 2 of 2');
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')?.value).toBe('Wait for QA');
  expect(feedText()).toContain('spec.png');
  expect(urls.revoked).toEqual([]);
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Why not yet (optional)"]')?.value).toBe('Hold until Friday');
  expect(feedText()).toContain('You chose to wait for claude · opus');

  // Cancelling Not yet clears the release hold-back form; submitting ApprovalCard clears draft and attachments
  act(() => textButton('Cancel').click());
  expect(document.querySelector('textarea[aria-label="Why not yet (optional)"]')).toBeNull();
  await act(async () => textButton('Answer').click());
  expect(screen.callOf('chat.send')?.call?.input).toEqual({
    kind: 'answer', sessionId: CHAT, answers: { 'Step one?': 'Alpha', 'Step two?': 'Wait for QA', 'Step two?.files': 'uploads/uq1/spec.png' }, cardIds: [3, 4],
  });
  await screen.answer('chat.send', { ok: true });
  expect(urls.revoked).toEqual(['blob:shot-1']);
  expect(feedText()).toContain('Answered· 2 questions');
});

test('arriving from the wizard with ?onboard=1 sends the onboarding brief once, after a failed read is retried, and defers owners on an empty repository', async () => {
  act(() => navigate(projectHref('p-a', 'lead', { onboard: '1' }), { replace: true }));
  const screen = renderLeadChat();
  const { root, sent, callOf, answer } = screen;
  await openChat(screen, true);
  await act(async () => void screen.say({ type: 'rpc.error', callId: callOf('project.onboarding')?.callId, error: { code: 'failed', message: 'The project is starting.' } }));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  await act(async () => textButton('Try again').click());
  await answer('project.onboarding', { branch: 'main', ownersConfigured: false, hasCode: false, checksCount: 0, worktreeEnv: false, livingDocsCount: 0, legacyRelay: null, migrationPending: false, pending: true, mode: 'paused', dismissedAt: null });
  expect(window.location.hash).toBe('#/p/p-a/lead');
  expect(callOf('chat.send')?.call?.input).toMatchObject({ kind: 'message', sessionId: CHAT, text: expect.stringMatching(/Onboard this repository[\s\S]*Defer module setup until there is committed code/) });
  expect(callOf('chat.send')?.call?.input).not.toMatchObject({ text: expect.stringMatching(/draft_owners|save_owners/) });
  expect(textButton('Starting…').disabled).toBe(true);
  await answer('chat.send', { ok: true });
  expect(callOf('project.onboarding')?.call?.input).toEqual({ op: 'complete' });
  expect(callOf('roadmap.rules')).toBeUndefined();
  expect(maybeButton('Start onboarding with Lead')).toBeUndefined();
  expect(sent.filter((message) => message.call?.name === 'chat.send')).toHaveLength(1);
  act(() => root.unmount());
});

test("a handoff brief waits for the chat's saved draft, and a message rewound after a switch is kept as that chat's draft", async ({ onTestFinished }) => {
  const screen = renderLeadChat();
  onTestFinished(() => { setPendingLeadDraft('p-a', null); act(() => screen.root.unmount()); });
  const box = () => document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement;
  const options = { runner: 'claude', model: 'opus', effort: 'medium' };
  const other = { ...summary('idle'), sessionId: FRESH };
  act(() => setPendingLeadDraft('p-a', 'Brief'));
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [summary('running'), other], folders: [], more: false } } });
  expect(box().value).toBe('');
  await screen.answer('chat.item', { chat: summary('running'), options, draftText: 'half a thought' });
  expect(box().value).toBe('half a thought\nBrief');

  const row = { turnId: 7, text: 'Queued', attachments: [], at: 0, steer: false };
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Plan it')], more: false, queued: [row] } } });
  screen.flush();
  act(() => button('Return to composer').click());
  const rewind = screen.callOf('chat.rewind');
  followChat(FRESH);
  await screen.answer('chat.update', { ok: true }); // the brief, saved as its chat was left
  await screen.answer('chat.item', { chat: other, options, draftText: '' });
  await screen.answerCall(rewind, { text: 'Queued' });
  expect(box().value).toBe('');
  await screen.answer('chat.item', { chat: summary('idle'), options, draftText: 'older' });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'draft', sessionId: CHAT, text: 'older\nQueued' });
});

/** Chat `CHAT` open with `queued` rows and saved draft `draftText`, beside another chat, `FRESH`, to switch to. */
async function twoChats(draftText: string, queued: readonly { turnId: number; text: string }[] = []) {
  const screen = renderLeadChat();
  const options = { runner: 'claude', model: 'opus', effort: 'medium' };
  const chat = summary(queued.length > 0 ? 'running' : 'idle');
  const other = { ...summary('idle'), sessionId: FRESH };
  screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev: 1, view: { name: 'chats', value: { chats: [chat, other], folders: [], more: false } } });
  await screen.answer('chat.item', { chat, options, draftText });
  const rows = queued.map((row) => ({ ...row, attachments: [], at: 0, steer: false }));
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Plan it')], more: false, queued: rows } } });
  screen.flush();
  const callsTo = (name: string, sessionId: SessionId) => screen.sent.filter(({ call }) => call?.name === name && (call.input as { sessionId?: string }).sessionId === sessionId);
  const drafts = () => callsTo('chat.update', CHAT).map(({ call }) => call?.input).filter((input) => (input as { set: string }).set === 'draft');
  return {
    ...screen, callsTo, drafts,
    box: () => document.querySelector('textarea[aria-label="Message Lead"]') as HTMLTextAreaElement,
    /** Answers the latest read of `sessionId`. */
    read: (sessionId: SessionId, saved: string) => screen.answerCall(callsTo('chat.item', sessionId).at(-1), { chat: sessionId === CHAT ? chat : other, options, draftText: saved }),
    refuse: (call: Sent | undefined) => act(async () => void screen.say({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message: 'Not now' } })),
  };
}

test('a message unsent after a switch reaches its own chat though the connection drops, again while its draft is saved', async ({ onTestFinished }) => {
  const screen = await twoChats('');
  onTestFinished(() => act(() => screen.root.unmount()));
  await press(type('For the first chat'));
  followChat(FRESH);
  await screen.read(FRESH, '');
  const before = screen.callsTo('chat.item', CHAT).length;
  await act(async () => screen.lose()); // fails chat.send
  expect(screen.callsTo('chat.item', CHAT)).toHaveLength(before);
  await act(async () => screen.reopen());
  expect(screen.callsTo('chat.item', CHAT)).toHaveLength(before + 1);
  await act(async () => screen.lose()); // fails the read
  await act(async () => screen.reopen());
  await screen.read(CHAT, 'older');
  await act(async () => screen.lose()); // fails the save
  await act(async () => screen.reopen());
  await screen.read(CHAT, 'older');
  const saved = { set: 'draft', sessionId: CHAT, text: 'For the first chat\nolder' };
  expect(screen.drafts()).toEqual([saved, saved]);
  await screen.answer('chat.update', { ok: true });
  expect(screen.box().value).toBe('');
  followChat(CHAT);
  await screen.read(CHAT, saved.text);
  expect(screen.box().value).toBe(saved.text);
});

test('messages rewound after a switch go to their chat\'s box, not its draft, when it is reopened before the save', async ({ onTestFinished }) => {
  const screen = await twoChats('older', [{ turnId: 7, text: 'first' }, { turnId: 8, text: 'second' }]);
  onTestFinished(() => act(() => screen.root.unmount()));
  const returns = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Return to composer"]'));
  for (const each of returns) act(() => each.click());
  const [first, second] = screen.callsTo('chat.rewind', CHAT);
  followChat(FRESH);
  await screen.read(FRESH, '');
  const before = screen.callsTo('chat.item', CHAT).length;
  await screen.answerCall(first, { text: 'first' });
  await screen.answerCall(second, { text: 'second' });
  expect(screen.callsTo('chat.item', CHAT)).toHaveLength(before + 1);
  const [stale] = screen.callsTo('chat.item', CHAT).slice(-1);
  followChat(CHAT); // while the draft is read for the save
  await screen.answerCall(stale, { chat: summary('idle'), options: {}, draftText: 'older' });
  expect(screen.drafts()).toEqual([]);
  await screen.read(CHAT, 'older');
  expect(screen.box().value).toBe('older\nfirst\nsecond');
});

test('messages rewound after a switch are saved to the closed chat together, and a refused save puts them in its box once opened', async ({ onTestFinished }) => {
  const screen = await twoChats('older', [{ turnId: 7, text: 'first' }, { turnId: 8, text: 'second' }]);
  onTestFinished(() => act(() => screen.root.unmount()));
  const returns = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-label="Return to composer"]'));
  for (const each of returns) act(() => each.click());
  const [first, second] = screen.callsTo('chat.rewind', CHAT);
  followChat(FRESH);
  await screen.read(FRESH, '');
  await screen.answerCall(first, { text: 'first' });
  await screen.answerCall(second, { text: 'second' });
  await screen.read(CHAT, 'older');
  expect(screen.drafts()).toEqual([{ set: 'draft', sessionId: CHAT, text: 'older\nfirst\nsecond' }]);
  const reads = screen.callsTo('chat.item', CHAT).length;
  await screen.refuse(screen.callOf('chat.update'));
  expect(screen.callsTo('chat.item', CHAT)).toHaveLength(reads); // no retry loop
  followChat(CHAT);
  await screen.read(CHAT, 'older');
  expect(screen.box().value).toBe('older\nfirst\nsecond');
});

test('a message rewound after the screen was left is in its box when the screen opens again', async ({ onTestFinished }) => {
  const screen = await twoChats('', [{ turnId: 7, text: 'Queued' }]);
  act(() => button('Return to composer').click());
  act(() => screen.root.unmount());
  await screen.answer('chat.rewind', { text: 'Queued' });
  const again = screen.mount();
  onTestFinished(() => act(() => again.unmount()));
  await screen.read(CHAT, '');
  expect(screen.box().value).toBe('Queued');
});

/** `CHAT`, handed over from the archived `FRESH`, which only its card opens: the `chats` view does not list it. */
async function handedOver() {
  const screen = renderLeadChat();
  const options = { runner: 'claude', model: 'opus', effort: 'medium' };
  const handover = { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null, incoming: { itemId: 1, from: FRESH, capturedAt: 1, sourceMode: 'fork' } };
  const callsTo = (name: string, sessionId: SessionId) => screen.sent.filter(({ call }) => call?.name === name && (call.input as { sessionId?: string }).sessionId === sessionId);
  const readCurrent = (draftText: string) =>
    screen.answerCall(callsTo('chat.item', CHAT).at(-1), { chat: { ...summary('idle'), handover }, options, draftText });
  const stream = (items: object[]) => {
    const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items, more: false } } });
    screen.flush();
  };
  screen.chats('idle', 1);
  await readCurrent('');
  stream([item(2, 'user_message', 'Plan it')]);
  return {
    ...screen, callsTo, readCurrent, stream,
    box: () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message Lead"]'),
    drafts: () => callsTo('chat.update', CHAT).map(({ call }) => call?.input),
    openArchived: () => act(() => textButton('Open archived chat').click()),
    back: () => act(() => textButton('Back to current chat').click()),
    readArchived: () => screen.answerCall(callsTo('chat.item', FRESH).at(-1), { chat: { ...summary('closed'), sessionId: FRESH, archivedAt: 5 }, options }),
    refuse: (call: Sent | undefined) => act(async () => void screen.say({ type: 'rpc.error', callId: call?.callId, error: { code: 'failed', message: 'Not now' } })),
  };
}

test('an archived chat is only read, before it is known to be archived and when that cannot be read', async ({ onTestFinished }) => {
  const screen = await handedOver();
  onTestFinished(() => act(() => screen.root.unmount()));
  expect(screen.box()).not.toBeNull();
  screen.openArchived();
  const question = { kind: 'question', id: 2, ordinal: 2, turnId: 1, at: 1, streaming: false, title: 'Release?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: '1', label: 'Yes, release' }] };
  screen.stream([item(1, 'user_message', 'Old plan'), question]);
  const readOnly = () => {
    expect(feedText()).toContain('Old plan');
    expect(screen.box()).toBeNull();
    expect(maybeButton('Yes, release')).toBeUndefined();
    expect(textButton('Back to current chat')).toBeDefined();
  };
  readOnly();
  await screen.refuse(screen.callsTo('chat.item', FRESH).at(-1));
  readOnly();
  screen.back();
  await screen.readCurrent('');
  expect(screen.box()).not.toBeNull();
  screen.openArchived();
  await screen.readArchived();
  readOnly();
});

test("back from an archived chat the box holds the current chat's saved draft: text it took before is not put back, and a brief sent meanwhile follows it", async ({ onTestFinished }) => {
  const screen = await handedOver();
  onTestFinished(() => { setPendingLeadDraft('p-a', null); act(() => screen.root.unmount()); });
  act(() => setPendingLeadDraft('p-a', 'Used'));
  expect(screen.box()?.value).toBe('Used');
  type('');
  screen.openArchived();
  await screen.answer('chat.update', { ok: true }); // the emptied box, saved as its chat was left: the next save waits its turn behind it
  const before = screen.drafts().length;
  act(() => setPendingLeadDraft('p-a', 'Brief'));
  await screen.readArchived();
  screen.back();
  expect(screen.box()?.value).toBe('');
  await screen.readCurrent('kept');
  expect(screen.box()?.value).toBe('kept\nBrief');
  act(() => screen.root.render(null));
  expect(screen.drafts().slice(before)).toEqual([{ set: 'draft', sessionId: CHAT, text: 'kept\nBrief' }]);
});

test('a message that fails to send once an archived chat is open goes back to the chat it was sent from', async ({ onTestFinished }) => {
  const screen = await handedOver();
  onTestFinished(() => act(() => screen.root.unmount()));
  await press(type('Unsent'));
  const send = screen.callOf('chat.send');
  screen.openArchived();
  await screen.refuse(send);
  await screen.readCurrent('older');
  expect(screen.drafts()).toEqual([{ set: 'draft', sessionId: CHAT, text: 'Unsent\nolder' }]);
});

test('failed replies keep logs folded and retry the failed turn or open subscriptions', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  const error = { kind: 'notice', id: 3, ordinal: 3, turnId: 1, at: 0, streaming: false, noticeKind: 'error', state: 'failed' };
  streamChunk(screen, 3, [{ ...error, text: 'internal failure' }], [{ ...turnMeta(1), state: 'failed' }]);
  expect(feedText()).toContain('Reply failed');
  expect(feedText()).not.toContain('internal failure');
  act(() => textButton('Try again').click());
  expect(screen.callOf('chat.retry')?.call?.input).toEqual({ sessionId: CHAT, turnId: 1 });
  streamChunk(screen, 4, [{ ...error, id: 4, ordinal: 4, text: 'Lead couldn’t finish that reply. The AI model for this chat isn’t signed in.' }]);
  expect(feedText()).toContain('Open Subscriptions');
  act(() => screen.root.unmount());
});

test('Run again reads the whole original objective even when the chat card was clipped', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  const objective = 'Check readiness. '.repeat(30) + 'See @release.md';
  const run = { runId: PLAYBOOK_RUN, workflowSlug: 'research', title: 'Research', objective, state: 'failed', steps: [], error: null };
  streamChunk(screen, 3, [{
    kind: 'notice', id: 3, ordinal: 3, turnId: 1, at: 0, streaming: false, noticeKind: 'playbook_run', state: 'failed',
    text: JSON.stringify({ ...run, objective: objective.slice(0, 397) + '…', initiatedBy: 'owner' }),
  }]);
  await act(async () => textButton('Run again').click());
  const sub = screen.sent.findLast(message => message.view?.name === 'workRail')!;
  expect(sub.view).toMatchObject({ runId: PLAYBOOK_RUN });
  await act(async () => {
    screen.say({ type: 'view.patch', subId: sub.subId, rev: 1, view: { name: 'workRail', value: {
      active: [], queued: [], playbooks: [], gates: [], run: { ...run, createdAt: 0, updatedAt: 0 },
    } } });
  });
  expect(screen.callOf('pipeline.runWorkflow')?.call?.input).toEqual({ slug: 'research', objective, sessionId: CHAT, initiatedBy: 'owner' });
  act(() => screen.root.unmount());
});

test.each([true, false])('scheduled retries use the trigger guard with another live run = %s', async live => {
  const screen = renderLeadChat();
  await openChat(screen);
  const triggerId = 'ab123456-abcd-4123-8123-123456789abc';
  streamChunk(screen, 3, [{
    kind: 'notice', id: 3, ordinal: 3, turnId: null, at: 0, streaming: false, noticeKind: 'playbook_run', state: 'failed',
    text: JSON.stringify({ runId: PLAYBOOK_RUN, workflowSlug: 'research', title: 'Research', objective: 'Check readiness',
      initiatedBy: 'trigger', triggerId, state: 'failed', steps: [], error: null }),
  }]);
  await act(async () => textButton('Run again').click());
  const call = screen.callOf('triggers.test');
  expect(call?.call?.input).toEqual({ triggerId });
  if (live) {
    await act(async () => void screen.say({ type: 'rpc.error', callId: call?.callId, error: {
      code: 'failed', message: `Trigger ${triggerId} already has run ${FRESH} going`,
    } }));
    expect(feedText()).toContain('Relay couldn’t do that');
  } else await screen.answer('triggers.test', { runId: FRESH });
  expect(screen.callOf('pipeline.runWorkflow')).toBeUndefined();
  act(() => screen.root.unmount());
});

test('retrying failed compaction compacts the chat again', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  streamChunk(screen, 3, [
    { ...compacting(3, 2), streaming: false },
    { kind: 'notice', id: 4, ordinal: 4, turnId: 2, at: 0, streaming: false, noticeKind: 'error', state: 'failed', text: 'Compaction failed' },
  ], [{ ...turnMeta(2), state: 'failed' }]);
  await act(async () => textButton('Try again').click());
  expect(screen.callOf('chat.compact')?.call?.input).toEqual({ sessionId: CHAT });
  expect(screen.callOf('chat.retry')).toBeUndefined();
  act(() => screen.root.unmount());
});

test('a review keeps the selected model and shows the structured branch error when the live read fails', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  streamChunk(screen, 3, [{
    kind: 'notice', id: 3, ordinal: 3, turnId: null, at: 0, streaming: false, noticeKind: 'architecture_review', state: 'paused',
    text: JSON.stringify({ runId: 'review-1', state: 'paused', startedAt: 1, reason: 'model_unavailable', model: 'Review model' }),
  }]);
  expect(feedText()).toContain('Review model isn’t signed in or ready');
  await act(async () => void screen.say({ type: 'rpc.error', callId: screen.callOf('architecture.get')?.callId, error: {
    code: 'failed', message: 'git failure', reason: 'target_unavailable', params: { branch: 'release' },
  } }));
  expect(feedText()).toContain('Couldn’t open release');
  expect(textButton('Project settings').disabled).toBe(false);
  expect(feedText()).toContain('Review model isn’t signed in or ready');
  act(() => screen.root.unmount());
});
