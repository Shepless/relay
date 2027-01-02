// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type Subscription, type SubscriptionAuthFlow } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { SettingsModal } from '../layouts/SettingsModal';
import { useLocation } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import { Subscriptions } from './Subscriptions';
import { RelaySocket } from '../transport/ws';
import { SubscriptionAuthSheet, type AuthSheetTab } from '../components/SubscriptionAuthSheet';

/** Every root a test mounts, so `afterEach` unmounts them all even when an assertion threw first. */
const roots: Root[] = [];
type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

/** The screen as the app mounts it: inside the settings modal the hash names, whose tab bar carries its count and actions. */
function InModal() {
  const location = useLocation();
  return <SettingsModal location={location} updateTo={null} render={() => <Subscriptions />} />;
}

/** The Subscriptions page on a socket over a fake wire: `show` pushes the view, `input` reads a call's input, `answer` answers it. */
function renderSubscriptions({ inModal = false, otherReader = false, tab }: { readonly inModal?: boolean; readonly otherReader?: boolean; readonly tab?: string } = {}) {
  const { sent, events, socket } = openWire<Sent>();
  if (otherReader) socket.subscribeView({ name: 'subscriptions' });
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() =>
    root.render(
      <TransportProvider socket={socket}>{inModal ? <InModal /> : <Subscriptions tab={tab} />}</TransportProvider>,
    ),
  );
  const subId = sent.find((message) => message.view?.name === 'subscriptions')?.subId;
  let rev = 0;
  const fail = (message: string) => act(() => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message } })));
  const subscribed = () => sent.filter((message) => message.view?.name === 'subscriptions').length;
  const show = (subscriptions: object[]) => act(() => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: ++rev, view: { name: 'subscriptions', value: { subscriptions } } })));
  const calls = (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input);
  const answer = async (name: string, output: object) => {
    const call = sent.findLast((message) => message.call?.name === name);
    await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
  };
  return { root, show, fail, subscribed, calls, answer };
}
const subscription = (id: string, label: string, extra: object = {}) => ({
  id, label, providerKey: 'acp', launch: { command: 'npx', args: ['-y', `${id}-acp`], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: { label: null, email: 'owner@example.test', plan: 'Max' }, signInCommand: null, authMethods: [] },
  capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [], ...extra,
});
const window5h = { id: '5h', label: '5-hour limit', scope: null, usedPercent: 100, resetsAt: Date.now() + 3_600_000, status: null, polledAt: 0 };
const card = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`) ?? (() => { throw new Error(`no card ${label}`); })();
const buttonIn = (scope: ParentNode, text: string) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (scope: ParentNode, text: string) => act(() => buttonIn(scope, text).click());
const fill = (label: string, value: string) => {
  const field = Array.from(document.querySelectorAll('label')).find((each) => each.textContent?.startsWith(label))?.querySelector('input, textarea') as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set;
  act(() => { setter?.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })); });
};
/** Opens a ⋯ menu the way a keyboard does (Radix opens on pointer down or Enter, never on a bare click), and picks its item. */
const pick = async (menu: string, item: string) => {
  act(() => void buttonIn(document, menu).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.startsWith(item));
  if (found === undefined) throw new Error(`no menu item ${item}`);
  await act(async () => found.click());
};
const drawer = () => document.querySelector<HTMLElement>('[role="dialog"]') ?? (() => { throw new Error('no drawer open'); })();
afterEach(async () => {
  // Unmount inside act so effects clean up and React's scheduler has no work left to fire once jsdom is torn down.
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.body.innerHTML = '';
  window.location.hash = '';
  vi.unstubAllGlobals();
});
test('each subscription is a card with its usage, state, sign-in, capabilities, models and connector, and its actions call the server', async () => {
  const screen = renderSubscriptions();
  screen.show([
    subscription('work', 'OpenCode Work', {
      quotaWindows: [window5h],
      capabilities: { ...EMPTY_CAPABILITIES, images: true, loadSession: true },
      models: [{ id: 'oc-large', label: 'OpenCode Large' }],
      version: { ...DEFAULT_VERSION, current: '1.0.0', available: '1.1.0', updateKind: 'npm', note: { text: 'Updated from 0.9.0', bad: false, undo: '0.9.0' } },
    }),
    subscription('codex', 'ChatGPT Pro', { status: 'auth_required', auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] } }),
    subscription('claude', 'Claude Code', {
      providerKey: 'claude',
      auth: { signedIn: true, account: { label: "owner@example.test's Organization", email: 'owner@example.test', plan: 'default_claude_max_20x' }, signInCommand: null, authMethods: [] },
      quotaWindows: [
        { ...window5h, usedPercent: 100, resetsAt: Date.now() - 60_000 },
        { ...window5h, id: 'week', label: 'Weekly limit', usedPercent: 40, resetsAt: null, status: 'Resets Mon 9am' },
      ],
    }),
  ]);
  const claude = card('Claude Code');
  expect(claude.querySelector('h2')?.parentElement?.querySelector('[data-plan-badge]')?.textContent).toBe('Max 20x');
  expect(claude.textContent).toContain('claude · owner@example.test ·');
  expect(claude.textContent).not.toContain("owner@example.test's Organization");
  expect(claude.textContent).not.toContain('owner@example.test · Max');
  expect(card('ChatGPT Pro').querySelector('[data-plan-badge]')).toBeNull();
  expect(Array.from(claude.querySelectorAll('[role="progressbar"]')).map((meter) => [meter.getAttribute('aria-valuenow'), meter.getAttribute('data-tone')])).toEqual([['0', 'primary'], ['40', 'primary']]);
  expect(() => buttonIn(claude, 'Carry on')).toThrow();
  const work = card('OpenCode Work');
  const workMeter = work.querySelector('[role="progressbar"]');
  expect(workMeter?.getAttribute('aria-valuenow')).toBe('100');
  expect(workMeter?.getAttribute('data-tone')).toBe('destructive');
  click(work, 'Refresh');
  await screen.answer('global.subscriptions.probe', { models: [], subscriptions: [] });
  click(work, 'Carry on');
  await screen.answer('global.subscriptions.change', { ok: true });
  await pick('OpenCode Work actions', 'Update to v1.1.0');
  await screen.answer('global.subscriptions.change', { ok: true });
  await pick('OpenCode Work actions', 'Undo to v0.9.0');
  await screen.answer('global.subscriptions.change', { ok: true });
  await pick('OpenCode Work actions', 'Remove…');
  click(document, 'Confirm remove');
  expect(screen.calls('global.subscriptions.probe')).toEqual([{ id: 'work', force: true }]);
  expect(screen.calls('global.subscriptions.change')).toEqual([
    { op: 'carryOn', id: 'work' },
    { op: 'update', id: 'work', targetVersion: '1.1.0' },
    { op: 'update', id: 'work', targetVersion: '0.9.0' },
    { op: 'remove', id: 'work' },
  ]);
  await pick('Subscription actions', 'Refresh all');
  await screen.answer('global.subscriptions.probe', { models: [], subscriptions: [] });
  expect(screen.calls('global.subscriptions.probe').at(-1)).toEqual({ force: true });
  click(card('ChatGPT Pro'), 'Sign in');
});
test('signed-in cards show secretHints badges, Re-authenticate, Manage token / API key, confirmed Sign out, and Continue sign-in for active flows', async () => {
  const screen = renderSubscriptions();
  screen.show([
    subscription('claude', 'Claude Code', {
      providerKey: 'claude',
      auth: {
        signedIn: true,
        account: { label: null, email: 'owner@example.test', plan: 'Pro' },
        signInCommand: 'claude auth login',
        authMethods: [],
        secretHints: [{ envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••1234', updatedAt: Date.UTC(2026, 11, 1) }],
        authFlow: null,
      },
    }),
    subscription('codex', 'Codex', {
      providerKey: 'codex',
      status: 'auth_required',
      auth: {
        signedIn: false,
        account: null,
        signInCommand: 'codex login --device-auth',
        authMethods: [],
        secretHints: [],
        authFlow: {
          phase: 'waiting',
          methodId: 'device',
          interaction: {
            kind: 'device_code',
            url: 'https://auth.openai.com/codex/device',
            code: 'ABCD-1234',
            prompt: 'Enter this code.',
            expiresAt: Date.now() + 300_000,
          },
          message: null,
          startedAt: Date.now(),
          expiresAt: Date.now() + 300_000,
        },
      },
    }),
  ]);
  // Masked secretHint badge on signed-in card
  const claude = card('Claude Code');
  expect(claude.querySelector('[aria-label="Stored credentials"]')?.textContent).toContain('CLAUDE_CODE_OAUTH_TOKEN·••••1234');
  // Re-authenticate opens SubscriptionAuthSheet on interactive tab
  await pick('Claude Code actions', 'Re-authenticate');
  expect(drawer().textContent).toContain('Re-authenticate Claude Code');
  expect(drawer().textContent).toContain('Claude.ai account');
  click(drawer(), 'Close');
  // Manage token / API key opens SubscriptionAuthSheet on secret tab
  await pick('Claude Code actions', 'Manage token / API key');
  expect(drawer().textContent).toContain('Manage token / API key');
  expect(drawer().textContent).toContain('Saved credentials');
  click(drawer(), 'Close');
  // the visible Sign out button opens the same confirmation as the menu item
  click(claude, 'Sign out');
  expect(drawer().textContent).toContain('Sign out of Claude Code?');
  click(drawer(), 'Cancel');
  expect(screen.calls('global.subscriptions.signIn')).toEqual([]);
  // Sign out… requires confirmation and calls op: 'logout'
  await pick('Claude Code actions', 'Sign out…');
  expect(drawer().textContent).toContain('Sign out of Claude Code?');
  click(drawer(), 'Confirm sign out');
  expect(screen.calls('global.subscriptions.signIn')).toEqual([{ op: 'logout', id: 'claude' }]);
  await screen.answer('global.subscriptions.signIn', { status: 'signed_out', flow: null, command: null, message: 'Signed out.' });
  // Active flow on Codex card shows Continue sign-in and resumes directly to the device code
  const codex = card('Codex');
  click(codex, 'Continue sign-in');
  expect(drawer().textContent).toContain('ABCD-1234');
});
test('a tool is added from a preset, the ACP Registry or a command of the owner’s own, and edited, from sheets; with none the page says how to add one', async () => {
  const screen = renderSubscriptions();
  screen.show([]);
  click(document, 'Add subscription');
  await screen.answer('global.subscriptions.registry', {
    presets: [{ id: 'claude', label: 'Claude Code', providerKey: 'claude', description: 'Anthropic', launch: { command: 'claude-acp', args: [], env: {} }, signInCommand: null, installed: true }],
    registry: [
      { id: 'opencode', name: 'OpenCode', description: 'Open agent', website: null, launch: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], env: {} }, version: '2.0.0', packageName: 'opencode-ai', updateKind: 'npm' },
      { id: 'webonly', name: 'Web Only', description: 'Hosted', website: null, launch: null, version: null, packageName: null, updateKind: 'own' },
    ],
    fetchedAt: 0,
  });
  click(drawer(), 'Add Claude Code');
  await screen.answer('global.subscriptions.change', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull(); // a change that went through closes the sheet
  click(document, 'Add subscription');
  await screen.answer('global.subscriptions.registry', { presets: [], registry: [{ id: 'opencode', name: 'OpenCode', description: 'Open agent', website: null, launch: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], env: {} }, version: '2.0.0', packageName: 'opencode-ai', updateKind: 'npm' }], fetchedAt: 0 });
  click(drawer(), 'ACP Registry');
  click(drawer(), 'Add OpenCode');
  await screen.answer('global.subscriptions.change', { ok: true });
  click(document, 'Add subscription');
  click(drawer(), 'Custom command');
  fill('Name', 'My Agent');
  fill('Command', 'my-agent');
  fill('Arguments', '--acp\n--quiet');
  fill('Environment', 'MY_MODE=fast');
  click(drawer(), 'Add subscription');
  expect(screen.calls('global.subscriptions.change')).toEqual([
    { op: 'add', label: 'Claude Code', providerKey: 'claude', launch: { command: 'claude-acp', args: [], env: {} } },
    { op: 'add', id: 'opencode', label: 'OpenCode', providerKey: 'acp', launch: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], env: {} } },
    { op: 'add', label: 'My Agent', providerKey: 'acp', launch: { command: 'my-agent', args: ['--acp', '--quiet'], env: { MY_MODE: 'fast' } } },
  ]);
  await screen.answer('global.subscriptions.change', { ok: true });
  screen.show([subscription('work', 'OpenCode Work', {
    providerKey: 'agy',
    capabilities: { ...EMPTY_CAPABILITIES, images: true, loadSession: true },
    models: [{ id: 'oc-large', label: 'OpenCode Large' }],
    version: { ...DEFAULT_VERSION, current: '1.0.0', available: '1.1.0', updateKind: 'npm' },
  })]);
  await pick('OpenCode Work actions', 'Edit');
  expect(drawer().textContent).toContain('Load session · Images');
  expect(drawer().textContent).toContain('OpenCode Large');
  expect(drawer().textContent).toContain('v1.0.0 · v1.1.0 available');
  fill('Name', 'OpenCode Team');
  fill('Command', 'bad;command');
  expect(buttonIn(drawer(), 'Save').disabled).toBe(true); // a launch Relay would refuse is never sent
  fill('Command', 'opencode');
  click(drawer(), 'Save');
  expect(screen.calls('global.subscriptions.change').at(-1)).toEqual({ op: 'edit', id: 'work', label: 'OpenCode Team', launch: { command: 'opencode', args: ['-y', 'work-acp'], env: {} }, toolBridge: 'mcp' });
});
test('the Tool bridge is chosen in the editor and a card on the CLI bridge says so', async () => {
  const screen = renderSubscriptions();
  screen.show([subscription('work', 'Copilot Work'), subscription('plain', 'Claude Plain', { toolBridge: 'mcp' })]);
  expect(card('Copilot Work').textContent).not.toContain('CLI bridge');
  await pick('Copilot Work actions', 'Edit');
  click(drawer(), 'CLI bridge (no MCP)');
  click(drawer(), 'Save');
  expect(screen.calls('global.subscriptions.change').at(-1)).toMatchObject({ op: 'edit', id: 'work', toolBridge: 'cli' });
  await screen.answer('global.subscriptions.change', { ok: true });
  screen.show([subscription('work', 'Copilot Work', { toolBridge: 'cli' }), subscription('plain', 'Claude Plain', { toolBridge: 'mcp' })]);
  expect(card('Copilot Work').textContent).toContain('CLI bridge');
  expect(card('Claude Plain').textContent).not.toContain('CLI bridge');
  await pick('Copilot Work actions', 'Edit');
  expect(drawer().querySelector('[data-state="on"]')?.textContent).toBe('CLI bridge (no MCP)'); // the editor opens on what the card runs
});
test('a custom own binary offers no Update action even when a newer version is known', async () => {
  const screen = renderSubscriptions();
  screen.show([subscription('own', 'Own Tool', { version: { ...DEFAULT_VERSION, current: '1.0.0', available: '1.1.0', updateKind: 'own' } })]);
  act(() => void buttonIn(document, 'Own Tool actions').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).map((item) => item.textContent ?? '');
  expect(items.length).toBeGreaterThan(0);
  expect(items.some((text) => text.startsWith('Update'))).toBe(false);
});
test('Accounts is the default tab, counted in the modal\'s tab bar with the Add action and menu at its trailing end; Usage & burn hides them', () => {
  window.location.hash = '#/home?settings=subscriptions';
  const screen = renderSubscriptions({ inModal: true });
  const tabs = () => Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]'));
  const trailing = () => document.querySelector('[role="tablist"]')?.nextElementSibling as HTMLElement;
  screen.show([subscription('work', 'OpenCode Work'), subscription('codex', 'Codex')]);
  expect(buttonIn(trailing(), 'Subscription actions')).toBeDefined();
  click(trailing(), 'Add subscription');
  click(drawer(), 'Close');
  window.location.hash = '#/home?settings=subscriptions.usage';
  act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
  expect(tabs()[1]?.getAttribute('aria-selected')).toBe('true');
  expect(screen.calls('global.usage.summary')).toEqual([{ days: 30 }]);
  expect(document.querySelector('[aria-label="Subscription actions"]')).toBeNull();
});
test('a view that cannot be read says so with a Retry that subscribes again, and the tab bar keeps no count', () => {
  window.location.hash = '#/home?settings=subscriptions';
  const screen = renderSubscriptions({ inModal: true });
  screen.fail('The host did not answer');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Couldn\'t read subscriptions');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  expect(screen.subscribed()).toBe(1);
  click(document, 'Try again');
  expect(screen.subscribed()).toBe(2);
});
test('Retry still subscribes again when another reader (Lead Chat) shares the view', () => {
  const screen = renderSubscriptions({ otherReader: true });
  screen.fail('The host did not answer');
  expect(screen.subscribed()).toBe(1);
  click(document, 'Try again');
  expect(screen.subscribed()).toBe(2);
});
test('the old tab name `subscriptions` opens Accounts, and `usage` opens Usage & burn, when a screen is given its tab', () => {
  const screen = renderSubscriptions({ tab: 'subscriptions' });
  screen.show([subscription('work', 'OpenCode Work')]);
  expect(card('OpenCode Work')).toBeDefined();
  const usage = renderSubscriptions({ tab: 'usage' });
  expect(usage.calls('global.usage.summary')).toEqual([{ days: 30 }]);
});
test('model count and ⋯ menu toggle an inline model catalog with formatted labels, distinct IDs, default cue, and thinking levels; empty models stay plain text', async () => {
  const screen = renderSubscriptions();
  screen.show([
    subscription('claude', 'Claude Code', {
      providerKey: 'claude',
      models: [
        { id: 'claude-sonnet-4-5-20250929', label: 'claude-sonnet-4-5-20250929' },
        { id: 'oc-large', label: 'OpenCode Large' },
        { id: 'GPT-5', label: 'GPT-5' },
      ],
      options: [
        {
          id: 'model',
          category: 'model',
          label: 'Model',
          current: 'oc-large',
          values: [
            { id: 'claude-sonnet-4-5-20250929', label: 'claude-sonnet-4-5-20250929' },
            { id: 'oc-large', label: 'OpenCode Large' },
            { id: 'GPT-5', label: 'GPT-5' },
          ],
        },
        {
          id: 'effort',
          category: 'thought_level',
          label: 'Effort',
          current: 'high',
          values: [
            { id: 'low', label: 'low' },
            { id: 'medium', label: 'medium' },
            { id: 'high', label: 'high' },
          ],
        },
      ],
    }),
    subscription('probing', 'Probing Tool', { status: 'probing' }),
    subscription('signed-in-empty', 'Empty Signed In'),
    subscription('signed-out-empty', 'Empty Signed Out', {
      status: 'auth_required',
      auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] },
    }),
  ]);

  const claude = card('Claude Code');
  const trigger = buttonIn(claude, '3 models');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(claude.querySelector('[aria-label="Claude Code models"]')).toBeNull();

  // Open via meta line trigger
  click(claude, '3 models');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  const list = claude.querySelector('[aria-label="Claude Code models"]')!;
  const rows = Array.from(list.querySelectorAll('li'));
  expect(rows).toHaveLength(3);
  expect(rows[0]!.textContent).toBe('Claude Sonnet 4.5claude-sonnet-4-5-20250929');
  expect(rows[1]!.textContent).toBe('OpenCode LargeDefaultoc-large');
  expect(rows[2]!.textContent).toBe('GPT-5');
  expect(list.parentElement?.textContent).toContain('Thinking levels: Low · Medium · High');

  // Close via ⋯ → Hide models
  await pick('Claude Code actions', 'Hide models');
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(claude.querySelector('[aria-label="Claude Code models"]')).toBeNull();

  // Re-open via ⋯ → View models
  await pick('Claude Code actions', 'View models');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(claude.querySelector('[aria-label="Claude Code models"]')).not.toBeNull();

  // Empty model states stay plain non-interactive text with no View models menu item
  for (const [label, expected] of [
    ['Probing Tool', 'Reading its models…'],
    ['Empty Signed In', 'No models found yet'],
    ['Empty Signed Out', 'No models until you sign in'],
  ] as const) {
    const emptyCard = card(label);
    expect(emptyCard.textContent).toContain(expected);
    expect(emptyCard.querySelector('button[aria-expanded]:not([data-slot="dropdown-menu-trigger"])')).toBeNull();
    expect(emptyCard.querySelector(`[aria-label="${label} models"]`)).toBeNull();
  }
  act(() => void buttonIn(document, 'Empty Signed In actions').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).map((item) => item.textContent ?? '');
  expect(items.some((text) => text === 'View models' || text === 'Hide models')).toBe(false);
});

test('a saved subscription failure keeps the provider output in technical details', () => {
  const screen = renderSubscriptions();
  screen.show([subscription('work', 'OpenCode Work', { status: 'error', lastError: 'ENOENT /opt/tool' })]);
  const row = card('OpenCode Work');
  expect(row.textContent).not.toContain('/opt/tool');
  click(row, 'Technical details');
  expect(row.querySelector('pre')?.textContent).toBe('ENOENT /opt/tool');
});

describe('SubscriptionAuthSheet', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  type Sent = { readonly type: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
  function makeSubscription(overrides: Partial<Subscription> = {}): Subscription {
    return {
      id: 'claude',
      label: 'Claude Code',
      providerKey: 'claude',
      launch: { command: 'claude-acp', args: [], env: {} },
      status: 'auth_required',
      lastError: null,
      lastProbedAt: null,
      auth: { signedIn: false, account: null, signInCommand: 'claude auth login', authMethods: [], secretHints: [], authFlow: null },
      capabilities: EMPTY_CAPABILITIES,
      options: [],
      models: [],
      version: DEFAULT_VERSION,
      quotaWindows: [],
      ...overrides,
    };
  }
  function renderSheet(subscription: Subscription, initialTab?: AuthSheetTab) {
    const sent: Sent[] = [];
    let events: { opened(): void; message(text: string): void } | undefined;
    const socket = new RelaySocket(
      (handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }),
      { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined },
    );
    act(() => events?.opened());
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const onClose = vi.fn();
    const render = (next: Subscription, tab = initialTab) =>
      act(() =>
        root.render(
          <TransportProvider socket={socket}>
            <SubscriptionAuthSheet subscription={next} initialTab={tab} onClose={onClose} />
          </TransportProvider>,
        ),
      );
    render(subscription);
    const calls = (name: string) => sent.filter((m) => m.call?.name === name).map((m) => m.call?.input);
    const answer = async (name: string, output: object) => {
      const call = sent.findLast((m) => m.call?.name === name);
      await act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: call?.callId, answer: { name, output } })));
    };
    return { root, render, calls, answer, onClose };
  }
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') ?? (() => { throw new Error('no dialog'); })();
  const buttonByText = (text: string) => {
    const found = Array.from(dialog().querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim().includes(text));
    if (!found) throw new Error(`no button containing "${text}"`);
    return found;
  };
  const clickButton = (text: string) => act(() => buttonByText(text).click());
  const fillInput = (labelText: string, value: string) => {
    const label = Array.from(dialog().querySelectorAll('label')).find((el) => el.querySelector('input') !== null && el.textContent?.includes(labelText));
    const input = label?.querySelector('input') as HTMLInputElement | null;
    if (!input) throw new Error(`no input for "${labelText}"`);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => { setter?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
    return input;
  };
  afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks(); });
  test('method picker starts selected provider method and browser_code flow handles open, copy, masked paste, verifying, and cancel', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const sub = makeSubscription();
    const sheet = renderSheet(sub);
    // Method picker renders Claude methods and starts on click
    clickButton('Claude.ai account');
    expect(sheet.calls('global.subscriptions.signIn')).toEqual([{ op: 'start', id: 'claude', methodId: 'claudeai' }]);
    const browserFlow: SubscriptionAuthFlow = {
      phase: 'waiting',
      methodId: 'claudeai',
      interaction: {
        kind: 'browser_code',
        url: 'https://claude.ai/oauth/authorize?client_id=abc',
        prompt: 'Open the sign-in page, finish signing in, then paste the one-time code below.',
        inputLabel: 'One-time code',
        secretInput: true,
      },
      message: null,
      startedAt: 1000,
      expiresAt: 301_000,
    };
    await sheet.answer('global.subscriptions.signIn', { status: 'waiting', flow: browserFlow, command: null, message: 'Waiting' });
    sheet.render({ ...sub, auth: { ...sub.auth, authFlow: browserFlow } });
    // Allowlisted URL opens with noopener,noreferrer and copies cleanly
    clickButton('Open sign-in page');
    expect(openSpy).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?client_id=abc', '_blank', 'noopener,noreferrer');
    await act(async () => buttonByText('Copy link').click());
    expect(writeText).toHaveBeenCalledWith('https://claude.ai/oauth/authorize?client_id=abc');
    expect(dialog().textContent).toContain('Copied');
    // Masked code input submits and immediately clears local React state
    const codeInput = fillInput('One-time code', 'my-secret-code-123');
    expect(codeInput.type).toBe('password');
    clickButton('Complete sign-in');
    expect(codeInput.value).toBe('');
    expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'submit', id: 'claude', code: 'my-secret-code-123' });
    // Verifying phase disables input & submit and shows verifying status
    const verifyingFlow: SubscriptionAuthFlow = { ...browserFlow, phase: 'verifying' };
    await sheet.answer('global.subscriptions.signIn', { status: 'verifying', flow: verifyingFlow, command: null, message: 'Verifying' });
    sheet.render({ ...sub, auth: { ...sub.auth, authFlow: verifyingFlow } });
    expect(dialog().textContent).toContain('Verifying sign-in…');
    expect(codeInput.disabled).toBe(true);
    expect(buttonByText('Verifying…').disabled).toBe(true);
    // Cancel calls op: 'cancel'
    clickButton('Cancel');
    expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'cancel', id: 'claude' });
    // Active verifying flow without an interaction shows verifying spinner + Cancel footer (not MethodPicker / Close)
    const directVerifyingFlow: SubscriptionAuthFlow = { ...browserFlow, phase: 'verifying', interaction: null };
    sheet.render({ ...sub, auth: { ...sub.auth, authFlow: directVerifyingFlow } });
    expect(dialog().textContent).toContain('Verifying sign-in…');
    expect(dialog().textContent).not.toContain('Choose how Relay authenticates');
    expect(() => buttonByText('Close')).toThrow();
    clickButton('Cancel');
    expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'cancel', id: 'claude' });
    // Disallowed URL blocks the Open button
    const badUrlFlow: SubscriptionAuthFlow = {
      ...browserFlow,
      phase: 'waiting',
      interaction: { ...browserFlow.interaction!, kind: 'browser_code', url: 'https://evil.example/phish', prompt: 'Open', inputLabel: 'Code', secretInput: true },
    };
    sheet.render({ ...sub, auth: { ...sub.auth, authFlow: badUrlFlow } });
    expect(dialog().querySelector('[data-slot="owner-surface"]')?.textContent).toContain('Blocked sign-in link');
    expect(dialog().innerHTML).not.toContain('evil.example');
    expect(() => buttonByText('Open sign-in page')).toThrow();
    act(() => sheet.root.unmount());
  });
  test('device_code flow renders select-all code, copy, polling, and 403 switch-to-API-key action', async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error('Permission denied')).mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const deviceFlow: SubscriptionAuthFlow = {
      phase: 'waiting',
      methodId: 'device',
      interaction: {
        kind: 'device_code',
        url: 'https://auth.openai.com/codex/device',
        code: 'ZDT6-0MOOX',
        prompt: 'Open the verification link and enter this one-time code.',
        expiresAt: 900_000,
      },
      message: null,
      startedAt: 1000,
      expiresAt: 901_000,
    };
    const codex = makeSubscription({
      id: 'codex',
      label: 'Codex',
      providerKey: 'codex',
      auth: { signedIn: false, account: null, signInCommand: 'codex login --device-auth', authMethods: [], secretHints: [], authFlow: deviceFlow },
    });
    const sheet = renderSheet(codex);
    const codeEl = dialog().querySelector('code.select-all');
    expect(codeEl?.textContent).toBe('ZDT6-0MOOX');
    expect(dialog().textContent).toContain('Waiting for approval in your browser…');
    // Rejected clipboard write does not reject unhandled or falsely flip to Copied
    await act(async () => buttonByText('Copy code').click());
    expect(dialog().textContent).not.toContain('Copied');
    await act(async () => buttonByText('Copy code').click());
    expect(writeText).toHaveBeenCalledWith('ZDT6-0MOOX');
    expect(dialog().textContent).toContain('Copied');
    if (deviceFlow.interaction?.kind !== 'device_code') throw new Error('Expected device code');
    const blocked = { ...deviceFlow, interaction: { ...deviceFlow.interaction, url: 'https://evil.example/device' } };
    sheet.render({ ...codex, auth: { ...codex.auth, authFlow: blocked } });
    expect(dialog().querySelector('[data-slot="owner-surface"]')?.textContent).toContain('Blocked verification link');
    expect(dialog().innerHTML).not.toContain('evil.example');
    // 403 device-code-disabled failure offers one-click switch to OpenAI API Key
    const failedFlow: SubscriptionAuthFlow = {
      ...deviceFlow,
      phase: 'failed',
      interaction: null,
      message: 'Device code login is disabled for this ChatGPT account (403). Enable it or use an OpenAI API Key.',
    };
    sheet.render({ ...codex, auth: { ...codex.auth, authFlow: failedFlow } });
    clickButton('Switch to OpenAI API Key');
    expect(dialog().textContent).toContain('OpenAI API Key (OPENAI_API_KEY)');
    act(() => sheet.root.unmount());
  });
  test('SecretBox tab lists masked hints, clears secrets, clears local input on submit, and validates custom ACP env keys', async () => {
    const claude = makeSubscription({
      auth: {
        signedIn: true,
        account: { label: null, email: 'owner@example.test', plan: 'Pro' },
        signInCommand: 'claude auth login',
        authMethods: [],
        secretHints: [{ envKey: 'CLAUDE_CODE_OAUTH_TOKEN', hint: '••••1234', updatedAt: Date.UTC(2026, 11, 1) }],
        authFlow: null,
      },
    });
    const sheet = renderSheet(claude, 'secret');
    expect(dialog().textContent).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(dialog().textContent).toContain('••••1234');
    // Clear existing secret
    const clearBtn = dialog().querySelector<HTMLButtonElement>('button[aria-label="Clear CLAUDE_CODE_OAUTH_TOKEN"]');
    expect(clearBtn).not.toBeNull();
    act(() => clearBtn!.click());
    expect(sheet.calls('global.subscriptions.signIn')).toEqual([{ op: 'clearSecret', id: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN' }]);
    await sheet.answer('global.subscriptions.signIn', { status: 'signed_in', flow: null, command: null, message: 'Cleared CLAUDE_CODE_OAUTH_TOKEN.' });
    // Rejected/unverified secret (status: 'failed', flow: null) renders error alert instead of "Credentials updated"
    fillInput('1-Year Setup Token', 'sk-ant-oat01-bad');
    clickButton('Save & verify');
    await sheet.answer('global.subscriptions.signIn', { status: 'failed', flow: null, command: null, message: 'Saved CLAUDE_CODE_OAUTH_TOKEN, but Claude Code is still not signed in.' });
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Sign-in failed');
    const refusal = 'Saved CLAUDE_CODE_OAUTH_TOKEN, but Claude Code is still not signed in.';
    expect(dialog().textContent).not.toContain(refusal);
    clickButton('Technical details');
    expect(dialog().querySelector('[data-slot="surface-details"] pre')?.textContent).toBe(refusal);
    expect(dialog().textContent).not.toContain('Credentials updated');
    // Submit new secret and verify local input is cleared immediately
    const secretInput = fillInput('1-Year Setup Token', 'sk-ant-oat01-supersecret');
    expect(secretInput.type).toBe('password');
    clickButton('Save & verify');
    expect(secretInput.value).toBe('');
    expect(sheet.calls('global.subscriptions.signIn').at(-1)).toEqual({ op: 'setSecret', id: 'claude', envKey: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'sk-ant-oat01-supersecret' });
    await sheet.answer('global.subscriptions.signIn', { status: 'signed_in', flow: null, command: null, message: 'Saved credential.' });
    expect(dialog().querySelector('[role="alert"]')).toBeNull();
    expect(dialog().textContent).toContain('Credentials updated');
    expect(dialog().textContent).toContain('Saved credential.');
    act(() => sheet.root.unmount());
    // Custom ACP tool with no interactive methods hides SegmentedControl, validates blocked env keys, and shows command fallback
    const customAcp = makeSubscription({
      id: 'opencode',
      label: 'OpenCode',
      providerKey: 'acp',
      auth: { signedIn: false, account: null, signInCommand: 'opencode auth login', authMethods: [], secretHints: [], authFlow: null },
    });
    const acpSheet = renderSheet(customAcp);
    expect(dialog().querySelector('[aria-label="Authentication mode"]')).toBeNull();
    expect(dialog().textContent).toContain('opencode auth login');
    fillInput('Environment variable', 'LD_PRELOAD');
    fillInput('Secret value', 'some-token');
    expect(dialog().textContent).toContain('may not be set');
    expect(buttonByText('Save & verify').disabled).toBe(true);
    act(() => acpSheet.root.unmount());
  });
});
