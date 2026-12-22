// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { TransportProvider } from '../transport/react';
import { TooltipProvider } from '../ui/tooltip';
import { Home } from './Home';

const summary = (extra: object = {}) => ({ title: '', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1, ...extra });
const RELAY = { projectId: 'p1', path: '/home/me/relay', engine: 'active', summary: summary({ title: 'Relay', active: 2, queued: 5, needs: 2 }) };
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
    matches: phone && query.includes('max-width'),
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

test('the Bento shows Needs you, project quick links and thresholded subscription meters from host views only', async () => {
  const future = Date.now() + 7_200_000;
  const wire = renderOnWire(<Home />);
  expect(document.querySelector('[role="status"][aria-label="Loading projects"]')).not.toBeNull();
  expect(document.querySelector('[role="status"][aria-label="Loading subscription usage"]')).not.toBeNull();

  const architect = { ...RELAY, summary: { ...RELAY.summary, architectureEnabled: true } };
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

  const needs = Array.from(document.querySelectorAll('ul[aria-label="Needs you"] li')).map((row) => row.textContent ?? '');
  expect(needs).toHaveLength(2);
  expect(needs[0]).toContain('Lead is waiting on 2 decisions');
  expect(needs[1]).toContain('1 release is ready');

  const projects = Array.from(document.querySelectorAll('ul[aria-label="Projects"] > li'));
  expect(projects.map((row) => Array.from(row.querySelectorAll('nav a')).map((link) => link.textContent))).toEqual([
    ['Lead', 'Work', 'Settings', 'Architecture'],
    ['Lead', 'Work', 'Settings'],
    ['Lead', 'Work', 'Settings'],
  ]);
  expect(projects[0]?.querySelector('nav a:last-child')?.getAttribute('href')).toBe('#/p/p1/architecture');
  expect(projects[0]?.textContent).toContain('Waiting on you');
  expect(projects[1]?.textContent).toContain('Release ready');
  expect(projects[2]?.textContent).toContain('Idle');

  const meters = Array.from(document.querySelectorAll('[role="meter"]')).map((meter) => [meter.getAttribute('aria-label'), meter.getAttribute('aria-valuenow'), meter.getAttribute('data-tone')]);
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
});

test('phone adds the five host shortcuts with connection status beneath Projects', async () => {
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
  expect(alert?.textContent).toContain('Timed out');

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
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Folder is busy');
  act(() => (dialog.querySelector('[role="checkbox"]') as HTMLElement).click());
  click('Remove and delete files');
  expect(wire.calls('global.projects.remove').at(-1)).toEqual({ projectId: 'p3', deleteFiles: true });
  await wire.answer('global.projects.remove', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
