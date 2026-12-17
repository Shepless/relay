// @vitest-environment jsdom
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { renderOnWire, unmountPages } from '../transport/fake-wire';
import { Home } from './Home';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const summary = (extra: object = {}) => ({ title: '', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1, ...extra });
const RELAY = { projectId: 'p1', path: '/home/me/relay', engine: 'active', summary: summary({ title: 'Relay', active: 2, queued: 5, needs: 2 }) };
const ARGUS = { projectId: 'p2', path: '/home/me/argus', engine: 'starting', summary: summary({ title: 'Argus', releaseReady: 1 }) };
const LEDGER = { projectId: 'p3', path: '/home/me/ledger', engine: 'cold', summary: summary({ title: 'Ledger' }) };
const HOST = { version: '3.20.0', uptimeMs: 1, updateAvailable: null, diskFreeBytes: 184e9, cpu: { percent: 23.4, load1m: 0.5, cores: 4 }, engines: { active: 1, total: 4 } };

const text = (element: ParentNode = document.body) => element.textContent ?? '';
const region = (label: string) => document.querySelector<HTMLElement>(`[role="region"][aria-label="${label}"]`);
const shown = (label: string): HTMLElement => {
  const found = region(label);
  if (found === null) throw new Error(`no region ${label}`);
  return found;
};
/** A phone: every media query matches, so `md` and up do not. */
const stubPhone = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined }));
const link = (label: string, within: ParentNode = document.body) => Array.from(within.querySelectorAll('a')).find((each) => each.textContent?.includes(label));
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === label || each.getAttribute('aria-label') === label);
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());
/** Radix opens a menu on pointer down or Enter, never on a bare click. */
const openMenu = (label: string) => act(() => void button(label).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));

afterEach(() => {
  vi.unstubAllGlobals();
  unmountPages();
  window.location.hash = '';
});

test('loading shows placeholders and a failed read says why, without hiding the way to Server settings', async () => {
  const wire = renderOnWire(<Home />);
  expect(document.querySelector('[aria-busy="true"][aria-label="Loading projects"]')).not.toBeNull();
  expect(region('Host')?.querySelector('[aria-label="Loading host status"]')).not.toBeNull();
  await wire.failView('projects', 'The connection dropped');
  await wire.failView('server', 'The connection dropped');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('The connection dropped');
  expect(text(shown('Host'))).toContain('Host status unavailable');
  click('Server & Updates');
  expect(window.location.hash).toBe('#/home?settings=server');
});

test('with no projects it invites adding one, and Needs you stays out', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [] });
  expect(text()).toContain('No projects yet');
  // A direct child of Page's column, so Page's :has(> [data-empty-state=page]) rules fill and centre it.
  expect(document.querySelector('[data-empty-state="page"]')?.parentElement?.className).toContain('min-h-full');
  expect(Array.from(document.querySelectorAll('h2')).map((heading) => heading.textContent)).not.toContain('Projects');
  expect(region('Needs you')).toBeNull();
  click('Add project');
  expect(window.location.hash).toBe('#/home?add=1');
});

test('Needs you stays out while nothing waits, then jumps to Lead and Releases by count; only the host-wide views are read', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [LEDGER] });
  expect(region('Needs you')).toBeNull();
  await wire.show('projects', { projects: [RELAY, ARGUS, LEDGER] });
  const needs = shown('Needs you');
  expect(text(needs)).toContain('Relay · Lead is waiting on 2 decisions');
  expect(text(needs)).toContain('Argus · 1 release is ready');
  expect(link('Open Lead', needs)?.getAttribute('href')).toBe('#/p/p1/lead');
  expect(link('Releases', needs)?.getAttribute('href')).toBe('#/p/p2/releases');
  expect(needs.querySelector('section')?.className).toContain('border-warning');
  expect([...new Set(wire.views())].sort()).toEqual(['projects', 'server', 'subscriptions']);
});

test('subscription bars follow the live host view and clear on sign-out', async () => {
  stubPhone();
  const wire = renderOnWire(<Home />);
  const subscription = {
    id: 'claude', label: 'Claude Max', providerKey: 'claude', status: 'ready', lastError: null, lastProbedAt: null,
    launch: { command: 'claude', args: [], env: {} }, capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION,
    auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] },
    quotaWindows: [{ id: 'w', label: '5-hour', scope: null, usedPercent: 42.4, resetsAt: null, status: null, polledAt: 0 }],
  };
  await wire.show('subscriptions', { subscriptions: [subscription] });
  expect(document.querySelector('[role="progressbar"][aria-label="Claude Max · 5-hour"]')?.getAttribute('aria-valuenow')).toBe('42');
  await wire.show('subscriptions', { subscriptions: [{ ...subscription, auth: { ...subscription.auth, signedIn: false } }] });
  expect(document.querySelector('[role="progressbar"]')).toBeNull();
  expect(text()).toContain('Signed out');
  expect(button('Manage subscriptions').classList.contains('h-11')).toBe(true);
  click('Manage subscriptions');
  expect(window.location.hash).toContain('settings=subscriptions');
});

test('each project is a card with a neutral monogram, folder, engine dot, what it needs and its work, opening its Lead chat', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, ARGUS, LEDGER] });
  const cards = Array.from(document.querySelectorAll('article'));
  expect(cards.map((card) => text(card).replace(/\s+/g, ' '))).toEqual([
    expect.stringMatching(/^RRelay\/home\/me\/relayActiveNeeds you2 building5 queued$/),
    expect.stringMatching(/^AArgus\/home\/me\/argusStartingRelease ready0 building0 queued$/),
    expect.stringMatching(/^LLedger\/home\/me\/ledgerColdIdle0 building0 queued$/),
    'Add project',
  ]);
  expect(link('Relay', cards[0] as Element)?.getAttribute('href')).toBe('#/p/p1/lead');
  const tile = cards[0]?.querySelector<HTMLElement>('[aria-hidden="true"]');
  expect(tile?.textContent).toBe('R');
  expect(tile?.className).toContain('bg-secondary');
  expect(tile?.className).not.toMatch(/#|hsl|oklch/);
  // engine Active/Starting/Cold map to completed/building/planned; the dashed add card shares the cards' grid
  expect(cards.slice(0, 3).map((card) => card.querySelector('span[data-tone][aria-hidden]')?.getAttribute('data-tone'))).toEqual(['completed', 'building', 'planned']);
  expect(new Set(cards.map((card) => card.parentElement)).size).toBe(1);
  expect(cards[3]?.className).toContain('border-dashed');
});

test('Release ready stands alone when only a release waits and is told apart from Needs you by its missing glyph', async () => {
  const wire = renderOnWire(<Home />);
  const both = { projectId: 'p4', path: '/home/me/both', engine: 'draining', summary: summary({ title: 'Both', needs: 1, releaseReady: 1 }) };
  await wire.show('projects', { projects: [ARGUS, both] });
  const [argus, other] = Array.from(document.querySelectorAll('article'));
  const badges = (card: Element | undefined) => Array.from(card?.querySelectorAll('[data-tone="needs_user"]') ?? [], (each) => `${each.textContent}${each.querySelector('svg') === null ? '' : ' +glyph'}`);
  expect(badges(argus)).toEqual(['Release ready']);
  expect(badges(other)).toEqual(['Needs you +glyph', 'Release ready']);
  expect(other?.querySelector('span[data-tone][aria-hidden]')?.getAttribute('data-tone')).toBe('held');
  expect(text(other)).toContain('Stopping');
});

test('on a desktop the host strip is the page header\'s meta: version, engines, CPU, disk and the way to Server settings, with an update only when one is waiting', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('server', HOST);
  const host = shown('Host');
  expect(document.querySelector('[data-slot="page-header"] h1')?.textContent).toBe('Home');
  expect(document.querySelector('[data-slot="page-header"]')?.contains(host)).toBe(true);
  expect(text(host)).toContain('Relay v3.20.0');
  expect(text(host)).toContain('Engines 1/4 active');
  expect(text(host)).toContain('CPU 23%');
  expect(text(host)).toContain('Disk 184 GB free');
  expect(text(host)).not.toContain('Update to');
  await wire.show('server', { ...HOST, updateAvailable: '3.21.0' });
  click('Update to v3.21.0');
  expect(window.location.hash).toBe('#/home?settings=server');
});

test('on a phone the page header is just the Home title: Needs you rows are two lines with a chevron and the host strip is the last panel', async () => {
  stubPhone();
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, ARGUS, LEDGER] });
  await wire.show('server', HOST);
  const header = document.querySelector('[data-slot="page-header"]');
  expect(header?.textContent).toBe('Home');
  const needs = shown('Needs you');
  expect(Array.from(needs.querySelectorAll('a'), (row) => text(row))).toEqual(['RRelayLead is waiting on 2 decisionsOpen Lead', 'AArgus1 release is readyReleases']);
  expect(link('Relay', needs)?.getAttribute('href')).toBe('#/p/p1/lead');
  const cards = Array.from(document.querySelectorAll('article')).map((card) => text(card).replace(/\s+/g, ' '));
  expect(cards).toEqual(['RRelayActive·2 building5 queuedNeeds you', 'AArgusStarting·0 building0 queuedRelease ready', 'LLedgerCold·0 building0 queued', 'Add project']);
  const host = shown('Host');
  expect(host.parentElement?.lastElementChild).toBe(host);
  expect(text(host)).toContain('Relay v3.20.0');
  expect(text(host)).toContain('Engines 1/4 active · CPU 23% · Disk 184 GB free');
  click('Server');
  expect(window.location.hash).toBe('#/home?settings=server');
});

test('Remove project… asks first, keeps files unless ticked, and says a failure inside the dialog', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, LEDGER] });
  openMenu('More actions for Ledger');
  act(() => void Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.textContent === 'Remove project…')?.click());
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
  expect(text(dialog)).toContain('Relay stops tracking this project and drops its records.');
  expect(text(dialog)).toContain('/home/me/ledger');
  expect(text(dialog)).not.toContain('Every file in this folder is deleted for good.');
  click('Remove');
  expect(wire.calls('global.projects.remove')).toEqual([{ projectId: 'p3', deleteFiles: false }]);
  await wire.fail('global.projects.remove', 'Folder is busy');
  expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Folder is busy');
  act(() => (dialog.querySelector('[role="checkbox"]') as HTMLElement).click());
  expect(text(dialog)).toContain('Every file in this folder is deleted for good.');
  click('Remove and delete files');
  expect(wire.calls('global.projects.remove').at(-1)).toEqual({ projectId: 'p3', deleteFiles: true });
  await wire.answer('global.projects.remove', { ok: true });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
