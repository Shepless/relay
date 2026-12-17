// @vitest-environment jsdom
import { DEFAULT_VERSION, DEFAULT_WORKFLOW_TEMPLATES, EMPTY_CAPABILITIES, type MilestoneId, type SessionId, type SliceId } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi, type MockInstance } from 'vitest';
import { App } from '../App';
import { ThemePreference } from '../components/theme-preference';
import { AppShell } from '../layouts/AppShell';
import { parseHash, useLocation, workHref } from '../layouts/nav';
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
  readonly projectId?: string;
  readonly call?: { readonly name: string; readonly input: unknown };
  readonly view?: { readonly name: string; readonly sliceId?: string };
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
            <SlideOverProvider>
              {inShell ? (
                <AppShell location={parseHash('#/p/p-a/lead')} sidebarHeader={<div>Context switcher</div>} version={null} updateTo={null}>
                  <LeadChat projectId="p-a" />
                </AppShell>
              ) : (
                <LeadChat projectId="p-a" />
              )}
            </SlideOverProvider>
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

/** The chats dropdown's button, right after the title. */
const chatsTrigger = () => document.querySelector<HTMLButtonElement>('h1 + [data-slot="popover-trigger"]')!;

/** A command in the header's chats dropdown (New chat, Search this chat), opened first. */
const dropdownAction = (label: string) => {
  act(() => chatsTrigger().click());
  act(() => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-slot="popover-content"] button')).find((each) => each.textContent?.startsWith(label))!.click());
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

const XL = '(min-width: 1280px)';
const BELOW_MD = '(max-width: 767px)';

/** A screen as wide as `xl` (the Lead rail docks), or a phone below `md`; neither is a desktop narrower than `xl`. */
function screenWidth(wide: boolean, phone = false) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: (wide && query === XL) || (phone && query === BELOW_MD) || query === '(min-width: 360px)',
    media: query, addEventListener: () => undefined, removeEventListener: () => undefined,
  }));
}

/** The tab shown or hidden, as the browser says through `visibilitychange`; put back after each test. */
let tab: MockInstance | undefined;
const setTab = (state: 'visible' | 'hidden') =>
  act(() => {
    tab ??= vi.spyOn(document, 'visibilityState', 'get');
    tab.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  tab?.mockRestore();
  tab = undefined;
});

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
  expect(menuText()).toContain('Switching mid-chat rebuilds the prompt cache');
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

  // the server writes the switch into this chat's own stream, so its divider shows once in the same feed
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
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('The connection to Relay was lost');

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
const logoIn = (element: Element) => element.querySelector('[data-provider-logo]')?.getAttribute('data-provider-logo');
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
  // its logo is its provider key's (agy), never its id's (work would draw the plain ACP glyph)
  expect(logoIn(button('OpenCode Work'))).toBe('agy');
  expect(logoIn(menuItem('OpenCode Large'))).toBe('agy');

  act(() => menuItem('OpenCode Large').click());
  // medium is not one of its efforts, so the move lands on one it offers rather than keeping one it does not
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'work', model: 'oc-large', effort: 'minimal' });
  await screen.answer('chat.update', { ok: true });
  expect(efforts()).toEqual(['Minimal', 'Max']);
  act(() => effortRadio('Max')?.click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: CHAT, runner: 'work', model: 'oc-large', effort: 'max' });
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

test("New chat from a chat already on a model starts on the owner's Lead default, not the chat it left", async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  await screen.answer('global.settings.get', { settings: { leadDefault: { runner: 'claude', model: 'sonnet', effort: 'high' } } });
  expect(button('Model and effort').textContent).toContain('opus');

  dropdownAction('New chat');
  expect(button('Model and effort').textContent).toContain('sonnet');
  expect(button('Model and effort').textContent).toContain('high');
  await press(type('Hello'));
  await screen.answer('chat.open', { sessionId: FRESH });
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'move', sessionId: FRESH, runner: 'claude', model: 'sonnet', effort: 'high' });
  act(() => screen.root.unmount());
});

const rail = () => document.querySelector('aside[aria-label="Lead panel"]');
const railSections = () => Array.from(rail()?.querySelectorAll('section[aria-label]') ?? []).map((section) => section.getAttribute('aria-label'));
/** Agents groups for a chat need and a running slice: no chats, and no group left empty. */
const RAIL_SECTIONS = ['Needs you', 'Active'];

/** What the rail lists: a chat need, and a slice running on the bounded work rail. */
function feedRail(screen: ReturnType<typeof renderLeadChat>) {
  const needs = [{ id: 'n1', sessionId: CHAT, sliceId: null, title: 'Pick a theme', at: 0 }];
  screen.say({ type: 'view.patch', subId: screen.subOf('needs'), rev: 1, view: { name: 'needs', value: { needs } } });
  const composer = {
    sliceId: SLICE, milestoneId: MILESTONE, milestoneCode: 'M6', milestoneTitle: 'M6', title: 'Composer', state: 'active', hold: null, nextRetryAt: null,
    currentStep: null, workflowSlug: 'feature', queuedSeq: null, updatedAt: 0,
  };
  screen.say({ type: 'view.patch', subId: screen.subOf('workRail'), rev: 1, view: { name: 'workRail', value: { active: [composer], queued: [], recent: [], playbooks: [] } } });
}

test('the Lead rail is docked beside the chat (shown from xl up) on the bounded work rail, in the owner\'s section order, with no toggle', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  feedRail(screen);
  expect(railSections()).toEqual(RAIL_SECTIONS);
  expect(screen.subOf('plan')).toBeUndefined();
  expect(rail()?.querySelector('section[aria-label="Active"]')?.textContent).toContain('Composer');
  act(() => screen.root.unmount());
});

/** A running playbook run on the work rail, as its view carries it. */
function feedPlaybook(screen: ReturnType<typeof renderLeadChat>) {
  const run = {
    runId: '99999999-8888-4777-8666-555555555555', workflowSlug: 'research', title: 'Plan the launch', objective: 'Find the best launch week', state: 'running', error: null,
    createdAt: 0, updatedAt: 0, steps: [{ name: 'research', type: 'agent', output: 'report', status: 'running', sessionId: null, artifacts: [], startedAt: 0, endedAt: null }],
  };
  // the newest subscription: the slide-over opens its own once the Activity sheet that held the first has closed
  const subId = screen.sent.findLast((message) => message.view?.name === 'workRail')?.subId;
  screen.say({ type: 'view.patch', subId, rev: 1, view: { name: 'workRail', value: { active: [], queued: [], recent: [], playbooks: [run] } } });
}
const playbookRow = (scope: ParentNode) => Array.from(scope.querySelectorAll<HTMLElement>('[role="button"]')).find((row) => row.textContent?.includes('Plan the launch'))!;
// the slide-over heads itself with the run's subject (its objective's first sentence), the workflow's title in a pill
const playbookSheet = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.querySelector('h2')?.textContent === 'Find the best launch week');

test('a playbook run on the docked rail opens in the live playbook slide-over, with its objective and Stop', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  feedPlaybook(screen);
  expect(railSections()).toEqual(['Active']);
  act(() => playbookRow(rail()!).click());
  expect(playbookSheet()?.textContent).toContain('Find the best launch week');
  expect(playbookSheet()?.textContent).toContain('Stop');
  act(() => screen.root.unmount());
});

test('on a phone a playbook run in the Activity sheet closes it and opens the playbook slide-over', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat();
  await openChat(screen);
  act(() => button('Activity').click());
  feedPlaybook(screen);
  act(() => playbookRow(Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.textContent?.includes('Activity'))!).click());
  expect(Array.from(document.querySelectorAll('[role="dialog"]')).some((each) => each.textContent?.startsWith('Activity'))).toBe(false);
  feedPlaybook(screen);
  expect(playbookSheet()?.textContent).toContain('Find the best launch week');
  act(() => screen.root.unmount());
});

/** What the app's one top bar holds. */
const inBar = (selector: string) => document.querySelector(`header[class*="bg-background"] ${selector}`);

/** The docked rail's tabs match the top bar's height without continuing its divider. */
function expectRailBesideTopBar() {
  const leadRail = document.querySelector('aside[aria-label="Lead panel"]')!;
  const column = document.querySelector('header[class*="bg-background"]')!.parentElement!;
  const tabBar = leadRail.firstElementChild!;
  expect(leadRail.closest('main')).toBeNull();
  expect(column.querySelector('main')).not.toBeNull();
  expect(column.nextElementSibling?.contains(leadRail)).toBe(true);
  expect(tabBar.className).toMatch(/\bh-13\b/);
  expect(tabBar.className).not.toMatch(/\bborder-b\b/);
  expect(tabBar.textContent).toMatch(/Agents.*Source/);
}

function showProject(relay: ReturnType<typeof fakeRelay>) {
  const project = { projectId: 'p-a', engine: 'active', summary: { title: 'Alpha', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 0 } };
  // The header remounts into the shell portal after the inline header first subscribes.
  const subId = relay.sent.findLast((message) => message.view?.name === 'projects')?.subId;
  relay.say({ type: 'view.patch', subId, rev: 1, view: { name: 'projects', value: { projects: [project] } } });
}

test('inside the app the one top bar holds a pulsing connection dot, the ellipsized title and the chats dropdown, tightly grouped, with no desktop rail toggle (an Activity button below xl)', async () => {
  const dotOf = () => inBar('[role="img"][aria-label]:has([data-tone])');
  screenWidth(false);
  const desktop = renderLeadChat(true);
  await openChat(desktop);
  expect(document.querySelectorAll('header')).toHaveLength(1);
  expect(dotOf()?.getAttribute('aria-label')).toMatch(/^(Connected|Reconnecting)$/);
  expect(dotOf()?.querySelector('[data-tone]')?.className).toContain('animate-pulse motion-reduce:animate-none');
  expect(dotOf()!.compareDocumentPosition(inBar('h1')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  showProject(desktop);
  const title = inBar('h1')!;
  const breadcrumb = title.parentElement!;
  expect(title.className).toContain('min-w-0 truncate');
  expect(breadcrumb.className).toContain('gap-2');
  expect(breadcrumb.querySelectorAll('[data-slot="popover-trigger"]')).toHaveLength(1);
  expect(title.previousElementSibling?.textContent).toBe('Alpha');
  expect(title.nextElementSibling?.textContent).toBe('1 chat');
  for (const label of ['Search this chat', 'New chat']) {
    expect(inBar(`[aria-label="${label}"]`)?.className).toContain('rounded-full');
  }
  // below xl the rail is not docked: the Activity button is its only way in
  expect(inBar('button[aria-label="Activity"]')?.className).toContain('size-8');
  act(() => desktop.root.unmount());
  document.body.innerHTML = '';

  screenWidth(true);
  const docked = renderLeadChat(true);
  await openChat(docked);
  expect(inBar('button[aria-label="Activity"]')).toBeNull();
  expect(inBar('[aria-label="Lead panel"]')).toBeNull();
  expectRailBesideTopBar();
  act(() => docked.root.unmount());
});

test('on a phone the one top bar\'s title opens the chats (led by the dot) and an Activity button is 44 px; a bare screen lays its header out inline', async () => {
  screenWidth(false, true);
  const phone = renderLeadChat(true);
  await openChat(phone);
  const title = inBar('button[aria-haspopup="dialog"]');
  expect(title?.textContent).toBe('Plan M6/03 · 1 chat');
  expect(title?.querySelector('[data-tone]')).not.toBeNull();
  expect(inBar('[data-slot="popover-trigger"]')).toBeNull();
  expect(inBar('button[aria-label="Activity"]')?.className).toContain('size-11');
  act(() => phone.root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();

  const bare = renderLeadChat();
  await openChat(bare);
  expect(document.querySelectorAll('header')).toHaveLength(0);
  expect(document.querySelector('[data-slot="page-header"] h1 + [data-slot="popover-trigger"]')).not.toBeNull();
  act(() => bare.root.unmount());
});

test('on a phone the title opens the Chats sheet with New chat and Search this chat; Search closes it and leaves focus in the search box, and Activity opens the rail items with pinned tabs, closing on a row', async () => {
  screenWidth(false, true);
  const screen = renderLeadChat();
  await openChat(screen);
  const sheet = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.textContent?.includes('Chats'));
  act(() => document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click());
  expect(sheet()?.querySelector('[data-slot="popover-content"]')).toBeNull();
  expect(Array.from(sheet()!.querySelectorAll('[role="radio"]')).map((each) => each.textContent)).toEqual(['Active 1', 'Archived']);
  act(() => textButton('Search this chat').click());
  await act(() => new Promise((done) => setTimeout(done, 0)));
  expect(sheet()).toBeUndefined();
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Search messages');

  // closed, the sheet subscribes to nothing: its views open with it
  expect(screen.subOf('workRail')).toBeUndefined();
  act(() => button('Activity').click());
  feedRail(screen);
  const activity = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.textContent?.includes('Activity'))!;
  // the tabs are the sheet's fixed row, the items scroll under them
  expect(activity().querySelector('[aria-label="Inspector"]')).not.toBeNull();
  expect(activity().querySelector('.overflow-y-auto [aria-label="Inspector"]')).toBeNull();
  expect(Array.from(activity().querySelectorAll('[data-slot="toggle-group-item"]')).map((tab) => tab.textContent)).toEqual(['Agents', 'Source']);
  expect(Array.from(activity().querySelectorAll('section[aria-label]')).map((each) => each.getAttribute('aria-label'))).toEqual(['Needs you', 'Active']);
  act(() => (Array.from(activity().querySelectorAll<HTMLElement>('[role="button"]')).find((row) => row.textContent?.includes('Composer')))!.click());
  // the row closes the sheet and opens the slice, live
  expect(Array.from(document.querySelectorAll('[role="dialog"]')).some((each) => each.textContent?.startsWith('Activity'))).toBe(false);
  expect(screen.sent.some((message) => message.view?.name === 'slice' && message.view.sliceId === SLICE)).toBe(true);
  act(() => screen.root.unmount());
});

test('the chats dropdown starts a new chat and opens search, closing itself, and Ctrl/⌘ + F still opens search', async () => {
  const screen = renderLeadChat();
  await openChat(screen);
  dropdownAction('Search this chat');
  expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  // the popover hands back focus a tick after it closes: the search box keeps it
  await act(() => new Promise((done) => setTimeout(done, 0)));
  expect(document.activeElement?.getAttribute('aria-label')).toBe('Search messages');
  act(() => void document.querySelector('input[aria-label="Search messages"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('input[aria-label="Search messages"]')).toBeNull();
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })));
  expect(document.querySelector('input[aria-label="Search messages"]')).not.toBeNull();
  dropdownAction('New chat');
  expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
  expect(document.querySelector('h1')?.textContent).toBe('New chat');
  act(() => screen.root.unmount());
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

test("the rail's Agents section lists Lead's working agents live from the chats view, and a row opens its transcript read-only, kept done until the run finishes", async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  await openChat(screen);
  expect(runningSection()).toBeFalsy();

  runningPatch(screen, 2, [worker('running'), sideChat]);
  expect(runningRow('Fix the parser').querySelector('[data-tone="building"]')).not.toBeNull();
  openAgent('Fix the parser');
  expect(runningRow('Fix the parser').textContent).toContain('Coder');
  const sub = screen.sent.findLast((message) => message.type === 'stream.sub' && (message.stream as { sessionId?: string } | undefined)?.sessionId === WORKER);
  expect(sub).toBeDefined();
  // the worker asked a question still open, and its newest reply carries a handoff: both settled, nothing to press
  const asked = { id: 1, ordinal: 1, turnId: 1, at: 0, streaming: false, kind: 'question', title: 'Keep the old parser?', questionKind: 'choice', state: 'open', answer: null, options: [{ id: 'o0', label: 'Keep it' }] };
  const handoff = fenced({ type: 'handoff', from: { runner: 'claude', model: 'opus' }, to: { runner: 'codex', model: 'gpt-5.5' }, resetsAt: null });
  const chunk = { items: [asked, item(2, 'assistant_message', `Parser fixed.\n\n${handoff}`)], more: false };
  screen.say({ type: 'stream.delta', subId: sub?.subId, seq: 1, stream: { name: 'chat', chunk } });
  screen.flush();
  expect(shown()).toContain('Parser fixed.');
  expect(shown()).toContain('Keep the old parser?');
  expect(inTranscript('textarea')).toEqual([]);
  expect(inTranscript('button').filter((text) => /Keep it|Other|Send|Move chat|Wait/.test(text))).toEqual([]);
  // the worker's replies are named for it, not for Lead
  expect(inTranscript('article span.font-medium')).toContain('Coder');

  // the worker reports: still listed, marked done, in the rail and the open transcript alike
  runningPatch(screen, 3, [worker('done', 61_000), sideChat]);
  expect(runningRow('Fix the parser').textContent).toContain('done');
  expect(runningRow('Fix the parser').textContent).toContain('1m');
  expect(shown()).toContain('done');

  // workers finish_run drops the worker and the ended side chat leaves: the rail empties, the open transcript stays as last listed
  runningPatch(screen, 4);
  expect(runningSection()).toBeFalsy();
  expect(shown()).toContain('Parser fixed.');
  expect(shown()).toContain('done');
  expect(inTranscript('[aria-label="Running"]')).toEqual([]);
  // the agents come from the view alone: no list read at all, the archive is only read once its shelf is opened
  expect(screen.sent.filter((message) => message.call?.name === 'chat.list')).toEqual([]);

  // a worker that fails is marked so in its row
  runningPatch(screen, 5, [worker('failed', 61_000)]);
  expect(runningRow('Fix the parser').textContent).toContain('failed');
  act(() => screen.root.unmount());
});

test('a Work link carries its parameters in the hash', () => {
  const Probe = () => {
    const location = useLocation();
    const params = location.kind === 'project' ? location.params : new URLSearchParams();
    return <p>{[params.get('tab'), params.get('milestone'), params.get('hl'), params.get('hlm')].join('|')}</p>;
  };
  const go = (hash: string) => act(() => void ((window.location.hash = hash), window.dispatchEvent(new HashChangeEvent('hashchange'))));
  go(workHref({ sliceIds: [SLICE as SliceId, OTHER_SLICE as SliceId], milestoneIds: [MILESTONE as MilestoneId] }, 'p-a'));
  const probe = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => probe.render(<Probe />));
  expect(document.body.textContent).toBe(`roadmap|${MILESTONE}|${SLICE},${OTHER_SLICE}|${MILESTONE}`);
  go('#/p/p-a/work');
  expect(document.body.textContent).toBe('|||');
  go('');
  act(() => probe.unmount());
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
  screen.say({ type: 'view.patch', subId: screen.subOf('roadmapScope'), rev: 1, view: { name: 'roadmapScope', value: { milestones, slices: [live(SLICE, 0), live(OTHER_SLICE, 1)] } } });
}

test("a turn's roadmap changes show as one live card, and a slice card that card already shows is not drawn again; others stay", async () => {
  const screen = renderLeadChat();
  await roadmapTurn(screen);
  expect(screen.sent.filter((message) => message.view?.name === 'roadmapScope')).toHaveLength(1);
  expect(Array.from(document.querySelectorAll('[data-slice]')).map((row) => row.getAttribute('data-slice'))).toEqual([SLICE, OTHER_SLICE]);
  expect(feedText()).not.toContain('Static twin');
  expect(feedText()).toContain('Older slice');
  expect(feedText()).toContain('Which theme first?');
  act(() => screen.root.unmount());
});

test('a live card row and a slice card open the slice slide-over in Lead Chat, and Open in Roadmap goes to exactly the card\'s items', async () => {
  const screen = renderLeadChat();
  await roadmapTurn(screen);
  act(() => textButton('Open in Roadmap').click());
  expect(window.location.hash).toBe(`#/p/p-a/work?tab=roadmap&milestone=${MILESTONE}&hl=${SLICE}%2C${OTHER_SLICE}&hlm=${MILESTONE}`);
  act(() => (document.querySelector(`[data-slice="${OTHER_SLICE}"] [role="button"]`) as HTMLElement).click());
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
  const shown = 'opus · medium· 4.0s· 900 in / 120 out· 10% cache';

  await open(1);
  chunk(1, [item(1, 'user_message', 'Plan it'), item(2, 'assistant_message', 'Planned.'), moved('pending')], [ran]);
  expect(footer()).toBe(shown);
  expect(divider()).toContain('Context handoff pending');

  // the owner picks another model: the picker changes, the reply's footer still says what that turn ran on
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
  expect(divider()).toContain('Switched to gpt-5.5');
  expect(footer()).toBe(shown);
  act(() => again.unmount());
});

const THREAD_USAGE = {
  asOfTurnId: 1, totalTurns: 1, totalInputTokens: 2_000, totalOutputTokens: 2_000, totalCacheReadTokens: 10_000, totalCacheWriteTokens: 0, totalCostUsd: 0, hasPartialTelemetry: false,
  byModel: [{ runner: 'claude' as const, model: 'opus', turns: 1, inputTokens: 2_000, outputTokens: 2_000, cacheReadTokens: 10_000, cacheWriteTokens: 0, costUsd: 0, partialTurns: 0 }],
};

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

  // a turn reporting its context moves the meter; Compact compacts this chat
  caughtUp([{ turnId: 1, runner: 'claude', model: 'opus', effort: 'medium', state: 'done', startedAt: 0, endedAt: 0, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thoughtTokens: 0, contextUsed: 190_000, contextSize: 200_000, telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null }]);
  expect(meter()?.getAttribute('data-context-meter')).toBe('destructive');
  act(() => (meter() as HTMLButtonElement).click());
  // the popover carries the thread's totals (prompt = input + cache) and the way to the usage tab
  expect(document.querySelector('[data-thread-usage]')!.textContent).toContain('Thread total · 12k in / 2k out');
  expect(Array.from(document.querySelectorAll('button')).some((each) => each.textContent === 'View usage')).toBe(true);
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
  dropdownAction('New chat');
  expect(calls('chat.update').at(-1)).toEqual({ set: 'draft', sessionId: CHAT, text: 'unsent' });
  expect(box().value).toBe('');
  openChats();
  act(() => textButton('Plan M6/03').click());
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

test('Ctrl+F searches this chat once typing pauses, counts and lists its matches newest first, and Enter jumps the feed to each, ringed, without snapping back to the end', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // the feed scrolls as a browser's would: to where it is told, its scroll event a frame later; a snap to the end is recorded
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

  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true })));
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

  // Enter goes to the newest match: its exchange is scrolled to the middle of the feed and the message is ringed
  snaps.length = 0;
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(count()).toBe('1 / 2');
  // a reply arriving before the scroll lands leaves the reader on the match rather than following the end
  streamChunk(screen, 4, [item(70, 'assistant_message', 'Later')]);
  expect(snaps).toEqual([]);
  act(() => scrolled());
  expect(document.querySelector('.ring-2')?.textContent).toBe('Reply 20');

  // Shift + Enter cycles back round; Escape closes the bar
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })));
  expect(count()).toBe('2 / 2');
  act(() => scrolled());
  expect(document.querySelector('.ring-2')?.textContent).toBe('Reply 1');
  // after a click on a match, Ctrl+F puts the cursor back in the box, and Escape on the list closes the bar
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

test('a match not loaded is jumped to by reading only the page around it, scrolled into view and ringed, then paged both ways from there, while live replies keep streaming and Scroll to latest returns to them', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // the feed scrolls as a browser's would: an instant scroll lands at once, and it is as tall as its rows
  (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo = function scrollTo(this: HTMLElement, { top }: { top: number }) {
    this.scrollTop = top;
  };
  const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat((this.firstElementChild as HTMLElement | null)?.style.height ?? '') || 0;
  });
  const screen = renderLeadChat();
  screen.chats('idle', 1);
  await screen.answer('chat.item', { chat: summary('idle'), options: { runner: 'claude', model: 'opus', effort: 'medium' } });
  // a long chat opens on its tail of 30 exchanges, ordinals 843 to 902, older ones left on the server; the reader is at its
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

  // only the page around the match is read: nothing walks the history between it and the tail
  const transcripts = () => screen.sent.filter((message) => message.call?.name === 'chat.transcript').map((message) => message.call?.input);
  const aroundCall = screen.sent.find((message) => (message.call?.input as { around?: number } | undefined)?.around === 12);
  expect(aroundCall?.call?.input).toEqual({ sessionId: CHAT, around: 12, limit: 100 });
  expect(transcripts().every((input) => (input as { around?: number }).around === 12 || (input as { before?: number }).before === 843)).toBe(true);
  // the page around it: 10 exchanges (ordinals 1 to 20), the match in the 6th
  const page = Array.from({ length: 10 }, (_, index) => [item(1 + 2 * index, 'user_message', `Ask ${index}`), item(2 + 2 * index, 'assistant_message', index === 5 ? 'Fix the parser' : `Reply ${index}`)]).flat();
  await screen.answerCall(aroundCall, { items: page, more: false, hasMoreBefore: true, hasMoreAfter: true });
  const ringed = document.querySelector<HTMLElement>('.ring-2');
  expect(ringed?.textContent).toBe('Fix the parser');
  expect(feedText()).not.toContain('Reply late');
  // the feed is scrolled to the match: its row sits inside the 600 px view
  const feed = document.querySelector<HTMLElement>('[role="list"]')!;
  const rowTop = Number(/translateY\((\d+)px\)/.exec(ringed?.closest<HTMLElement>('[role="listitem"]')?.style.transform ?? '')?.[1]) - feed.scrollTop;
  expect(feed.scrollTop).toBeGreaterThan(0);
  expect(rowTop).toBeGreaterThanOrEqual(0);
  expect(rowTop).toBeLessThan(600);
  // and paged both ways from where it landed: the page before the window and the page after it are read at once
  expect(transcripts()).toEqual(expect.arrayContaining([{ sessionId: CHAT, before: 1, limit: 100 }, { sessionId: CHAT, after: 20, limit: 100 }]));

  // a reply streams in meanwhile: kept past the gap, and shown once the reader goes back to the latest
  streamChunk(screen, 2, [item(903, 'assistant_message', 'Later')]);
  expect(feedText()).not.toContain('Later');
  act(() => button('Scroll to latest').click());
  expect(feedText()).toContain('Later');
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
  // the retry's reply comes in its own block below the one it replaced, which is muted and marked
  streamChunk(screen, 4, [inTurn(2, item(3, 'assistant_message', 'Planned again.'))], [turnMeta(1, 'retried'), turnMeta(2, null, 1)]);
  expect(feedText()).toContain('Planned.');
  expect(feedText()).toContain('Planned again.');
  const retried = Array.from(document.querySelectorAll('[role="list"] .opacity-75'));
  expect(retried.map((each) => each.textContent)).toEqual([expect.stringContaining('RetriedPlanned.')]);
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

  // the edited message and its replies stay, muted, marked once; the new message and reply follow
  streamChunk(screen, 5, [inTurn(3, item(4, 'user_message', 'Plan it in two parts')), inTurn(3, item(5, 'assistant_message', 'Two parts.'))], [turnMeta(2, 'edited', 1), turnMeta(3, null, 2)]);
  for (const text of ['Plan it', 'Planned.', 'Planned again.', 'Plan it in two parts', 'Two parts.']) expect(feedText()).toContain(text);
  expect(feedText().match(/Edited/g)).toHaveLength(1);
  expect(textButton('Edit').closest('.opacity-75')).toBeNull(); // Edit and Retry now offered on the new turn only
  // a compaction after the reply is not the message's turn: Retry still runs the message's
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

test('an unread Lead chat shows a dot in the rail; viewing it in a visible, connected tab marks it read, and the dot clears once the server says so', async () => {
  screenWidth(true);
  const screen = renderLeadChat();
  const list = (rev: number, unread: { readonly open: boolean; readonly other: boolean }) =>
    screen.say({
      type: 'view.patch', subId: screen.subOf('chats'), rev,
      view: { name: 'chats', value: { chats: [{ ...summary('idle'), unread: unread.open }, { ...summary('idle'), sessionId: FRESH, title: 'Older', unread: unread.other }], folders: [], more: false } },
    });
  const dotted = () => Array.from(chatsSection()?.querySelectorAll('[aria-label="Unread"]') ?? []).map((dot) => dot.closest('button')?.textContent);
  setTab('hidden');
  list(1, { open: true, other: true });
  openChats();
  expect(dotted()).toEqual(['Plan M6/03', 'Older']);
  expect(reads(screen.sent)).toEqual([]);

  // shown while the connection is down: the read waits for the reconnect, with no error
  screen.lose();
  setTab('visible');
  expect(reads(screen.sent)).toEqual([]);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  screen.reopen();
  expect(reads(screen.sent)).toEqual([{ set: 'read', sessionId: CHAT }]);
  list(2, { open: false, other: true });
  expect(dotted()).toEqual(['Older']);

  act(() => textButton('Older').click());
  openChats();
  expect(watched(screen.sent).at(-1)).toBe(FRESH);
  expect(reads(screen.sent)).toEqual([{ set: 'read', sessionId: CHAT }, { set: 'read', sessionId: FRESH }]);
  list(3, { open: false, other: false });
  expect(dotted()).toEqual([]);
  act(() => screen.root.unmount());
});

test("the sidebar's Lead item carries a dot, and no other item does, while any Lead chat of the project is unread", () => {
  window.location.hash = '#/p/p-a/work';
  const relay = fakeRelay();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const themePreference = new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: relay.socket });
  act(() => root.render(<App socket={relay.socket} themePreference={themePreference} />));
  // the app paints once the host answers
  relay.say({ type: 'view.patch', subId: relay.subOf('host'), rev: 1, view: { name: 'host', value: { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: 1, initialPath: null } } } });
  showProject(relay);
  const list = (rev: number, unread: boolean) =>
    relay.say({ type: 'view.patch', subId: relay.subOf('chats'), rev, view: { name: 'chats', value: { chats: [{ ...summary('idle'), unread }], folders: [], more: false } } });
  const dotted = () => Array.from(document.querySelectorAll('nav[aria-label="Navigation"] [aria-label="Unread"]')).map((dot) => dot.closest('button')?.textContent);

  list(1, true);
  expect(dotted()).toEqual(['Lead']);
  list(2, false);
  expect(dotted()).toEqual([]);
  act(() => root.unmount());
  window.location.hash = '';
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
  expect(feedText()).toContain('Needs your answer');

  const option = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.includes('Remove slice'));
  act(() => option?.click());
  const sendCall = screen.callOf('chat.send');
  expect(sendCall?.call?.input).toEqual({ kind: 'answer', sessionId: CHAT, answers: { 'Remove slice "Board"?': 'Remove slice' } });
  await screen.answerCall(sendCall, { ok: true });
  expect(feedText()).toContain('You chose Remove slice.');

  // Engine streams the settled card (and later its execution outcome) with no answer turn in queued and no duplicate user_message bubble.
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 4,
    stream: { name: 'chat', chunk: { items: [{ ...approval, state: 'answered', answer: 'Remove slice — removed' }], more: false, queued } },
  });
  screen.flush();
  expect(bar()?.textContent).toContain('Then check docs');
  expect(bar()?.textContent).not.toContain('Remove slice');
  expect(feedText()).toContain('You chose Remove slice — removed.');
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
  expect(feedText()).not.toContain('Needs your answer'); // the release card is not a wizard question

  show([releaseRow()]);
  expect(feedText()).toContain('Awaiting you');
  act(() => textButton('Release v1.2.0').click());
  const decide = screen.callOf('release.decide');
  expect(decide).toMatchObject({ projectId: 'p-a', call: { name: 'release.decide', input: { milestoneId: MILESTONE, decision: 'go' } } });
  await screen.answerCall(decide, { ok: true });

  // the Releases screen moves it on: the chat's card follows without a second subscription
  show([releaseRow({ state: 'held', lastError: 'docker push refused' })]);
  expect(feedText()).toContain('Release failed: docker push refused');
  act(() => textButton('Retry release').click());
  expect(screen.callOf('pipeline.retry')).toMatchObject({ call: { input: { target: 'milestone', milestoneId: MILESTONE } } });

  show([releaseRow({ state: 'released', releasedAt: 6_000, commitId: 'abcdef1234567890' })]);
  expect(feedText()).toContain('Released');
  act(() => textButton('Releases').click());
  expect(window.location.hash).toBe('#/p/p-a/releases');
  window.location.hash = '';
  expect(screen.sent.filter((message) => message.view?.name === 'releases')).toHaveLength(1);
  act(() => screen.root.unmount());
});

test("an approval settled elsewhere clears \"Needs your answer\", and a release dismissed on the Releases screen shows Dismissed on its chat card", async () => {
  const screen = renderLeadChat();
  const show = await releaseTurn(screen, [releaseApproval('open', null), sliceApproval('open', null)]);
  show([releaseRow()]);
  expect(feedText()).toContain('Needs your answer');

  show([]);
  screen.say({
    type: 'stream.delta', subId: screen.subOf('chat'), seq: 3,
    stream: { name: 'chat', chunk: { items: [releaseApproval('settled', 'Dismissed'), sliceApproval('settled', 'Slice removed elsewhere')], more: false } },
  });
  screen.flush();
  expect(feedText()).not.toContain('Needs your answer');
  expect(feedText()).toContain('Dismissed: these slices were not released.');
  act(() => screen.root.unmount());
});

const SHELVED = '44444444-5555-4666-8777-888888888888' as SessionId;
const BUSY = '55555555-6666-4777-8888-999999999999' as SessionId;
const leadChat = (sessionId: SessionId, title: string, over: object = {}) => ({ ...summary('idle'), sessionId, title, ...over });
const PRIMARY = leadChat(CHAT, 'Plan M6/03', { isPrimaryLead: true });
const OLDER = leadChat(FRESH, 'Older');
const RUNNING = leadChat(BUSY, 'Busy', { state: 'running' });
const ARCHIVED = leadChat(SHELVED, 'Shelved', { archivedAt: 5 });

/** The rail's chats on a fake relay: the `chats` view patched to the active chats; the archive is read (see `answerArchived`) only once its shelf is shown. */
function manageChats(wide: boolean) {
  screenWidth(wide);
  const screen = renderLeadChat();
  const list = (rev: number, chats: readonly object[]) =>
    screen.say({ type: 'view.patch', subId: screen.subOf('chats'), rev, view: { name: 'chats', value: { chats, folders: [], more: false } } });
  list(1, [PRIMARY, OLDER, RUNNING]);
  return { ...screen, list };
}
const answerArchived = (screen: ReturnType<typeof manageChats>, chats: readonly object[], more = false) => screen.answer('chat.list', { chats, folders: [], more });
const archivedReads = (screen: ReturnType<typeof manageChats>) => screen.sent.filter((message) => message.call?.name === 'chat.list');
/** The top bar's chat switcher opens its chats downward in a popover: `chatsSection` is that popover, once opened. */
const openChats = () => act(() => chatsTrigger().click());
const chatsSection = () => document.querySelector('[data-slot="popover-content"]');
const chatRows = () => Array.from(chatsSection()?.querySelectorAll('li > button:not([aria-haspopup])') ?? []).map((row) => row.textContent);
const chatMenu = (title: string) => act(() => button(`Chat actions for ${title}`).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const action = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.trim() === label);
  if (found === undefined) throw new Error(`no menu action ${label}`);
  return found;
};
const disabledActions = () => Array.from(document.querySelectorAll('[role="menuitem"][data-disabled]')).map((each) => each.textContent?.trim());
const titleBox = () => document.querySelector<HTMLInputElement>('input[aria-label="Chat title"]');
const typeTitle = (text: string) => {
  const box = titleBox()!;
  act(() => (Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box, text), box.dispatchEvent(new Event('input', { bubbles: true }))));
  act(() => void box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
};
const updates = (sent: readonly Sent[]) => sent.filter((message) => message.call?.name === 'chat.update').map((message) => message.call?.input).filter((input) => (input as { set: string }).set !== 'read');
const openedChat = (sent: readonly Sent[]) => (sent.findLast((message) => message.type === 'stream.sub')?.stream as { sessionId?: string } | undefined)?.sessionId;

test('the top bar\'s switcher manages chats: Active | Archived with counts, rename inline (never blank), archive with Undo falling back to the newest Lead chat, guards on the primary and a running chat', async () => {
  const screen = manageChats(true);
  openChats();
  expect(Array.from(chatsSection()?.querySelectorAll('[role="radio"]') ?? []).map((each) => each.textContent)).toEqual(['Active 3', 'Archived']);
  expect(chatRows()).toEqual(['Plan M6/03', 'Older', 'Busy']);

  // the primary Lead chat and a chat replying can be renamed, never archived or deleted
  chatMenu('Plan M6/03');
  expect(disabledActions()).toEqual(['Archive', 'Delete…']);
  expect(document.querySelector('[role="menu"]')?.textContent).toContain('The primary Lead chat always stays');
  closeMenu();
  chatMenu('Busy');
  expect(disabledActions()).toEqual(['Archive', 'Delete…']);
  closeMenu();

  // rename inline: blank is refused, Esc leaves it, Enter saves
  act(() => textButton('Older').click());
  expect(openedChat(screen.sent)).toBe(FRESH);
  expect(chatsSection()).toBeNull(); // opening a chat closes the popover
  openChats();
  chatMenu('Older');
  act(() => action('Rename').click());
  typeTitle('   ');
  expect(titleBox()?.getAttribute('aria-invalid')).toBe('true');
  act(() => void titleBox()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  expect(chatsSection()).not.toBeNull(); // Esc leaves the rename, not the popover
  expect(titleBox()).toBeNull();
  chatMenu('Older');
  act(() => action('Rename').click());
  typeTitle('Renamed');
  expect(titleBox()).toBeNull();
  expect(updates(screen.sent)).toEqual([{ set: 'title', sessionId: FRESH, title: 'Renamed' }]);

  // archiving the open chat falls back to the newest Lead chat and offers Undo
  chatMenu('Older');
  act(() => action('Archive').click());
  await screen.answer('chat.update', { ok: true });
  expect(openedChat(screen.sent)).toBe(CHAT);
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Archived “Older”');
  act(() => textButton('Undo').click());
  expect(updates(screen.sent).slice(1)).toEqual([{ set: 'archived', sessionId: FRESH, archived: true }, { set: 'archived', sessionId: FRESH, archived: false }]);

  // a listed chat that leaves the view (archived or deleted by Lead) while open falls back too, to the newest, not an older primary one
  act(() => textButton('Busy').click());
  expect(openedChat(screen.sent)).toBe(BUSY);
  screen.list(2, [OLDER, PRIMARY]);
  expect(openedChat(screen.sent)).toBe(FRESH);
  // the archive is never read while its shelf stays closed and the open chat is an active one
  expect(archivedReads(screen)).toEqual([]);
  act(() => screen.root.unmount());
});

test('Delete asks in a modal, deletes the chat and falls back to the primary Lead chat; below xl every row keeps a 44 px ⋯', async () => {
  const screen = manageChats(false);
  openChats();
  const trigger = button('Chat actions for Older');
  expect(trigger.className).toContain('max-xl:size-11');
  expect(trigger.className.split(' ').filter((name) => name.includes('opacity-0'))).toEqual(['xl:opacity-0']);

  const showArchived = () => act(() => chatsSection()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click());
  showArchived();
  await answerArchived(screen, [ARCHIVED]);
  expect(chatRows()).toEqual(['Shelved']);
  // opening a chat closes the popover
  act(() => textButton('Shelved').click());
  expect(chatsSection()).toBeFalsy();
  expect(openedChat(screen.sent)).toBe(SHELVED);
  openChats();
  showArchived();

  chatMenu('Shelved');
  expect(disabledActions()).toEqual([]);
  act(() => action('Delete…').click());
  const dialog = () => Array.from(document.querySelectorAll('[role="dialog"]')).find((each) => each.textContent?.includes('Delete chat'));
  expect(dialog()?.textContent).toContain('“Shelved” and its whole transcript will be deleted');
  act(() => textButton('Cancel').click());
  expect(dialog()).toBeUndefined();
  expect(screen.callOf('chat.end')).toBeUndefined();

  openChats(); // choosing Delete… closed the popover for the dialog
  chatMenu('Shelved');
  act(() => action('Delete…').click());
  act(() => textButton('Delete').click());
  expect(screen.callOf('chat.end')?.call?.input).toEqual({ how: 'delete', sessionIds: [SHELVED] });
  await screen.answer('chat.end', { ok: true });
  expect(dialog()).toBeUndefined();
  expect(openedChat(screen.sent)).toBe(CHAT);
  // the archive is read again, without it, when its shelf is shown again
  expect(archivedReads(screen)).toHaveLength(1);
  openChats();
  await answerArchived(screen, []);
  expect(archivedReads(screen)).toHaveLength(2);
  expect(chatRows()).toEqual([]);
  expect(chatsSection()?.textContent).toContain('No archived chats');
  act(() => screen.root.unmount());
});

test('the Archived shelf pages: a full page says "Archived N+" and Load more reads before the oldest shown; an archived chat opened keeps its title and can be unarchived from its own menu', async () => {
  const screen = manageChats(true);
  openChats();
  act(() => chatsSection()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click());
  await answerArchived(screen, [ARCHIVED], true);
  const badge = () => chatsSection()?.querySelectorAll('[role="radio"]')[1]?.textContent;
  expect(badge()).toBe('Archived 1+');
  act(() => textButton('Load more').click());
  expect(screen.callOf('chat.list')?.call?.input).toEqual({ archived: 'only', limit: 50, before: 5 });
  // a second press while that page is on its way sends nothing more
  act(() => textButton('Load more').click());
  expect(archivedReads(screen)).toHaveLength(2);
  await answerArchived(screen, []);
  expect(badge()).toBe('Archived 1');
  // an archived chat opened from its shelf keeps its own title in the top bar
  act(() => Array.from(chatsSection()!.querySelectorAll<HTMLButtonElement>('li > button')).find((row) => row.textContent === 'Shelved')!.click());
  expect(document.querySelector('h1')?.textContent).toBe('Shelved');
  openChats();
  act(() => chatsSection()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click());

  chatMenu('Shelved');
  act(() => action('Unarchive').click());
  expect(screen.callOf('chat.update')?.call?.input).toEqual({ set: 'archived', sessionId: SHELVED, archived: false });
  await screen.answer('chat.update', { ok: true });
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Restored “Shelved”');
  act(() => screen.root.unmount());
});

test('the archive is read lazily: not on mount or a chat switch, but when its shelf opens or the open chat is an archived one; a Load more is sent once and dropped when a fresh read overtakes it', async () => {
  const screen = manageChats(true);
  openChats();
  act(() => textButton('Older').click());
  expect(archivedReads(screen)).toEqual([]);

  const older = leadChat(FRESH, 'Older', { archivedAt: 6 });
  openChats();
  act(() => chatsSection()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1]!.click());
  expect(archivedReads(screen)).toHaveLength(1);
  await answerArchived(screen, [ARCHIVED], true);
  act(() => textButton('Load more').click());
  act(() => textButton('Load more').click());
  expect(archivedReads(screen)).toHaveLength(2);
  // the active list changes while that page is on its way: the fresh read replaces the list, and the late page is dropped
  screen.list(2, [PRIMARY, RUNNING]);
  expect(archivedReads(screen)).toHaveLength(3);
  await screen.answerCall(archivedReads(screen)[2], { chats: [older], folders: [], more: true });
  await screen.answerCall(archivedReads(screen)[1], { chats: [ARCHIVED], folders: [], more: false });
  expect(chatRows()).toEqual(['Older', 'Load more']); // the fresh page only: the late one's Shelved is not appended

  // an archived chat is open: the archive is kept current with the popover closed
  act(() => textButton('Older').click());
  expect(chatsSection()).toBeNull();
  screen.list(3, [PRIMARY]);
  expect(archivedReads(screen)).toHaveLength(4);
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
  expect(compact.textContent).toContain('Lead is replying — compact once it finishes');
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
  expect(options().map((option) => option.textContent)).toEqual(['Researchresearchinvestigate1 step', 'Architecturearchitecturedesign1 step', 'Auditauditinvestigate1 step']);
  expect(options()[0]!.querySelector('svg.lucide-flask-conical')).not.toBeNull(); // a thinking playbook shows the research glyph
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
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('No command /deploy. Type / to see the commands.');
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

  // a slice named with it is ticked once it is listed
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

test('/btw streams a side answer into a dashed card off the thread, with Stop, Copy and Esc; /status shows a live snapshot with Quick Compact and writes nothing; /preview and /new run at once', async () => {
  const BTW = '22222222-3333-4444-8555-666666666666';
  const screen = renderLeadChat();
  const { sent, callOf, say, subOf, flush } = screen;
  await openChat(screen);
  const box = await (async () => {
    const typed = type('/btw why is CI slow?');
    await press(typed);
    return typed;
  })();
  expect(callOf('chat.btw')?.call?.input).toEqual({ sessionId: CHAT, question: 'why is CI slow?' });
  await screen.answer('chat.btw', { btwSessionId: BTW });
  expect(box.value).toBe('');
  const card = () => document.querySelector('section[aria-label="Side question"]');
  expect(card()?.textContent).toContain('Not added to this thread’s context');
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
  say({ type: 'view.patch', subId: subOf('workRail'), rev: 1, view: { name: 'workRail', value: { active: [running], queued: [], recent: [], playbooks: [] } } });
  say({ type: 'view.patch', subId: subOf('baseline'), rev: 1, view: { name: 'baseline', value: { standing: 'failing', checkedAt: null } } });
  expect(status()?.textContent).toContain('1 running · 0 need you · 0 queued');
  expect(status()?.textContent).toContain('Main failing');
  expect(sent.filter((message) => message.call !== undefined)).toHaveLength(calls);
  act(() => textButton('Quick Compact').click());
  expect(callOf('chat.compact')?.call?.input).toEqual({ sessionId: CHAT });
  act(() => button('Dismiss (Esc)').click());
  expect(status()).toBeNull();

  await press(type('/usage'));
  expect(document.querySelector('section[aria-label="Usage"]')?.textContent).toContain('/usage');
  act(() => void document.querySelector('section[aria-label="Usage"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  expect(document.querySelector('section[aria-label="Usage"]')).toBeNull();

  await press(type('/preview'));
  expect(window.location.hash).toBe('#/p/p-a/preview');
  window.location.hash = '';
  await press(type('/new'));
  await press(type('Hello'));
  expect(callOf('chat.open')).toBeDefined();
  act(() => screen.root.unmount());
});
