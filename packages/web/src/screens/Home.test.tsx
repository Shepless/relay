// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { HomeCommandBar } from '../components/home/HomeCommandBar';
import { parseHash } from '../layouts/nav';
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { Home } from './Home';

Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

const summary = (extra: object = {}) => ({ title: '', active: 0, queued: 0, releaseReady: 0, updatedAt: 1, ...extra });
const RELAY = { projectId: 'p1', path: '/home/me/relay', engine: 'active', summary: summary({ title: 'Relay', active: 2, queued: 5 }) };
const ATLAS = { projectId: 'p2', path: '/home/me/atlas', engine: 'active', summary: summary({ title: 'Atlas', releaseReady: 1 }) };
const LEDGER = { projectId: 'p3', path: '/home/me/ledger', engine: 'cold', summary: summary({ title: 'Ledger' }) };
const SERVER = {
  version: '3.70.0',
  uptimeMs: 60_000,
  updateAvailable: '3.71.0',
  diskFreeBytes: 84_000_000_000,
  engines: { active: 2, total: 5 },
  cpu: { percent: 14, load1m: 1, cores: 8 },
};

const subscription = (id: string, label: string, providerKey: string, extra: object = {}) => ({
  id,
  label,
  providerKey,
  launch: { command: 'npx', args: ['-y', `${id}-acp`], env: {} },
  status: 'ready',
  lastError: null,
  lastProbedAt: null,
  auth: { signedIn: true, account: { label: 'Personal', email: 'owner@example.test', plan: 'Max' }, signInCommand: null, authMethods: [] },
  capabilities: EMPTY_CAPABILITIES,
  options: [],
  models: [],
  version: DEFAULT_VERSION,
  quotaWindows: [],
  ...extra,
});

const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
    (each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label,
  );
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
/** Radix opens a menu on pointer down or Enter, never on a bare click. */
const openMenu = (label: string) => act(() => void button(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));

const mockPhone = (phone: boolean) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    // A phone-shell width between `md` and desktop, where only the shell's own breakpoint matches.
    matches: phone && query === '(max-width: 999px)',
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
};

afterEach(() => {
  vi.unstubAllGlobals();
  unmountPages();
  window.location.hash = '';
});

test('Home shows project rows, quick links and thresholded subscription meters from host views only', async () => {
  const future = Date.now() + 7_200_000;
  const wire = renderOnWire(<Home />);
  expect(document.querySelector('[role="status"][aria-label="Loading projects"]')).not.toBeNull();
  expect(document.querySelector('[role="status"][aria-label="Loading subscription usage"]')).not.toBeNull();

  const architect = { ...RELAY, iconUrl: '/api/projects/p1/icon?v=a', summary: { ...RELAY.summary, architectureEnabled: true } };
  await wire.show('projects', { projects: [architect, ATLAS, LEDGER] });
  await wire.show('subscriptions', {
    subscriptions: [
      subscription('claude', 'Claude Max', 'claude', {
        quotaWindows: [
          { id: '5h', label: '5-hour session', scope: null, usedPercent: 46, resetsAt: future, status: null, polledAt: 0 },
          { id: 'wk', label: 'Weekly', scope: 'all models', usedPercent: 82, resetsAt: future, status: null, polledAt: 0 },
        ],
      }),
      subscription('codex', 'ChatGPT Pro', 'codex', {
        quotaWindows: [{ id: 'wk', label: 'Weekly', scope: null, usedPercent: 97, resetsAt: future, status: null, polledAt: 0 }],
      }),
      subscription('agy', 'Gemini', 'agy', {
        auth: { signedIn: false, account: { label: 'Personal', email: null, plan: null }, signInCommand: null, authMethods: [] },
      }),
      subscription('other', 'Unreadable', 'claude', { status: 'error', lastError: null }),
    ],
  });

  const projects = Array.from(document.querySelectorAll('ul[aria-label="Projects"] > li'));
  expect(projects.map((row) => Array.from(row.querySelectorAll('nav a')).map((link) => link.textContent))).toEqual([
    ['Lead', 'Work', 'Settings', 'Architecture'],
    ['Lead', 'Work', 'Settings'],
    ['Lead', 'Work', 'Settings'],
  ]);
  expect(projects[0]!.querySelector('nav a:last-child')?.getAttribute('href')).toBe('#/p/p1/architecture?mode=architecture');
  expect(projects[0]!.textContent).toContain('2 building, 5 queued');
  expect(projects[0]!.querySelector('img')?.getAttribute('src')).toBe('/api/projects/p1/icon?v=a');
  expect(projects[1]!.querySelector('img')).toBeNull();
  expect(projects[1]!.textContent).toContain('Release ready');
  expect(projects[2]!.textContent).toContain('Idle');

  const meters = Array.from(document.querySelectorAll('[aria-label="Subscriptions"] [role="meter"]')).map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('aria-valuenow'), meter.getAttribute('data-tone')]);
  expect(meters).toEqual([
    ['Claude Max · 5-hour session', '46', 'primary'],
    ['Claude Max · Weekly · all models', '82', 'warning'],
    ['ChatGPT Pro · Weekly', '97', 'destructive'],
  ]);
  const subRows = Array.from(document.querySelectorAll('ul[aria-label="Subscriptions"] li'));
  expect(subRows.map((row) => row.querySelector('[data-plan-badge]')?.textContent ?? null)).toEqual(['Max', 'Max', null, 'Max']);
  expect(subRows[2]?.textContent).toContain('Signed out.');
  expect(subRows[3]?.textContent).toContain('Couldn’t read usage');
  expect(document.querySelector('[aria-label="Host shortcuts"]')).toBeNull();
  // the Inbox has a column to itself; the status tiles stack in the other
  const column = (name: string) => Array.from(document.querySelectorAll(`[data-column="${name}"] > section`), (each) => each.getAttribute('aria-label'));
  expect(column('inbox')).toEqual(['Inbox']);
  expect(column('status')).toEqual(['Projects', 'Subscriptions', 'Host']);
});

const inboxRow = (entityId: string, extra: object = {}) => ({
  kind: 'completion', entityId, occurrence: '1', title: entityId, subtitle: 'Quick task', occurredAt: Date.now(), readAt: null,
  priority: 'low', badge: 'Quick task', canDismiss: true, canSnooze: true, alertKey: 'highFailedRun', actions: [{ verb: 'open', label: 'Open work' }], ...extra,
});
/** A card that may not be put away unless `extra` says so. */
const card = (entityId: string, priority: 'high' | 'low', extra: object = {}) => inboxRow(entityId, {
  priority, badge: 'Alert', canDismiss: false, canSnooze: true, alertKey: 'highFailedRun', actions: [{ verb: 'open', label: 'Open' }], ...extra,
});

test('the Inbox filters by project or Host and by type, and triages each item where it lives', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, ATLAS] });
  await wire.show('globalInbox', {
    host: { items: [{ item: card('Sign in again', 'high', { kind: 'sign_in', alertKey: 'highSignIn' }) }], snoozed: [] },
    projects: [
      { projectId: 'p1', syncedAt: 1, stale: false, counts: { high: 3 }, items: [card('Pick a day', 'high', { kind: 'slice', alertKey: 'highHeldBuild' }), card('Quiet one', 'low', { kind: 'sign_in', readAt: 1, alertKey: 'highSignIn' })] },
      { projectId: 'p2', syncedAt: 1, stale: true, counts: { high: 1 }, items: [card('Ship it', 'high', { kind: 'release', alertKey: 'highRelease' })] },
    ],
  });
  const inbox = () => document.querySelector<HTMLElement>('section[aria-label="Inbox"]')!;
  const titles = () => Array.from(inbox().querySelectorAll('h4'), (heading) => heading.textContent).sort();
  const type = (label: string) => act(() => Array.from(inbox().querySelectorAll<HTMLButtonElement>('[aria-label="Inbox type"] button')).find((each) => each.textContent === label)!.click());
  const snoozeIn = (id: string) => act(() => inbox().querySelector<HTMLButtonElement>(`[data-item="${id}"] [aria-label="Snooze until tomorrow 9:00 AM"]`)!.click());
  const badges = () => Array.from(document.querySelectorAll('ul[aria-label="Projects"] > li'), (row) => row.querySelector('[data-high]')?.firstChild?.textContent);
  const pill = (label: string) => act(() => Array.from(inbox().querySelectorAll<HTMLButtonElement>('[aria-label="Project"] button')).find((each) => each.textContent === label)!.click());
  const tabs = () => Array.from(inbox().querySelectorAll('[aria-label="Show"] button'), (each) => each.textContent);
  expect([tabs(), titles()]).toEqual([['Needs you6', 'Snoozed'], ['Pick a day', 'Quiet one', 'Ship it', 'Sign in again']]);
  type('System');
  expect(titles()).toEqual(['Quiet one', 'Sign in again']);
  type('All');
  expect(badges()).toEqual(['3', '1']);
  expect(Array.from(inbox().querySelectorAll('[data-project]'), (each) => each.textContent).sort()).toEqual(['AAtlas', 'Host', 'RRelay', 'RRelay']);
  expect(inbox().querySelectorAll('[aria-label="Unread"]')).toHaveLength(3);
  expect(inbox().textContent).toContain('May be out of date: Atlas.');
  expect(button('2 more in Relay')).toBeDefined();

  pill('Relay');
  expect([tabs(), titles()]).toEqual([['Needs you5', 'Snoozed'], ['Pick a day', 'Quiet one', 'Sign in again']]);
  snoozeIn('p1/slice:Pick a day');
  expect([tabs(), titles()]).toEqual([['Needs you4', 'Snoozed1'], ['Quiet one', 'Sign in again']]);
  const [snooze] = wire.calls('chat.inbox') as { op: string; until: number }[];
  expect(snooze).toMatchObject({ op: 'snooze', kind: 'slice', entityId: 'Pick a day', occurrence: '1' });
  expect(new Date(snooze!.until).getHours()).toBe(9);
  await wire.answer('chat.inbox', {});
  act(() => wire.socket.toasts.get().at(-1)!.action!.run());
  expect(wire.calls('chat.inbox').at(-1)).toMatchObject({ op: 'unsnooze', entityId: 'Pick a day' });

  pill('Host');
  expect(titles()).toEqual(['Sign in again']);
  snoozeIn('sign_in:Sign in again');
  expect(wire.calls('global.inbox.triage')).toMatchObject([{ op: 'snooze', kind: 'sign_in', entityId: 'Sign in again', occurrence: '1' }]);
  expect(tabs()).toEqual(['Needs you', 'Snoozed1']);
  expect(wire.views()).not.toContain('inbox');
});

/** Home under its desktop command bar, with the Quick task launcher opened by `opener` and `words` typed. */
async function launcher(opener: string, words: string) {
  const wire = renderOnWire(<><HomeCommandBar location={parseHash('#/home')} version="3.70.0" updateTo={null} offline={false} onReload={null} /><Home /></>);
  await wire.show('projects', { projects: [RELAY, ATLAS, LEDGER] });
  await act(async () => click(opener));
  await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')));
  const line = document.querySelector<HTMLInputElement>('input[aria-label="What should change?"]')!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(line, value);
    line.dispatchEvent(new Event('input', { bubbles: true }));
  });
  type(words);
  const picker = () => document.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Project"]')!;
  const pick = async (title: string) => {
    await act(async () => void picker().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await act(async () => Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === title)!.click());
  };
  const enter = () => act(() => void line.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  return { wire, line, type, picker, pick, enter, dialog: () => document.querySelector<HTMLElement>('[role="dialog"]')! };
}

test('the primary Quick task builds in the project picked, which holds still until a late refusal or success is in', async () => {
  const { wire, line, type, picker, pick } = await launcher('Quick task', 'Fix the date');
  await pick('Atlas');
  click('Build');
  expect(wire.calls('pipeline.build')).toMatchObject([{ target: 'quick', intent: 'Fix the date' }]);
  expect(wire.calledIn('pipeline.build')).toEqual(['p2']);
  expect(picker().disabled).toBe(true);
  await wire.fail('pipeline.build', 'Disk full');
  expect(document.body.textContent).toContain('Something went wrong on Relay’s side.');
  expect(line.value).toBe('Fix the date');

  await pick('Ledger');
  expect(document.body.textContent).not.toContain('Disk full');
  type('Fix the time');
  click('Build');
  expect(wire.calledIn('pipeline.build')).toEqual(['p2', 'p3']);
  expect(picker().disabled).toBe(true);
  await wire.answer('pipeline.build', { queued: [] });
  expect(line.value).toBe('');
  expect(picker().disabled).toBe(false);
  expect(document.body.textContent).toContain('Building now.');
});

test('a project removed while its quick task is typed is never swapped for another: nothing is sent until the owner picks', async () => {
  const { wire, line, pick, enter, dialog } = await launcher('New quick task in Ledger', 'Fix the date');
  await wire.show('projects', { projects: [RELAY, ATLAS] });
  expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('no longer in Relay');
  expect(button('Build').disabled).toBe(true);
  enter();
  expect(wire.calls('pipeline.build')).toEqual([]);
  await pick('Atlas');
  expect(line.value).toBe('Fix the date');
  enter();
  expect(wire.calledIn('pipeline.build')).toEqual(['p2']);
});

test('below the desktop shell, tablets included, Home adds the five host shortcuts with connection status beneath Projects', async () => {
  mockPhone(true);
  const wire = renderOnWire(<Home />);
  await wire.show('host', { version: '3.70.0', updateAvailable: null });
  await wire.show('projects', { projects: [RELAY] });

  const shortcuts = document.querySelector<HTMLElement>('[aria-label="Host shortcuts"]')!;
  expect(shortcuts.querySelectorAll('button[data-settings-section]')).toHaveLength(5);
  expect(shortcuts.textContent).toContain('v3.70.0');
  click('Server & Updates');
  expect(window.location.hash).toContain('settings=server');
});

test('first run shows one empty Projects tile and a line of what is already set up', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [] });
  await wire.show('subscriptions', { subscriptions: [subscription('claude', 'Claude', 'claude')] });
  await wire.show('server', SERVER);

  expect(document.body.textContent).toContain('No projects yet');
  expect(document.body.textContent).toContain('1 subscription signed in');
  expect(document.body.textContent).toContain('84 GB free');
  expect(document.querySelector('[aria-label="Subscriptions"]')).toBeNull();
  for (const title of ['Usage', 'Host', 'Global setup']) expect(document.querySelector(`[aria-label="${title}"]`)).toBeNull();
  click('Add project');
  expect(window.location.hash).toBe('#/home?add=1');
});

test('projects view error shows EmptyState alert and Try again resubscribes even when shared', async () => {
  type Sent = { readonly type: string; readonly subId?: string; readonly view?: { readonly name: string } };
  const { sent, events, socket } = openWire<Sent>();
  // Hold a second reader as AppShell does so Try again must retry through the socket rather than relying on unmount.
  const otherSub = socket.subscribeView({ name: 'projects' });
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider><Home /></TooltipProvider></TransportProvider>));
  const subId = sent.findLast((message) => message.view?.name === 'projects')?.subId;

  await act(async () => events?.message(JSON.stringify({ type: 'sub.error', subId, error: { code: 'failed', message: 'Timed out' } })));
  const alert = document.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('Couldn’t load projects');
  expect(alert?.textContent).toContain('Something went wrong on Relay’s side.');

  const before = sent.filter((message) => message.view?.name === 'projects').length;
  click('Try again');
  expect(sent.filter((message) => message.view?.name === 'projects').length).toBe(before + 1);

  await act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId, rev: 1, view: { name: 'projects', value: { projects: [LEDGER] } } })));
  expect(document.querySelector('[aria-label="Projects"]')?.textContent).toContain('Ledger');
  socket.unsubscribeView(otherSub);
});

test('the row menu restarts the engine; Remove project… asks first, keeps files unless ticked, and says a failure inside the dialog', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, LEDGER] });
  openMenu('More actions for Ledger');
  act(() => void Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === 'Restart engine')?.click());
  expect(wire.calls('global.projects.restartEngine')).toEqual([{ projectId: 'p3' }]);
  openMenu('More actions for Ledger');
  act(() => void Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === 'Remove project…')?.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
  expect(dialog.querySelector('h2')?.textContent).toBe('Remove Ledger?');
  click('Remove');
  expect(wire.calls('global.projects.remove')).toEqual([{ projectId: 'p3', deleteFiles: false }]);
  await wire.fail('global.projects.remove', 'Folder is busy');
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  act(() => (dialog.querySelector('[role="checkbox"]') as HTMLElement).click());
  click('Remove and delete files');
  expect(wire.calls('global.projects.remove').at(-1)).toEqual({ projectId: 'p3', deleteFiles: true });
  await wire.answer('global.projects.remove', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});

const counters = (turns: number, costUsd: number) => ({ turns, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, costUsd, partialTurns: 0, cacheHitRate: turns === 0 ? null : 0.94 });
const usage = (days: 7 | 30 | 90, turns: number) => ({
  days,
  sinceDayUtc: '2026-12-16',
  untilDayUtc: '2026-12-22',
  totals: counters(turns, turns === 0 ? 0 : 184.2),
  bySubscription: turns === 0 ? [] : [{ subscriptionId: 'claude', label: 'Claude', providerKey: 'claude', byModel: [], ...counters(turns, 184.2) }],
  byProject: turns === 0 ? [] : [
    ['p1', 'relay', 100], ['p2', 'tiktok', 50], ['p3', 'iptv', 24.2], ['p4', 'ledger', 10],
  ].map(([projectId, projectName, cost]) => ({ projectId, projectName, ...counters(1, cost as number) })),
  byRole: [],
  daily: [],
});

const tile = (title: string) => document.querySelector<HTMLElement>(`section[aria-label="${title}"]`)!;

test('Usage switches range, offers 30 days when 7 are empty, splits cost by project and subscription, and retries a failure', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY] });
  expect(tile('Usage').querySelector('[aria-label="Loading usage"]')).not.toBeNull();
  await wire.answer('global.usage.summary', usage(7, 0));
  expect(tile('Usage').textContent).toContain('No usage in the last 7 days');
  click('Show 30 days');
  await wire.answer('global.usage.summary', usage(30, 1284));
  expect(tile('Usage').textContent).toContain('$184.20');
  expect(tile('Usage').textContent).toContain('1,284');
  expect(tile('Usage').textContent).toContain('94%');
  expect(Array.from(tile('Usage').querySelectorAll('ul[aria-label="By project"] li')).map((li) => li.textContent)).toEqual(['relay$100.00', 'tiktok$50.00', 'Other$34.20']);
  expect(tile('Usage').querySelector('[role="img"]:last-of-type')).not.toBeNull();
  expect(tile('Usage').querySelector('ul[aria-label="By subscription"]')?.textContent).toBe('Claude$184.20');
  click('90d');
  await wire.fail('global.usage.summary', 'Ledger busy');
  expect(wire.calls('global.usage.summary')).toEqual([{ days: 7 }, { days: 30 }, { days: 90 }]);
  expect(tile('Usage').querySelector('[role="alert"]')?.textContent).toContain('Something went wrong on Relay’s side.');
  click('Try again');
  expect(wire.calls('global.usage.summary')).toHaveLength(4);
  click('Usage');
  expect(window.location.hash).toContain('settings=subscriptions.usage');
});

const governor = (pressure: string, active: number, waiting: number) => ({
  pressure,
  usableCores: 8,
  reservedCores: 1,
  testSlots: 2,
  leases: [{ kind: 'agent', active, waiting, cap: 6 }, { kind: 'chat', active: 0, waiting: 0, cap: 4 }, { kind: 'test', active: 0, waiting: 0, cap: 2 }],
  projects: [],
});

test('Host shows normal load, then saturated meters with the update bar', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY] });
  const meters = () => Array.from(tile('Host').querySelectorAll('[role="meter"]')).map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('data-tone')]);
  const reading = { ...SERVER, updateAvailable: null, memory: { usedBytes: 21e9, totalBytes: 64e9, rssBytes: 1 }, governor: governor('normal', 1, 0) };
  await wire.show('server', reading);
  expect(tile('Host').textContent).toContain('Normal load');
  expect(tile('Host').textContent).toContain('21 of 64 GB');
  expect(tile('Host').textContent).toContain('2/5 awake');
  expect(tile('Host').textContent).toContain('1/6 agent · 0/4 chat · 0/2 test');
  expect(tile('Host').textContent).not.toContain('waiting');
  expect(tile('Host').textContent).not.toContain('is available');
  expect(meters()).toEqual([['CPU', 'neutral'], ['Memory', 'neutral']]);

  await wire.show('server', { ...reading, updateAvailable: '3.71.0', cpu: { percent: 96, load1m: 8, cores: 8 }, memory: { ...reading.memory, usedBytes: 56e9 }, governor: governor('saturated', 6, 2) });
  expect(tile('Host').textContent).toContain('Saturated');
  expect(tile('Host').textContent).toContain('6/6 agent · 0/4 chat · 0/2 test · 2 waiting');
  expect(meters()).toEqual([['CPU', 'destructive'], ['Memory', 'warning']]);
  expect(tile('Host').textContent).toContain('v3.71.0 is available');
  click('Update');
  expect(window.location.hash).toContain('settings=server.updates');
});

test('Global setup names the delivery route and connections, and each row opens its settings', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY] });
  const step = (step_name: string, step_type: string, model: string) => ({ step_name, step_type, adapter: null, enabled: true, models: [{ runner: 'claude', model, effort: 'medium' }], max_retries: 1, timeout_ms: 1, idle_timeout_ms: null });
  const feature = { id: 'w', slug: 'feature', title: 'Feature', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only', builtIn: true, steps: [step('build', 'agent', 'claude-sonnet-5-6'), step('review', 'review', 'claude-opus-5-6')] };
  await wire.show('workflows', { workflows: [{ workflow: feature, scope: 'global', overridden: false }] });
  await wire.show('integrations', { catalog: [], connections: [{ id: 'r1', integrationKey: 'docker-registry', label: 'Hub', status: 'untested', config: { registry: 'docker.io' }, hasSecret: false, secretHint: '', lastTestedAt: 0, lastError: '', createdAt: 0, updatedAt: 0 }], mcpServers: [] });
  expect(tile('Global setup').textContent).toContain('Claude Sonnet 5.6 · Med → Claude Opus 5.6 · Med');
  expect(tile('Global setup').textContent).toContain('1 registry · 0 agent tools');
  const rows = Array.from(tile('Global setup').querySelectorAll('button'));
  expect(rows).toHaveLength(3);
  const open = (title: string) => {
    act(() => rows.find((each) => each.textContent?.startsWith(title))?.click());
    return window.location.hash;
  };
  expect(open('Default delivery')).toContain('settings=workflows');
  expect(open('Engineering standards')).toBe('#/home?settings=general.rules');
  expect(open('Connections')).toContain('settings=subscriptions.registries');
});
