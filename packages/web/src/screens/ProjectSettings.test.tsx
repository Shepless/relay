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
 * `show` pushes a view, `end` has the server end it, `projects` says which project each call was sent for.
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
    end: (name: string) => say({ type: 'sub.error', subId: sent.find((message) => message.view?.name === name)?.subId, error: { code: 'failed', message: 'The project engine stopped' } }),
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
test('General links house rules to Documents and saves the check command only once changed, says a refused save, and the tabs swap their panels and live in the URL', async () => {
  const screen = renderSettings();
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
  await screen.answer('pipeline.tests', { checks: [{ cwd: '.', command: 'npm test' }], command: 'npm test', standing: 'failing', parallel: { enabled: true, collisions: 0 }, sandbox: false, detectedChecks: [] });
  expect(field('House rules')).toBeNull(); // edited once, in Documents
  click('Edit in Documents', region('Project defaults') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/documents?tab=rules');
  expect(button('Save', region('Checks') as HTMLElement).disabled).toBe(true);
  type('Check command', '  npm run check ');
  click('Save', region('Checks') as HTMLElement);
  await screen.fail('pipeline.tests', 'disk full');
  expect(region('Checks')?.querySelector('[role="alert"]')?.textContent).toBe('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side. Try again.Technical details');
  click('Technical details', region('Checks') as HTMLElement); // the raw refusal is kept behind the disclosure
  expect(region('Checks')?.querySelector('[role="alert"] pre')?.textContent).toBe('disk full');
  expect(field('Check command').value).toBe('  npm run check '); // the edit is kept for another try
  click('Save', region('Checks') as HTMLElement);
  await screen.answer('pipeline.tests', { checks: [{ cwd: '.', command: 'npm run check' }], command: 'npm run check', standing: 'unknown', parallel: { enabled: true, collisions: 0 }, sandbox: false, detectedChecks: [] });
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', checks: [{ cwd: '.', command: 'npm run check' }] }, { op: 'set', checks: [{ cwd: '.', command: 'npm run check' }] }]);
  expect(screen.projects()).toEqual(new Set(['p1']));
  openTab('Pipeline');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=pipeline`);
  expect(region('Project defaults')).toBeNull();
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }]);
  openTab('Backups & Engine');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=engine`);
  expect([region('Backups'), region('Engine & danger zone')].map(Boolean)).toEqual([true, true]);
});
test('General keeps the auto-clean window in Project defaults: Off or days, saved at once with no second read', async () => {
  const screen = renderSettings();
  await screen.answer('files.settings', { retentionDays: null });
  const defaults = region('Project defaults') as HTMLElement;
  act(() => void (defaults.querySelector('[aria-label="Auto-clean after"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === '14 days') as HTMLElement).click());
  await screen.answer('files.settings', { retentionDays: 14 });
  expect(screen.calls('files.settings')).toEqual([{ op: 'get' }, { op: 'set', retentionDays: 14 }]);
});
test('General renames the project, previewing its new address, and says a refused name', async () => {
  const screen = renderSettings();
  const summary = { title: 'Old app', active: 0, queued: 0, releaseReady: 0, updatedAt: 1 };
  await screen.show('projects', { projects: [{ projectId: 'p1', path: '/w/old', iconUrl: null, engine: 'cold', summary }] });
  await screen.show('host', { version: '3.0.0', updateAvailable: null, previewDomain: 'example.test' });
  const defaults = region('Project defaults') as HTMLElement;
  expect(field('Project name').value).toBe('Old app');
  expect(button('Save', defaults).disabled).toBe(true);
  type('Project name', 'New App');
  expect(defaults.textContent).toContain('https://preview-new-app.example.test/');
  click('Save', defaults);
  await screen.fail('global.projects.rename', 'A project name may be at most 80 characters');
  expect(defaults.querySelector('[role="alert"]')?.textContent).toContain('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side.');
  click('Save', defaults);
  await screen.answer('global.projects.rename', { name: 'New App', previewUrl: null });
  expect(defaults.querySelector('[role="status"]')?.textContent).toBe('Name saved');
  expect(screen.calls('global.projects.rename').at(-1)).toEqual({ projectId: 'p1', name: 'New App' });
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
  const defaults = region('Project defaults') as HTMLElement;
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
test('the tab in the URL opens on load, follows the location back and forward, and an unknown one falls back to General', async () => {
  renderSettings(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(['General', 'Pipeline', 'Backups & Engine*']);
  openTab('General');
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
  // Back and Forward only change the hash; jsdom would fire its event on a later task
  const go = (hash: string) => act(async () => { window.location.hash = hash; window.dispatchEvent(new HashChangeEvent('hashchange')); });
  await go(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(['General', 'Pipeline', 'Backups & Engine*']);
  await go(`${SETTINGS}?tab=nope`);
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
});
test('on a phone the tabs sit in the shared bar under the header', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width'), addEventListener: () => undefined, removeEventListener: () => undefined }));
  renderSettings();
  expect(document.querySelector('[data-slot="mobile-tab-bar"] [role="tablist"]')).not.toBeNull();
});

const answer = (checks: { cwd: string; command: string }[], extra: object = {}) => ({ checks, command: checks.length === 1 && checks[0]?.cwd === '.' ? checks[0].command : null, standing: 'unknown', parallel: { enabled: true, collisions: 0 }, sandbox: false, detectedChecks: [], ...extra });
const ROOT = { cwd: '.', command: 'npm test' };
const GAME = { cwd: 'game', command: 'npm run lint' };
const FETCHER = { cwd: 'ticket fetcher', command: 'npm test' };
test('Checks adds, edits and removes rows, keeps a refused edit, cancels back to what is saved, saves the list, and clears it all', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', answer([ROOT, GAME]));
  const checks = region('Checks') as HTMLElement;
  const commands = () => Array.from(checks.querySelectorAll<HTMLInputElement>('input[aria-label="Check command"]')).map((input) => input.value);
  expect(button('Run all', checks).disabled).toBe(false);
  expect(() => button('Cancel', checks)).toThrow(); // nothing edited
  expect(button('Save', checks).disabled).toBe(true);
  click('Add check', checks);
  expect(button('Save', checks).disabled).toBe(true); // a row needs its command
  expect(button('Run all', checks).disabled).toBe(true); // and an edited list is not what would run
  click('Cancel', checks);
  expect(commands()).toEqual(['npm test', 'npm run lint']);
  click('Add check', checks);
  type('Check folder', ' ticket fetcher ', 2);
  type('Check command', ' npm test ', 2);
  click('Remove check', checks); // the first row
  click('Save', checks);
  await screen.fail('pipeline.tests', 'disk full');
  expect(checks.querySelector('[role="alert"]')?.textContent).toBe('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side. Try again.Technical details');
  expect(commands()).toEqual(['npm run lint', ' npm test ']); // the edit is kept for another try
  click('Save', checks);
  await screen.answer('pipeline.tests', answer([GAME, FETCHER]));
  expect(commands()).toEqual(['npm run lint', 'npm test']);
  click('Remove check', checks);
  click('Remove check', checks);
  click('Save', checks);
  await screen.answer('pipeline.tests', answer([]));
  expect(screen.calls('pipeline.tests')).toEqual([ { op: 'get' }, { op: 'set', checks: [GAME, FETCHER] }, { op: 'set', checks: [GAME, FETCHER] }, { op: 'set', checks: [] }]);
});
test('switching side-by-side folders off sends only that and keeps an unsaved command edit, even one made while it is sent', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', answer([GAME, FETCHER]));
  const checks = region('Checks') as HTMLElement;
  const toggle = () => button('Run folders side by side', checks);
  type('Check command', 'npm run edited');
  act(() => toggle().click());
  type('Check command', 'npm run later', 1);
  await screen.answer('pipeline.tests', answer([{ ...GAME }, { ...FETCHER }], { parallel: { enabled: false, collisions: 0 } }));
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'setParallel', enabled: false }]);
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(Array.from(checks.querySelectorAll<HTMLInputElement>('input[aria-label="Check command"]')).map((input) => input.value)).toEqual(['npm run edited', 'npm run later']);
  expect(button('Save', checks).disabled).toBe(false);
  const safetyBox = () => button('Run jobs in a safety box', checks);
  const edits = () => Array.from(checks.querySelectorAll<HTMLInputElement>('input[aria-label="Check command"]')).map((input) => input.value);
  expect(safetyBox().disabled).toBe(true); // only a live value can be changed
  await screen.show('sandbox', { enabled: false });
  expect(screen.views()).toContainEqual({ name: 'sandbox', projectId: 'p1' });
  act(() => safetyBox().click());
  await screen.answer('pipeline.tests', answer([{ ...GAME }, { ...FETCHER }], { sandbox: true }));
  expect(screen.calls('pipeline.tests').at(-1)).toEqual({ op: 'setSandbox', enabled: true });
  await screen.show('sandbox', { enabled: true }, 2);
  expect(safetyBox().getAttribute('aria-checked')).toBe('true');
  // Turned off elsewhere (Lead or another screen): the live view moves the switch without a reload or touching the edits.
  await screen.show('sandbox', { enabled: false }, 3);
  expect(safetyBox().getAttribute('aria-checked')).toBe('false');
  // The engine restarts and ends the view: the last value may be stale, so the switch waits for a retried one.
  await screen.end('sandbox');
  expect(safetyBox().disabled).toBe(true);
  expect(checks.querySelector('[role="alert"]')).not.toBeNull();
  click('Try again', checks);
  expect(safetyBox().disabled).toBe(true);
  await screen.show('sandbox', { enabled: true });
  expect(safetyBox().disabled).toBe(false);
  expect(safetyBox().getAttribute('aria-checked')).toBe('true');
  expect(checks.querySelector('[role="alert"]')).toBeNull();
  expect(edits()).toEqual(['npm run edited', 'npm run later']);
});
test('Checks offers the detected checks in one click, saves them as the list, and stops offering what is saved', async () => {
  const screen = renderSettings();
  const detected = [GAME, FETCHER];
  await screen.answer('pipeline.tests', answer([], { detectedChecks: detected }));
  const checks = region('Checks') as HTMLElement;
  expect(button('Run check', checks).disabled).toBe(true); // nothing saved to run yet
  click('Use detected', checks);
  await screen.answer('pipeline.tests', answer(detected, { detectedChecks: detected }));
  expect(() => button('Use detected', checks)).toThrow();
  expect(button('Run all', checks).disabled).toBe(false);
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', checks: detected }]);
});
test('Backups & Engine lists snapshots newest first, takes one, restores one and removes the project only after asking; files are kept unless ticked', async () => {
  const screen = renderSettings(`${SETTINGS}?tab=engine`);
  await screen.answer('global.projects.backups', { backups: [] });
  click('Backup now');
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
  click('Remove');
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
  const row = () => region('Project defaults') as HTMLElement;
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
  const screen = renderSettings(`${SETTINGS}?tab=pipeline`);
  await screen.show('preview', { state: 'stopped', surface: 'web', capabilities: ADAPTER_CAPABILITIES['web-process'].capabilities, config: null, url: null, pinned: false, services: [], adapter: 'web-process', target: null, targets: [] });
  click('Local dev server');
  type('Run command', 'npm run dev');
  click('Save', region('Preview') ?? document);
  await screen.fail('preview.configure', 'disk full');
  expect(document.body.textContent).toContain('Not saved: Relay couldn’t do that. Something went wrong on Relay’s side.');
  click('Save', region('Preview') ?? document);
  await screen.fail('preview.configure', 'Saved, but the preview couldn’t restart. “web” stopped.', { reason: 'preview_restart_failed', params: { cause: '“web” stopped.' }, detail: 'The web service exited with 4' });
  expect(document.body.textContent).toContain('Saved, but the preview couldn’t restart. “web” stopped.');
  expect(document.body.textContent).not.toContain('Not saved');
  expect(button('Save', region('Preview') ?? document).disabled).toBe(true);
});
