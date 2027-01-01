// @vitest-environment jsdom
import { openWire } from '../transport/fake-wire';
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { SettingsModal } from '../layouts/SettingsModal';
import { useLocation } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import { Subscriptions } from './Subscriptions';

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
