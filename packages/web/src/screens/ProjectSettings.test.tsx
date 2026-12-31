// @vitest-environment jsdom
import { ADAPTER_CAPABILITIES } from '@relay-v3/contract';
import { openWire, pageRoot, unmountPages } from '../transport/fake-wire';
import { act, type ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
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
test('General links house rules to Documents, and the tabs swap their panels and live in the URL with old links still opening', async () => {
  const screen = renderSettings();
  expect(tabs()).toEqual(['General*', 'Setup', 'Delivery', 'Agent tools', 'Advanced']);
  expect(field('House rules')).toBeNull(); // edited once, in Documents
  click('Edit in Documents', region('Work') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/documents?tab=rules');
  openTab('Setup');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=setup`);
  expect(region('Project')).toBeNull();
  expect([screen.calls('project.setup').length, screen.calls('pipeline.tests').length].map(Boolean)).toEqual([true, true]);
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
  expect(document.querySelector('[aria-label="Changes not saved"]')?.textContent).toContain('Not saved');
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
test('General renders the Architecture map switch and the Deep audit schedule, saved through architecture.act', async () => {
  const screen = renderSettings();
  const archView = (enabled: boolean, autoRefresh = true) => ({
    enabled, autoRefresh, lastAutoRefreshAt: null, schedule: { mode: 'event', event: 'after_merge' }, nextRunAt: null, hasSnapshot: false, commitSha: null, reviewCommitId: null, historyUnavailable: false, truncated: false,
    windowDays: 30, scannedAt: null, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0,
    troubleCount: 0, watchCount: 0, cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [],
    changedFiles: 0, changedFilesSinceReview: 0, changedPathsSinceReview: [], systemSummary: null, review: null,
    parts: [], links: [], coChangeGroups: [], findings: [], history: [],
    checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
  });
  await screen.answer('architecture.get', archView(false));
  const defaults = region('Architecture') as HTMLElement;
  const toggle = defaults.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Architecture map"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(defaults.querySelector('[aria-label="Auto-check after merges"]')).toBeNull();
  act(() => toggle.click());
  await screen.answer('architecture.act', archView(true));
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  expect(defaults.textContent).toContain('After merges');
  expect(defaults.textContent).not.toContain('code groups');
  const enter = (element: Element) => act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  enter(defaults.querySelector('[aria-label="Deep audit schedule"]')!);
  enter(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent === 'Daily')!);
  await screen.answer('architecture.act', { ...archView(true), schedule: { mode: 'daily', hour: 2, minute: 0 }, nextRunAt: Date.UTC(2026, 11, 29, 2) });
  expect(defaults.textContent).toContain('Daily at 02:00 UTC · next 2026-12-29 02:00 UTC');
  // The time saves once, when the field is left.
  type('Audit time (UTC)', '23:45');
  act(() => { field('Audit time (UTC)').dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
  await screen.answer('architecture.act', { ...archView(true), schedule: { mode: 'daily', hour: 23, minute: 45 }, nextRunAt: null });
  expect(defaults.textContent).toContain('Daily at 23:45 UTC');
  enter(defaults.querySelector('[aria-label="Deep audit schedule"]')!);
  enter(Array.from(document.querySelectorAll('[role="option"]')).find((each) => each.textContent === 'Manual only')!);
  await screen.answer('architecture.act', { ...archView(true), schedule: { mode: 'manual' } });
  expect(defaults.textContent).toContain('Manual only');
  expect(screen.calls('architecture.act')).toEqual([
    { op: 'setEnabled', enabled: true },
    { op: 'setSchedule', schedule: { mode: 'daily', hour: 2, minute: 0 } },
    { op: 'setSchedule', schedule: { mode: 'daily', hour: 23, minute: 45 } },
    { op: 'setSchedule', schedule: { mode: 'manual' } },
  ]);
});
test('the tab in the URL opens on load, old tab names map to their new tab, and an unknown one falls back to General', async () => {
  const ALL = ['General', 'Setup', 'Delivery', 'Agent tools', 'Advanced'];
  const lit = (name: string) => ALL.map((each) => (each === name ? `${each}*` : each));
  renderSettings(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(lit('Advanced'));
  openTab('General');
  expect(tabs()).toEqual(lit('General'));
  // Back and Forward only change the hash; jsdom would fire its event on a later task
  const go = (hash: string) => act(async () => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  for (const [asked, shown] of [['engine', 'Advanced'], ['pipeline', 'Delivery'], ['integrations', 'Delivery'], ['delivery', 'Delivery'], ['tools', 'Agent tools'], ['nope', 'General']] as const) {
    await go(`${SETTINGS}?tab=${asked}`);
    expect(tabs()).toEqual(lit(shown));
  }
});
test('on a phone the tabs sit in the shared bar under the header', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }));
  renderSettings();
  expect(document.querySelector('[data-slot="mobile-tab-bar"] [role="tablist"]')).not.toBeNull();
  expect(tabs()).toEqual(['General*', 'Setup', 'Delivery', 'Tools', 'Advanced']);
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
  expect(row().querySelector('[role="alert"]')?.textContent).toBe('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side.');
  expect(screen.calls('global.projects.setIcon').slice(1)).toEqual([{ op: 'detect', projectId: 'p1' }, { op: 'clear', projectId: 'p1' }]);
});

test('a preview restart that fails after the save says the settings were saved; any other failure says they were not', async () => {
  const screen = renderSettings(`${SETTINGS}?tab=delivery`);
  await screen.show('preview', { state: 'stopped', surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, url: null, pinned: false, services: [], adapter: 'web-process', target: null, targets: [] });
  click('Local', document.querySelector('[aria-label="Preview type"]') ?? document);
  type('Run command', 'npm run dev');
  click('Save');
  await screen.fail('preview.configure', 'disk full');
  expect(document.body.textContent).toContain('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side.');
  click('Save');
  await screen.fail('preview.configure', 'Saved, but the preview couldn’t restart. “web” stopped.', { reason: 'preview_restart_failed', params: { cause: '“web” stopped.' }, detail: 'The web service exited with 4' });
  expect(document.body.textContent).toContain('Saved, but the preview couldn’t restart. “web” stopped.');
  expect(document.body.textContent).not.toContain('Not saved');
  // the tab's Save bar leaves once nothing is unsaved
  expect(() => button('Save')).toThrow();
});
