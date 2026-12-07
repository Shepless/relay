// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type SessionId } from '@relay-v3/contract';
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
const FRESH = '66666666-7777-4888-8999-000000000000' as SessionId;
const SLICE = '0b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const OTHER_SLICE = '1b5c3a1e-7d2f-4e8a-9c6b-1a2b3c4d5e6f';
const MILESTONE = '7e1d2c3b-4a5f-4e6d-8c7b-9a0f1e2d3c4b';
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
 * batched stream frame, `lose` drops the wire and `reopen` opens the next one; `mount` draws the screen again on it.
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
  /** Draws the screen on the same socket, so a screen opened again starts from what the socket kept. */
  const mount = () => {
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
    return root;
  };
  const root = mount();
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
  return { root, mount, sent, say, subOf, callOf, answer, answerCall, chats, flush, lose, reopen };
}

const item = (id: number, kind: 'user_message' | 'assistant_message', text: string) => ({
  id, ordinal: id, turnId: 1, at: 0, streaming: false, kind, text, ...(kind === 'user_message' ? { source: 'owner', attachments: [] } : {}),
});

/** A chat open on opus, its catch-up delivered: the owner's question and Lead's answer, or nothing for an empty chat. */
async function openChat(screen: ReturnType<typeof renderLeadChat>, empty = false) {
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  const delta = (seq: number, items: object[], more: boolean) =>
    screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq, stream: { name: 'chat', chunk: { items, turns: [], more } } });
  delta(1, empty ? [] : [item(1, 'user_message', 'Plan it')], !empty);
  if (!empty) delta(2, [item(2, 'assistant_message', 'Planned.')], false);
  screen.flush();
}

const statusText = () => document.querySelector('[role="status"]')?.textContent ?? null;
const feedText = () => document.querySelector('[role="list"]')?.textContent ?? '';
const press = (box: HTMLTextAreaElement) => act(async () => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const openPicker = () => act(() => button('Model and effort').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const closeMenu = () => act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
const menuItem = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((each) => each.textContent === label);
  if (found === undefined) throw new Error(`no menu item ${label}`);
  return found;
};
const effortRadio = (effort: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find((radio) => radio.textContent === effort);
const textButton = (text: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text);
  if (found === undefined) throw new Error(`no button reads ${text}`);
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

/** A screen as wide as a desktop (or not): the rail docks beside the chat on one, and slides over a narrower one. */
function screenWidth(wide: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: wide, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

test("Lead Chat follows the newest Lead chat's stream, sends, steers and stops it, and a model or effort picked mid-thread never changes the chat until Start fresh opens a new one on it", async () => {
  const screen = renderLeadChat();
  const { root, sent, callOf, chats } = screen;
  const input = (name: string) => callOf(name)?.call?.input;
  await openChat(screen);
  expect(sent.find((message) => message.type === 'stream.sub')).toMatchObject({ stream: { name: 'chat', projectId: 'p-a', sessionId: CHAT } });
  expect(button('Model and effort').textContent).toContain('opus');
  expect(feedText()).toContain('Planned.');

  // Effort picked mid-thread: shown as staged, nothing is saved on this chat, and messages still go to it.
  openPicker();
  act(() => effortRadio('high')?.click());
  closeMenu();
  expect(callOf('chat.update')).toBeUndefined();
  expect(button('Model and effort').textContent).toContain('high');
  expect(statusText()).toContain('applies to a fresh chat');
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
  await screen.answer('chat.send', { ok: true });
  chats('idle', 3);

  // Start fresh: a new chat, opened on the staged route by the next message.
  act(() => textButton('Start fresh').click());
  expect(statusText()).toBeNull();
  expect(feedText()).toBe('');
  await press(type('Begin again'));
  expect(input('chat.open')).toEqual({ kind: 'agent', agent: 'Lead' }); // a fresh Lead session, not the primary chat under way
  await screen.answer('chat.open', { sessionId: FRESH });
  expect(input('chat.update')).toEqual({ set: 'move', sessionId: FRESH, runner: 'claude', model: 'opus' });
  await screen.answer('chat.update', { ok: true });
  expect(input('chat.update')).toEqual({ set: 'option', sessionId: FRESH, key: 'effort', value: 'high' });
  await screen.answer('chat.update', { ok: true });
  expect(input('chat.send')).toEqual({ kind: 'message', sessionId: FRESH, text: 'Begin again' });
  act(() => root.unmount());
});

test('a pick made before the open chat has caught up is only staged, since the chat may have history', async () => {
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  openPicker();
  act(() => effortRadio('high')?.click());
  closeMenu();
  expect(screen.callOf('chat.update')).toBeUndefined();
  expect(statusText()).toContain('applies to a fresh chat');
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

test('messages queued while Lead replies wait in the Queued bar above the composer, not the feed, and each can be edited, made a steer or removed', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  screen.chats('running', 2);
  const queued = (seq: number, messages: object[]) => {
    screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq, stream: { name: 'chat', chunk: { items: [], turns: [], more: false, queued: messages } } });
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
const probesSent = (screen: ReturnType<typeof renderLeadChat>) => screen.sent.filter((message) => message.call?.name === 'global.subscriptions.probe');
const logoIn = (element: Element) => element.querySelector('[data-provider-logo]')?.getAttribute('data-provider-logo');
const efforts = () => Array.from(document.querySelectorAll('[role="radio"]')).map((radio) => radio.textContent);

test("the picker lists every signed-in subscription, a custom ACP tool too, by its own name with its models' names, its provider's logo, its quota in force and its own efforts, and on a chat with nothing in it a pick applies at once; attached files upload and go with the message", async () => {
  const uploads: string[] = [];
  const reply = (body: object) => ({ ok: true, json: () => Promise.resolve(body), text: () => Promise.resolve('') }) as Response;
  vi.stubGlobal('fetch', (url: string) => (uploads.push(url), Promise.resolve(reply(url.endsWith('/init') ? { uploadId: 'u1' } : { path: 'uploads/u1/notes.md' }))));
  const screen = renderLeadChat();
  await openChat(screen, true);
  const thinking = { id: 'think', category: 'thought_level', label: 'Thinking', current: null, values: [model('minimal', 'Minimal'), model('max', 'Max')] };
  sendSubscriptions(screen, [
    signedIn('work', 'OpenCode Work', [model('oc-large', 'OpenCode Large')], { providerKey: 'agy', options: [thinking], quotaWindows: [usage('5h', 35), usage('week', 97, Date.now() - 60_000)] }),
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
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain('Gemini');
  // its logo is its provider key's (agy), never its id's (work would draw the plain ACP glyph)
  expect(logoIn(button('OpenCode Work'))).toBe('agy');
  expect(logoIn(menuItem('OpenCode Large'))).toBe('agy');

  act(() => menuItem('OpenCode Large').click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'work', model: 'oc-large' });
  await screen.answer('chat.update', { ok: true });
  // medium is not one of its efforts, so the move lands on one it offers rather than keeping one it does not
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'option', sessionId: CHAT, key: 'effort', value: 'minimal' });
  await screen.answer('chat.update', { ok: true });
  expect(efforts()).toEqual(['Minimal', 'Max']);
  act(() => effortRadio('Max')?.click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'option', sessionId: CHAT, key: 'effort', value: 'max' });
  await screen.answer('chat.update', { ok: true });
  expect(button('Model and effort').textContent).toBe('OpenCode Large·Max');
  expect(logoIn(button('Model and effort'))).toBe('agy');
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
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('Reading its models…');
  expect(probesSent(screen)).toEqual([]);
  closeMenu();
  sendSubscriptions(screen, [signedIn('claude', 'Claude Max', [], { status: 'error' }), signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5')])], 2);
  openPicker();
  expect(probesSent(screen).map((probe) => probe.call?.input)).toEqual([{ id: 'claude' }]);
  closeMenu();

  await press(type('Hello'));
  expect(screen.callOf('chat.open')?.call?.input).toEqual({ kind: 'lead' });
  await screen.answer('chat.open', { sessionId: FRESH });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: FRESH, runner: 'claude', model: 'opus' });
  await screen.answer('chat.update', { ok: true });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'option', sessionId: FRESH, key: 'effort', value: 'high' });
  act(() => screen.root.unmount());
});

test('an opened empty chat with no model, its settings unreadable, starts on the first model found and saves it before the message goes', async () => {
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: '', effort: 'medium' } });
  screen.say({ type: 'stream.delta', subId: screen.subOf('chat'), seq: 1, stream: { name: 'chat', chunk: { items: [], turns: [], more: false } } });
  screen.flush();
  const settings = screen.callOf('global.settings.get');
  await act(async () => void screen.say({ type: 'rpc.error', callId: settings?.callId, error: { code: 'failed', message: 'unreadable' } }));
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5')])]);
  expect(button('Model and effort').textContent).toContain('gpt-5.5');
  expect(statusText()).toBeNull();

  await press(type('Hello'));
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'codex', model: 'gpt-5.5' });
  expect(screen.callOf('chat.send')).toBeUndefined();
  await screen.answer('chat.update', { ok: true });
  expect(screen.callOf('chat.send')?.call?.input).toEqual({ kind: 'message', sessionId: CHAT, text: 'Hello' });
  act(() => screen.root.unmount());
});

test("New chat from a chat already on a model starts on the owner's Lead default, not the chat it left", async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  await screen.answer('global.settings.get', { settings: { leadDefault: { runner: 'claude', model: 'sonnet', effort: 'high' } } });
  expect(button('Model and effort').textContent).toContain('opus');

  act(() => button('New chat').click());
  expect(button('Model and effort').textContent).toContain('sonnet');
  expect(button('Model and effort').textContent).toContain('high');
  await press(type('Hello'));
  await screen.answer('chat.open', { sessionId: FRESH });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: FRESH, runner: 'claude', model: 'sonnet' });
  act(() => screen.root.unmount());
});

const rail = () => document.querySelector('aside[aria-label="Lead panel"], [role="dialog"]');
const railSections = () => Array.from(rail()?.querySelectorAll('section') ?? []).map((section) => section.getAttribute('aria-label'));

/** What the rail lists: one need, and an active slice beside a completed one. */
function feedRail(screen: ReturnType<typeof renderLeadChat>) {
  screen.say({ type: 'view.patch', subId: screen.subOf('needs'), rev: 1, view: { name: 'needs', value: { needs: [{ id: 'n1', sessionId: CHAT, sliceId: null, title: 'Pick a theme', at: 0 }] } } });
  const slices = [{ sliceId: SLICE, title: 'Composer', state: 'active', holdKind: null }, { sliceId: OTHER_SLICE, title: 'Done one', state: 'completed', holdKind: null }];
  screen.say({ type: 'view.patch', subId: screen.subOf('plan'), rev: 1, view: { name: 'plan', value: { milestones: [{ milestoneId: MILESTONE, title: 'M6', slices }] } } });
}

test('on a wide screen the Lead rail is docked open beside the chat, lists what needs the owner, active slices, side chats and earlier chats, and folds with one click', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  feedRail(screen);
  expect(rail()?.tagName).toBe('ASIDE');
  expect(railSections()).toEqual(['Needs you', 'Active slices', 'Side chats', 'Earlier chats']);
  const listed = rail()?.textContent ?? '';
  expect(listed).toContain('Pick a theme');
  expect(listed).toContain('Composer');
  expect(listed).not.toContain('Done one');
  act(() => button('Lead panel').click());
  expect(rail()).toBeNull();
  act(() => screen.root.unmount());
});

test('at phone width the Lead rail reads nothing until opened, then slides over, and an active slice opens its plan', async () => {
  screenWidth(false);
  const screen = renderLeadChat();
  await openChat(screen);
  expect(rail()).toBeNull();
  expect(screen.subOf('plan')).toBeUndefined();
  act(() => button('Lead panel').click());
  feedRail(screen);
  expect(rail()?.getAttribute('role')).toBe('dialog');
  expect(railSections()).toEqual(['Needs you', 'Active slices', 'Side chats', 'Earlier chats']);
  act(() => textButton('Composer').click());
  expect(screen.callOf('roadmap.item')?.call?.input).toEqual({ target: 'slice', sliceId: SLICE });
  act(() => screen.root.unmount());
});

test("live: a reply's footer shows its streamed turnMeta, unchanged by a later model pick, and a switch pending when the chat was left resumes to switched", async () => {
  const screen = renderLeadChat();
  const latest = (match: (message: Sent) => boolean) => screen.sent.findLast(match);
  /** The open chat's catch-up, its items and the `turnMeta` of the turns they ran on, drawn on the next frame. */
  const chunk = (seq: number, items: object[], turnMeta: object[] = []) => {
    const subId = latest((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq, stream: { name: 'chat', chunk: { items, turns: [], more: false, turnMeta } } });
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
  const shown = 'opus · medium· 4.0s· 900 in / 120 out· 10% cache';

  await open(1);
  chunk(1, [item(1, 'user_message', 'Plan it'), item(2, 'assistant_message', 'Planned.'), moved('pending')], [ran]);
  expect(footer()).toBe(shown);
  expect(divider()).toContain('Context handoff pending');

  // the owner picks another model: the picker changes, the reply's footer still says what that turn ran on
  sendSubscriptions(screen, [signedIn('codex', 'ChatGPT Pro', [model('gpt-5.5', 'GPT-5.5')])]);
  openPicker();
  act(() => menuItem('GPT-5.5').click());
  closeMenu();
  expect(button('Model and effort').textContent).toContain('GPT-5.5');
  expect(footer()).toBe(shown);

  // left while the switch was pending and opened again: the stream resumes just before it, so its update arrives
  act(() => screen.root.unmount());
  const again = screen.mount();
  await open(2);
  expect(divider()).toContain('Context handoff pending');
  expect(latest((message) => message.type === 'stream.sub')?.stream?.after).toBe(2);
  chunk(1, [moved('switched')]);
  expect(divider()).toContain('Switched to gpt-5.5');
  expect(footer()).toBe(shown);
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
    screen.say({ type: 'view.patch', subId, rev, view: { name: 'chats', value: { chats: [summary('idle')], folders: [], more: false } } });
    return screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' }, draftText, context: { used: 150_000, size: 200_000, quality: 'full' } });
  };
  const caughtUp = (turnMeta: object[] = []) => {
    const subId = screen.sent.findLast((message) => message.type === 'stream.sub')?.subId;
    screen.say({ type: 'stream.delta', subId, seq: 1, stream: { name: 'chat', chunk: { items: [item(1, 'user_message', 'Plan it')], turns: [], more: false, turnMeta } } });
    screen.flush();
  };

  // opened: its saved draft back in the box, its context as read, its sent history asked for once
  await read(1, 'half a thought');
  caughtUp();
  expect(box().value).toBe('half a thought');
  expect(meter()?.getAttribute('aria-label')).toBe('Context 75% used');
  expect(calls('chat.sentHistory')).toEqual([{ sessionId: CHAT, limit: 50 }]);

  // a turn reporting its context moves the meter; Compact compacts this chat
  caughtUp([{ turnId: 1, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: 190_000, contextSize: 200_000, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null }]);
  expect(meter()?.getAttribute('data-context-meter')).toBe('destructive');
  act(() => (meter() as HTMLButtonElement).click());
  act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.includes('Compact'))!.click());
  expect(calls('chat.compact')).toEqual([{ sessionId: CHAT }]);

  // a message sent while the history is still read is not lost when it arrives: Up steps back through both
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

  // New chat saves the unsent draft at once and starts empty; back on the chat, only this visit's read puts it back
  type('unsent');
  act(() => button('New chat').click());
  expect(calls('chat.update').at(-1)).toEqual({ set: 'draft', sessionId: CHAT, text: 'unsent' });
  expect(box().value).toBe('');
  act(() => Array.from(document.querySelectorAll('button')).find((each) => each.textContent?.includes('Plan M6/03'))!.click());
  expect(box().value).toBe('');
  await read(2, 'unsent');
  expect(box().value).toBe('unsent');
  expect(calls('chat.sentHistory')).toHaveLength(2);

  // closing the screen saves the draft; reopening it reads it back
  type('last words');
  act(() => screen.root.unmount());
  expect(calls('chat.update').at(-1)).toEqual({ set: 'draft', sessionId: CHAT, text: 'last words' });
  const again = screen.mount();
  await read(3, 'last words');
  expect(box().value).toBe('last words');
  act(() => again.unmount());
});
