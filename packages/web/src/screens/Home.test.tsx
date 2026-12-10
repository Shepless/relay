// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, test } from 'vitest';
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
  expect(link('Server & Updates', shown('Host'))?.getAttribute('href')).toBe('#/settings/server');
});

test('with no projects it invites adding one, and Needs you stays out', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [] });
  expect(text()).toContain('No projects yet');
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
  expect([...new Set(wire.views())].sort()).toEqual(['projects', 'server']);
});

test('each project is a card with its monogram, folder, engine, what it needs and its work, opening its Lead chat', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('projects', { projects: [RELAY, ARGUS, LEDGER] });
  const cards = Array.from(document.querySelectorAll('ul[aria-label="Projects"] > li'));
  expect(cards.map((card) => text(card).replace(/\s+/g, ' '))).toEqual([
    expect.stringMatching(/^RRelay\/home\/me\/relayActiveNeeds you2 building5 queued$/),
    expect.stringMatching(/^AArgus\/home\/me\/argusStartingRelease ready0 building0 queued$/),
    expect.stringMatching(/^LLedger\/home\/me\/ledgerColdIdle0 building0 queued$/),
    'Add project',
  ]);
  expect(link('Relay', cards[0])?.getAttribute('href')).toBe('#/p/p1/lead');
  const tile = (card: Element | null | undefined) => card?.querySelector<HTMLElement>('[data-slot="project-monogram"]')?.style.backgroundColor;
  expect(tile(cards[0])).toMatch(/^var\(--monogram-[1-8]\)$/);
  await wire.show('projects', { projects: [{ ...RELAY, summary: summary({ title: 'Renamed' }) }] });
  expect(tile(document.querySelector('ul[aria-label="Projects"] > li'))).toBe(tile(cards[0]));
});

test('the host strip shows version, engines, CPU, disk and the way to Server settings, and the update only when one is waiting', async () => {
  const wire = renderOnWire(<Home />);
  await wire.show('server', HOST);
  const host = shown('Host');
  expect(text(host)).toContain('Relay v3.20.0');
  expect(text(host)).toContain('Engines 1/4 active');
  expect(text(host)).toContain('CPU 23%');
  expect(text(host)).toContain('Disk 184 GB free');
  expect(text(host)).not.toContain('Update to');
  expect(link('Server & Updates', host)?.getAttribute('href')).toBe('#/settings/server');
  await wire.show('server', { ...HOST, updateAvailable: '3.21.0' });
  expect(link('Update to v3.21.0', host)?.getAttribute('href')).toBe('#/settings/server');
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
