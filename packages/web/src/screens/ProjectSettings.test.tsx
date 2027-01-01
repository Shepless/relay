// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES, RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
import { openWire, pageRoot, renderOnWire, unmountPages } from '../transport/fake-wire';
import { act, type ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { navigate } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ProjectSettings } from './ProjectSettings';
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view
type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string } };

/**
 * `page` (given the socket) on a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle its latest call,
 * `show` pushes a view, `projects` says which project each call was sent for.
 */
function render(page: (socket: RelaySocket) => ReactNode) {
  const { sent, events, socket } = openWire<Sent>();
  const root = pageRoot();
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page(socket)}</TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    views: () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view])),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    projects: () => new Set(sent.filter((message) => message.call !== undefined).map((message) => message.projectId ?? (message.call?.input as { projectId?: string }).projectId)),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string, problem: object = {}) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message, ...problem } }),
    show: (name: string, value: object, rev = 1) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev, view: { name, value } }),
  };
}
const SETTINGS = '#/p/p1/settings';
const renderSettings = (hash = SETTINGS) => {
  window.location.hash = hash;
  return render(() => <ProjectSettings projectId="p1" />);
};
const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
const tabs = () => Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => `${tab.textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`);
// Radix tabs activate on mousedown, not click
const openTab = (label: string) => act(() => void Array.from(document.querySelectorAll('[role="tab"]')).find((tab) => tab.textContent === label)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
/** The FlatGroup whose `aria-label` matches `title`. */
const region = (title: string) => Array.from(document.querySelectorAll<HTMLElement>('section')).find((each) => each.getAttribute('aria-label') === title) ?? null;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
const type = (label: string, text: string, at = 0) =>
  act(() => {
    const input = document.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)[at] as HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
afterEach(() => { unmountPages(); vi.unstubAllGlobals(); window.location.hash = ''; });
test('switching tabs updates the panel and URL, and General has no Edit in Documents link', () => {
  const screen = renderSettings();
  expect(tabs()).toEqual(['General*', 'Setup', 'Delivery', 'Standards & modules', 'Agent tools', 'Advanced']);
  expect(() => button('Edit in Documents', region('Work')!)).toThrow();
  openTab('Setup');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=setup`);
  expect(region('Project')).toBeNull();
  expect([screen.calls('project.setup').length, screen.calls('pipeline.tests').length].map(Boolean)).toEqual([true, true]);
  openTab('Standards & modules');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=standards`);
  expect(screen.calls('global.rules').length).toBeGreaterThan(0);
  expect(screen.calls('roadmap.rules').length).toBeGreaterThan(0);
  openTab('Agent tools');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=tools`);
  expect(screen.calls('integrations.mcpBindings').length).toBeGreaterThan(0);
  openTab('Delivery');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=delivery`);
  openTab('Advanced');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=advanced`);
  expect([region('Backups'), region('Engine'), region('Danger zone')].map(Boolean)).toEqual([true, true, true]);
});
test('General keeps the auto-clean window in Files: Off or days, saved at once with no second read', async () => {
  const screen = renderSettings();
  await screen.answer('files.settings', { retentionDays: null });
  const defaults = region('Files') as HTMLElement;
  act(() => void (defaults.querySelector('[aria-label="Auto-clean after"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === '14 days') as HTMLElement).click());
  await screen.answer('files.settings', { retentionDays: 14 });
  expect(screen.calls('files.settings')).toEqual([{ op: 'get' }, { op: 'set', retentionDays: 14 }]);
});
test('General renames the project from the Save bar, previewing its new address, and says a refused name', async () => {
  const screen = renderSettings();
  const summary = { title: 'Old app', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 };
  await screen.show('projects', { projects: [{ projectId: 'p1', path: '/w/old', iconUrl: null, engine: 'cold', summary }] });
  await screen.show('host', { version: '3.0.0', updateAvailable: null, previewDomain: 'example.test' });
  const project = region('Project') as HTMLElement;
  expect(field('Project name').value).toBe('Old app');
  expect(() => button('Save')).toThrow(); // nothing edited
  type('Project name', 'New App ');
  expect(project.textContent).toContain('https://preview-new-app.example.test/');
  click('Save');
  await screen.fail('global.projects.rename', 'A project name may be at most 80 characters');
  const refusal = document.querySelector<HTMLElement>('[aria-label="Changes not saved"]')!;
  expect(refusal.textContent).toContain('Not saved');
  expect(refusal.textContent).not.toContain('at most 80 characters');
  click('Technical details', refusal);
  expect(refusal.querySelector('pre')?.textContent).toBe('A project name may be at most 80 characters');
  click('Save');
  await screen.answer('global.projects.rename', { name: 'New App', previewUrl: null });
  expect(screen.calls('global.projects.rename').at(-1)).toEqual({ projectId: 'p1', name: 'New App' });
  expect(() => button('Save')).toThrow(); // saved before the projects view catches up
});
test('Work source recovers an unavailable binding, saves at once and shows filters only for GitHub Issues', async () => {
  const issues = { workSource: 'local', githubPrAlerts: true, githubIssueFilter: {} };
  const unavailable = renderSettings();
  await unavailable.fail('external.items', 'Could not read settings');
  const problem = 'The saved work choice "jira" is not available. Choose another or reset it to use relay-local.';
  await unavailable.answer('integrations.bindings', {
    deployment: { target: { integrationKey: 'relay', mode: 'none' }, source: 'saved', problem: null },
    preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
    events: { integrationKey: 'relay', connectionId: null, source: 'default' },
    work: { integrationKey: 'jira', connectionId: null, source: 'saved', problem },
  });
  const work = region('Work')!;
  expect(work.querySelector('[role="alert"]')?.textContent).toBe(problem);
  expect(work.querySelector('[aria-label="Work source"] [aria-checked="true"]')).toBeNull();
  expect(work.textContent).toContain('GitHub connection status is unavailable.');
  expect(button('GitHub Issues', work).disabled).toBe(true);
  await unavailable.answer('release.settings', { settings: {}, status: { checkoutBranch: 'main', checkoutMatchesTarget: true, github: { connected: false, repo: null, reason: null } } });
  expect(work.textContent).toContain('Connect a GitHub repository');
  expect(button('GitHub Issues', work).disabled).toBe(true);
  click('Relay', work);
  expect(unavailable.calls('external.items')).toEqual([{ op: 'settings_get' }, { op: 'settings_set', workSource: 'local' }]);
  await unavailable.answer('external.items', { op: 'settings', settings: issues });
  expect(button('Relay', work).getAttribute('aria-checked')).toBe('true');
  expect(work.textContent).not.toContain(problem);

  unmountPages();
  const screen = renderSettings();
  await screen.answer('release.settings', { settings: {}, status: { checkoutBranch: 'main', checkoutMatchesTarget: true, github: { connected: true, repo: 'o/r', reason: null } } });
  await screen.show('host', { version: '3.0.0', updateAvailable: null, tools: { gh: { state: 'ready' } } });
  await screen.answer('external.items', { op: 'settings', settings: issues });
  expect(field('Label filter')).toBeNull();
  click('GitHub Issues', region('Work') as HTMLElement);
  await screen.answer('external.items', { op: 'settings', settings: { ...issues, workSource: 'github' } });
  type('Label filter', ' bug ');
  type('Milestone filter', 'v2');
  click('Save');
  await screen.answer('external.items', { op: 'settings', settings: { ...issues, workSource: 'github', githubIssueFilter: { label: 'bug', milestone: 'v2' } } });
  expect(screen.calls('external.items')).toEqual([
    { op: 'settings_get' }, { op: 'settings_set', workSource: 'github' },
    { op: 'settings_set', githubIssueFilter: { label: 'bug', milestone: 'v2' } },
  ]);
});
test('General turns System Architecture and milestone reviews on and off at the revision it last read', async () => {
  const screen = renderSettings();
  const unknown = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 };
  const layers = [['interface', 'UI / Interface'], ['core', 'Logic / Core'], ['data', 'Storage / Data'], ['external', 'Infrastructure / External'], ['unknown', 'Unclassified']]
    .map(([id, label], order) => ({ id, label, order, moduleCount: 0 }));
  const head = (enabled: boolean, afterMilestone: boolean, configRev: number) => ({
    snapshot: 'a'.repeat(64), rev: 0, asOf: 1, nextExpiry: null, enabled, afterMilestone, configRev, upgradeNotice: null,
    budget: { seconds: 1, inputBytes: 1, outputBytes: 1 }, branch: 'main', commitSha: null, currentTarget: null, stale: null,
    mapRunId: null, scannedAt: null, lastCompleteRunId: null, ownersConfigured: false, ownersRev: 0, ownerBase: null,
    counts: { issues: null, boundaryBreaks: null, uncoveredFolders: null }, needsRecheck: 0,
    coverage: { inventory: unknown, references: unknown, rules: unknown, folders: unknown, docs: unknown, history: unknown }, progress: null,
  });
  const summary = (...args: Parameters<typeof head>) => screen.answer('architecture.get', {
    op: 'summary', head: head(...args), data: { layers, rootId: null, moduleCount: 0, edgeCount: 0, concernCount: 0 },
  });
  const saved = async (...args: Parameters<typeof head>) => {
    await screen.answer('architecture.act', { op: 'configure', head: head(...args), result: { configRev: args[2] } });
    await summary(...args);
  };
  await summary(false, false, 3);
  const group = region('Architecture')!;
  const toggle = (label: string) => group.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`);
  expect(toggle('Architecture map')?.getAttribute('aria-checked')).toBe('false');
  expect(toggle('Review after milestones')).toBeNull();
  act(() => toggle('Architecture map')!.click());
  await saved(true, false, 4);
  expect(toggle('Architecture map')?.getAttribute('aria-checked')).toBe('true');
  act(() => toggle('Review after milestones')!.click());
  await saved(true, true, 5);
  expect(toggle('Review after milestones')?.getAttribute('aria-checked')).toBe('true');
  act(() => toggle('Architecture map')!.click());
  await saved(false, false, 6);
  expect(toggle('Review after milestones')).toBeNull();
  expect(screen.calls('architecture.act')).toEqual([
    { op: 'configure', expectedRev: 3, enabled: true, afterMilestone: false },
    { op: 'configure', expectedRev: 4, enabled: true, afterMilestone: true },
    { op: 'configure', expectedRev: 5, enabled: false, afterMilestone: false },
  ]);
});
test('the tab in the URL opens on load, old tab names map to their new tab, and an unknown one falls back to General', async () => {
  const ALL = ['General', 'Setup', 'Delivery', 'Standards & modules', 'Agent tools', 'Advanced'];
  const lit = (name: string) => ALL.map((each) => (each === name ? `${each}*` : each));
  renderSettings(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(lit('Advanced'));
  openTab('General');
  expect(tabs()).toEqual(lit('General'));
  // Back and Forward only change the hash; jsdom would fire its event on a later task
  const go = (hash: string) => act(async () => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  for (const [asked, shown] of [['engine', 'Advanced'], ['pipeline', 'Delivery'], ['integrations', 'Delivery'], ['delivery', 'Delivery'], ['standards', 'Standards & modules'], ['tools', 'Agent tools'], ['nope', 'General']] as const) {
    await go(`${SETTINGS}?tab=${asked}`);
    expect(tabs()).toEqual(lit(shown));
  }
});
test('on a phone the tabs sit in the shared bar under the header', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }));
  renderSettings();
  expect(document.querySelector('[data-slot="mobile-tab-bar"] [role="tablist"]')).not.toBeNull();
  expect(tabs()).toEqual(['General*', 'Setup', 'Delivery', 'Standards', 'Tools', 'Advanced']);
});

test('Advanced lists snapshots newest first, takes one, restores one and removes the project only after asking; files are kept unless ticked', async () => {
  const screen = renderSettings(`${SETTINGS}?tab=advanced`);
  await screen.answer('global.projects.backups', { backups: [] });
  click('Back up now');
  await screen.answer('global.projects.backups', { backups: [{ id: 'old', at: 1_000, bytes: 2_000 }, { id: 'new', at: 9_000_000, bytes: 3_500_000 }] });
  const rows = Array.from(region('Backups')?.querySelectorAll('[role="listitem"]') ?? []);
  act(() => button('Restore', rows[1]).click());
  expect(dialog()?.textContent).toContain(new Date(1_000).toLocaleString());
  click('Cancel', dialog() as HTMLElement);
  act(() => button('Restore', rows[1]).click());
  click('Restore', dialog() as HTMLElement);
  expect(screen.calls('global.projects.backups')).toEqual([{ op: 'list', projectId: 'p1' }, { op: 'create', projectId: 'p1' }, { op: 'restore', projectId: 'p1', backupId: 'old' }]);
  click('Restart');
  expect(screen.calls('global.projects.restartEngine')).toEqual([{ projectId: 'p1' }]);
  await screen.answer('global.projects.restartEngine', { ok: true });
  await screen.show('projects', { projects: [{ projectId: 'p1', path: '/work/p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }] });
  click('Remove…');
  const box = dialog()?.querySelector<HTMLButtonElement>('[role="checkbox"]') as HTMLButtonElement;
  act(() => box.click());
  click('Remove and delete files', dialog() as HTMLElement);
  await screen.answer('global.projects.remove', { ok: true });
  expect(screen.calls('global.projects.remove')).toEqual([{ projectId: 'p1', deleteFiles: true }]);
});

test('General uploads, detects and resets the project icon, refusing a file over 256 KB before sending it', async () => {
  const screen = renderSettings();
  const project = (iconUrl: string | null, rev = 1) => screen.show('projects', { projects: [{ projectId: 'p1', iconUrl, engine: 'active', summary: { title: 'Relay', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 } }] }, rev);
  await project(null);
  const row = () => region('Project') as HTMLElement;
  const pick = (file: File) => act(async () => {
    const input = row().querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(() => button('Reset', row())).toThrow();
  await pick(new File([new Uint8Array(256 * 1024 + 1)], 'big.png', { type: 'image/png' }));
  expect(row().querySelector('[role="alert"]')?.textContent).toBe('An icon may be at most 256 KB');
  await pick(new File(['ico'], 'favicon.ico', { type: 'image/vnd.microsoft.icon' }));
  await vi.waitFor(() => expect(screen.calls('global.projects.setIcon')).toEqual([{ op: 'upload', projectId: 'p1', mime: 'image/x-icon', data: btoa('ico') }]));
  await screen.answer('global.projects.setIcon', { iconUrl: '/api/projects/p1/icon?v=a' });
  await project('/api/projects/p1/icon?v=a', 2);
  expect(row().querySelector('img')?.getAttribute('src')).toBe('/api/projects/p1/icon?v=a');
  await act(async () => button('Detect from repo', row()).click());
  await screen.answer('global.projects.setIcon', { iconUrl: '/api/projects/p1/icon?v=a' });
  expect(row().querySelector('[role="status"]')?.textContent).toBe('No new icon found in the repository');
  await act(async () => button('Reset', row()).click());
  await screen.fail('global.projects.setIcon', 'disk full');
  expect(row().querySelector('[role="alert"]')?.textContent).toContain('Not saved');
  expect(row().textContent).not.toContain('disk full');
  click('Technical details', row());
  expect(row().querySelector('pre')?.textContent).toBe('disk full');
  expect(screen.calls('global.projects.setIcon').slice(1)).toEqual([{ op: 'detect', projectId: 'p1' }, { op: 'clear', projectId: 'p1' }]);
});

test('a preview restart that fails after the save says the settings were saved; any other failure says they were not', async () => {
  const screen = renderSettings(`${SETTINGS}?tab=delivery`);
  await screen.show('preview', { state: 'stopped', surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, url: null, pinned: false, services: [], adapter: 'web-process', target: null, targets: [] });
  click('Local', document.querySelector('[aria-label="Preview type"]') ?? document);
  type('Run command', 'npm run dev');
  click('Save');
  await screen.fail('preview.configure', 'disk full');
  expect(document.body.textContent).toMatch(/Not saved.*Something went wrong on Relay’s side\./);
  click('Save');
  await screen.fail('preview.configure', 'Saved, but the preview couldn’t restart. “web” stopped.', { reason: 'preview_restart_failed', params: { cause: '“web” stopped.' }, detail: 'The web service exited with 4' });
  expect(document.body.textContent).toMatch(/Saved, but the preview couldn’t restart.*“web” stopped\./);
  expect(document.body.textContent).not.toContain('Not saved');
  // the tab's Save bar leaves once nothing is unsaved
  expect(() => button('Save')).toThrow();
});

test('Standards & modules inherits host standards, saves only project rows and opens host editing over the same tab', async () => {
  window.location.hash = `${SETTINGS}?tab=standards`;
  const screen = renderOnWire(<ProjectSettings projectId="p1" />);
  await screen.answer('global.rules', { rev: 8, rows: [{ do: 'Reuse helpers', dont: 'Duplicate logic' }], tokens: 10 });
  await screen.answer('roadmap.rules', { rev: 2, rows: [{ do: 'Check inputs', dont: 'Trust requests' }], tokens: 9 }, 0);
  expect(document.querySelector('[aria-label="Host standards"]')?.textContent).toContain('Reuse helpers');
  expect(document.querySelector('[aria-label="Host standards"] input')).toBeNull();
  type('Do 1', 'Validate inputs');
  click('Edit host standards');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=standards&settings=general.rules`);
  act(() => navigate(`${SETTINGS}?tab=standards`, { replace: true }));
  await screen.answer('global.rules', { rev: 9, rows: [{ do: 'Share helpers', dont: 'Duplicate logic' }], tokens: 10 });
  expect(document.querySelector('[aria-label="Host standards"]')?.textContent).toContain('Share helpers');
  click('Save');
  const rows = [{ do: 'Validate inputs', dont: 'Trust requests' }];
  expect(screen.calls('roadmap.rules')).toEqual([{ op: 'standards' }, { op: 'owners' }, { op: 'saveStandards', expectedRev: 2, rows }]);
  expect(screen.calledIn('roadmap.rules')).toEqual(['p1', 'p1', 'p1']);
  expect(screen.calls('global.rules')).toEqual([{ op: 'standards' }, { op: 'standards' }]);
  await screen.answer('roadmap.rules', { rev: 3, rows, tokens: 9 });
});

test('Standards & modules approves only reviewed definitions, pages by owner and recovers a stale save before removing and adding owners', async () => {
  window.location.hash = `${SETTINGS}?tab=standards`;
  const screen = renderOnWire(<ProjectSettings projectId="p1" />);
  const rpc = 'roadmap.rules';
  const base = 'a'.repeat(40);
  const owner = { id: 'io', job: 'Storage', paths: ['src/'], protectedPatterns: ['open('], pureRoots: [] };
  const counts = [{ pattern: 'open(', current: 0, ceiling: 0 }];
  const saved = { configured: true, base, rev: 1, rows: [{ ...owner, counts }] };
  const initial = { configured: false, rev: 0, base, rows: [] };
  const snapshot = 'b'.repeat(64);
  const cursor = snapshot + ':1';
  const site = { path: 'app', line: 4, column: 2, pattern: 'open(' };
  const page = { paths: owner.paths, total: 2, snapshot };
  type Impact = Extract<RpcOutput<'roadmap.rules'>, { impacted: unknown }>['impacted'];
  const press = (text: string, scope: ParentNode = document) => {
    const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
    if (found === undefined) throw new Error(`no button ${text}`);
    act(() => found.click());
  };
  const clickIn = (text: string) => press(text, dialog() as HTMLElement);
  const preview = async (impacted: Impact = { total: 0, snapshot, sites: [], nextCursor: null }) => {
    const input = RPC_CATALOG[rpc].input.parse(screen.calls(rpc).at(-1));
    if (input.op !== 'previewOwners') throw new Error('Expected owner preview');
    const rows = input.rows.map(row => ({ ...row, counts: row.protectedPatterns.map(pattern => ({ pattern, current: impacted.total })) }));
    await screen.answer(rpc, { expectedRev: input.expectedRev, base: input.base, rows, missing: [], impacted });
  };
  const tag = (label: string, value: string) => {
    const selector = 'input[aria-label="Add to ' + label + '"]';
    type('Add to ' + label, value);
    act(() => void document.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  };
  await screen.answer(rpc, initial);
  click('Draft from repo');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'draftOwners' });
  await screen.answer(rpc, { hasCode: true, rows: [owner] });
  click('Review draft');
  clickIn('Check impacted uses');
  const proposal = { expectedRev: 0, base, rows: [owner] };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...proposal });
  await screen.fail(rpc, 'Inspection failed');
  await screen.answer(rpc, initial);
  expect(() => button('Approve Modules')).toThrow();
  clickIn('Check impacted uses');
  await preview({ total: 2, snapshot, sites: [{ ...site, id: owner.id }], nextCursor: cursor });
  clickIn('Next page');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...proposal, cursor });
  await preview({ total: 2, snapshot, sites: [{ ...site, id: owner.id, line: 7 }], nextCursor: null });
  expect(dialog()?.textContent).toContain('app:7:2');
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...proposal });
  await screen.answer(rpc, saved);
  press('Storage');
  clickIn('Show outside uses');
  await screen.answer(rpc, { ...page, sites: [site], nextCursor: cursor });
  clickIn('Next page');
  expect(screen.calls(rpc).slice(-2)).toEqual([{ op: 'lookupOwner', id: owner.id }, { op: 'lookupOwner', id: owner.id, cursor }]);
  await screen.answer(rpc, { ...page, sites: [{ ...site, line: 9 }], nextCursor: null });
  expect(dialog()?.textContent).toContain('app:9:2');
  type('Job title', 'Local');
  const save = async () => {
    clickIn('Review changes');
    await preview();
    clickIn('Save changes');
  };
  await save();
  await screen.fail(rpc, 'Changed', 'conflict');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'owners' });
  await screen.answer(rpc, { ...saved, rev: 2 });
  clickIn('Use latest list with my edits');
  await save();
  const local = { ...owner, job: 'Local' };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', expectedRev: 2, base, rows: [local] });
  await screen.answer(rpc, { ...saved, rev: 3, rows: [{ ...local, counts }] });
  press('Local');
  clickIn('Remove');
  act(() => button('Remove module', document.querySelector('[role=alertdialog]')!).click());
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', expectedRev: 3, base, rows: [] });
  await screen.answer(rpc, { ...saved, rev: 4, rows: [] });
  expect(dialog()).toBeNull();
  click('Add module');
  type('Job title', 'Storage');
  tag('Canonical paths', 'src/');
  tag('Protected patterns', 'open(');
  clickIn('Review changes');
  await preview();
  clickIn('Save module');
  const added = screen.calls(rpc).at(-1);
  expect(added).toEqual({ op: 'saveOwners', expectedRev: 4, base, rows: [{ ...owner, id: expect.any(String) }] });
  await screen.fail(rpc, 'Missing or invalid module path');
  const other = { ...owner, id: 'net', job: 'Network', paths: ['net/'] };
  const broken = { ...saved, rev: 5, rows: [...saved.rows, { ...other, counts }],
    missing: [owner, other].map(row => ({ job: row.job, path: row.paths[0]! })) };
  await screen.answer(rpc, broken);
  expect(dialog()?.textContent).toContain('A module path is missing or invalid.');
  expect(dialog()?.querySelector<HTMLInputElement>('[aria-label="Job title"]')?.value).toBe('Storage');
  clickIn('Cancel');

  for (const row of [owner, other]) {
    press(row.job);
    clickIn('Remove ' + row.paths[0]);
    tag('Canonical paths', 'lib/' + row.paths[0]);
    clickIn('Update draft');
  }
  click('Review draft');
  clickIn('Check impacted uses');
  const repairs = { expectedRev: 5, base, rows: [owner, other].map(row => ({ ...row, paths: ['lib/' + row.paths[0]] })) };
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...repairs });
  await preview();
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...repairs });
  await screen.fail(rpc, 'Module target changed. Reload before saving.');
  const latest = 'c'.repeat(40);
  await screen.answer(rpc, { ...broken, base: latest });
  expect(button('Check impacted uses', dialog()!).disabled).toBe(true);
  clickIn('Use latest list with my edits');
  expect(() => button('Approve Modules')).toThrow();
  clickIn('Check impacted uses');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'previewOwners', ...repairs, base: latest });
  await preview();
  clickIn('Approve Modules');
  expect(screen.calls(rpc).at(-1)).toEqual({ op: 'saveOwners', ...repairs, base: latest });
  await screen.answer(rpc, { ...saved, rev: 6, base: latest, rows: repairs.rows.map(row => ({ ...row, counts })) });
  expect(dialog()).toBeNull();
  expect(new Set(screen.calledIn(rpc))).toEqual(new Set(['p1']));
});
