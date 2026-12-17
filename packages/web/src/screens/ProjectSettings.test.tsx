// @vitest-environment jsdom
import { DEFAULT_WORKFLOW_TEMPLATES } from '@relay-v3/contract';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from '../App';
import { ThemePreference } from '../components/theme-preference';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { TooltipProvider } from '../ui/tooltip';
import { ProjectSettings } from './ProjectSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly projectId?: string; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string; readonly projectId?: string } };

const roots: Root[] = [];

/**
 * `page` (given the socket) on a fake wire: `calls` reads a call's inputs, `answer`/`fail` settle its latest call,
 * `show` pushes a view, `projects` says which project each call was sent for.
 */
function render(page: (socket: RelaySocket) => ReactNode) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><TooltipProvider>{page(socket)}</TooltipProvider></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    views: () => sent.flatMap((message) => (message.view === undefined ? [] : [message.view])),
    calls: (name: string) => named(name).map((message) => message.call?.input),
    projects: () => new Set(sent.filter((message) => message.call !== undefined).map((message) => message.projectId ?? (message.call?.input as { projectId?: string }).projectId)),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: named(name).at(-1)?.callId, answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: named(name).at(-1)?.callId, error: { code: 'failed', message } }),
    show: (name: string, value: object) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === name)?.subId, rev: 1, view: { name, value } }),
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
/** The panel whose header starts with `title`. */
const region = (title: string) => Array.from(document.querySelectorAll('section')).find((panel) => panel.querySelector(':scope > header')?.firstChild?.textContent === title) ?? null;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
const type = (label: string, text: string, at = 0) =>
  act(() => {
    const input = document.querySelectorAll<HTMLInputElement>(`input[aria-label="${label}"]`)[at] as HTMLInputElement;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  window.location.hash = '';
});

test('General links house rules to Documents and saves the check command only once changed, says a refused save, and the tabs swap their panels and live in the URL', async () => {
  const screen = renderSettings();
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
  expect(document.body.textContent).toContain('Saved');
  expect(document.body.textContent).toContain('Applies to this project only'); // before the host `projects` view names it
  await screen.answer('pipeline.tests', { checks: [{ cwd: '.', command: 'npm test' }], command: 'npm test', standing: 'failing', detectedChecks: [] });
  expect(region('Checks')?.querySelector('[data-tone]')?.textContent).toBe('Failing');
  expect(field('House rules')).toBeNull(); // edited once, in Documents
  click('Edit in Documents', region('House rules') as HTMLElement);
  expect(window.location.hash).toBe('#/p/p1/documents?tab=rules');
  expect(button('Save', region('Checks') as HTMLElement).disabled).toBe(true);

  type('Check command', '  npm run check ');
  click('Save', region('Checks') as HTMLElement);
  await screen.fail('pipeline.tests', 'disk full');
  expect(region('Checks')?.querySelector('[role="alert"]')?.textContent).toBe('Not saved: disk full');
  expect(field('Check command').value).toBe('  npm run check '); // the edit is kept for another try
  click('Save', region('Checks') as HTMLElement);
  await screen.answer('pipeline.tests', { checks: [{ cwd: '.', command: 'npm run check' }], command: 'npm run check', standing: 'unknown', detectedChecks: [] });
  expect(region('Checks')?.querySelector('[data-tone]')).toBeNull();
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', checks: [{ cwd: '.', command: 'npm run check' }] }, { op: 'set', checks: [{ cwd: '.', command: 'npm run check' }] }]);
  expect(screen.projects()).toEqual(new Set(['p1']));

  openTab('Pipeline');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=pipeline`);
  expect(region('House rules')).toBeNull();
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }]);
  openTab('Backups & Engine');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=engine`);
  expect([region('Backups'), region('Engine'), region('Remove project')].map(Boolean)).toEqual([true, true, true]);
});

test('General keeps the auto-clean window in File retention: Off or days, saved at once with no second read', async () => {
  const screen = renderSettings();
  await screen.answer('files.settings', { retentionDays: null });
  const retention = region('File retention') as HTMLElement;
  expect(retention.querySelector('[aria-label="Auto-clean after"]')?.textContent).toBe('Off');
  act(() => void (retention.querySelector('[aria-label="Auto-clean after"]') as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  expect(Array.from(document.querySelectorAll('[role="option"]')).map((option) => option.textContent)).toEqual(['Off', '14 days', '30 days', '90 days']);
  act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === '14 days') as HTMLElement).click());
  await screen.answer('files.settings', { retentionDays: 14 });
  expect(screen.calls('files.settings')).toEqual([{ op: 'get' }, { op: 'set', retentionDays: 14 }]);
  expect(retention.querySelector('[aria-label="Auto-clean after"]')?.textContent).toBe('14 days');
});

test('the tab in the URL opens on load, follows the location back and forward, and an unknown one falls back to General', async () => {
  renderSettings(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(['General', 'Pipeline', 'Backups & Engine*']);
  openTab('General');
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
  // Back and Forward only change the hash; jsdom would fire its event on a later task
  const go = (hash: string) => act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await go(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(['General', 'Pipeline', 'Backups & Engine*']);
  await go(`${SETTINGS}?tab=nope`);
  expect(tabs()).toEqual(['General*', 'Pipeline', 'Backups & Engine']);
});

const answer = (checks: { cwd: string; command: string }[], extra: object = {}) => ({ checks, command: checks.length === 1 && checks[0]?.cwd === '.' ? checks[0].command : null, standing: 'unknown', detectedChecks: [], ...extra });
const ROOT = { cwd: '.', command: 'npm test' };
const GAME = { cwd: 'game', command: 'npm run lint' };
const FETCHER = { cwd: 'ticket fetcher', command: 'npm test' };

test('Checks shows a root, a single-subfolder and a multi-folder list as rows, with Run check for one and Run all for several', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', answer([ROOT], { standing: 'passing' }));
  const checks = region('Checks') as HTMLElement;
  expect(Array.from(document.querySelectorAll<HTMLInputElement>('input[aria-label="Check folder"]')).map((input) => input.value)).toEqual(['.']);
  expect(checks.textContent).not.toContain('Slice builds and merges'); // the scope hint is for several checks
  expect(button('Run check', checks).disabled).toBe(false);
  expect(checks.querySelector('[data-tone]')?.textContent).toBe('Passing');

  click('Run check', checks);
  expect(button('Running…', checks).disabled).toBe(true);
  await screen.answer('pipeline.tests', answer([ROOT], { standing: 'failing' }));
  expect(checks.querySelector('[data-tone]')?.textContent).toBe('Failing');
});

test('Checks shows a single subfolder check as one row in its folder', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', answer([GAME]));
  expect([field('Check folder').value, field('Check command').value]).toEqual(['game', 'npm run lint']);
  expect(button('Run check', region('Checks') as HTMLElement).disabled).toBe(false);
});

test('Checks adds, edits and removes rows, keeps a refused edit, cancels back to what is saved, saves the list, and clears it all', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', answer([ROOT, GAME]));
  const checks = region('Checks') as HTMLElement;
  const commands = () => Array.from(checks.querySelectorAll<HTMLInputElement>('input[aria-label="Check command"]')).map((input) => input.value);
  expect(checks.textContent).toContain('Slice builds and merges run root checks');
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
  expect(checks.querySelector('[role="alert"]')?.textContent).toBe('Not saved: disk full');
  expect(commands()).toEqual(['npm run lint', ' npm test ']); // the edit is kept for another try
  click('Save', checks);
  await screen.answer('pipeline.tests', answer([GAME, FETCHER]));
  expect(commands()).toEqual(['npm run lint', 'npm test']);

  click('Remove check', checks);
  click('Remove check', checks);
  expect(checks.textContent).toContain('No checks configured');
  click('Save', checks);
  await screen.answer('pipeline.tests', answer([]));
  expect(screen.calls('pipeline.tests')).toEqual([
    { op: 'get' },
    { op: 'set', checks: [GAME, FETCHER] },
    { op: 'set', checks: [GAME, FETCHER] },
    { op: 'set', checks: [] },
  ]);
});

test('Checks offers the detected checks in one click, saves them as the list, and stops offering what is saved', async () => {
  const screen = renderSettings();
  const detected = [GAME, FETCHER];
  await screen.answer('pipeline.tests', answer([], { detectedChecks: detected }));
  const checks = region('Checks') as HTMLElement;
  expect(checks.textContent).toContain('Found in the repository: game: npm run lint, ticket fetcher: npm test');
  expect(button('Run check', checks).disabled).toBe(true); // nothing saved to run yet

  click('Use detected', checks);
  await screen.answer('pipeline.tests', answer(detected, { detectedChecks: detected }));
  expect(() => button('Use detected', checks)).toThrow();
  expect(button('Run all', checks).disabled).toBe(false);
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', checks: detected }]);
});

test('on a phone the three tabs use short labels so they fit 390px, and the old delivery and integrations links open Pipeline', async () => {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({ matches: true, media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
  try {
    renderSettings(`${SETTINGS}?tab=delivery`);
    expect(tabs()).toEqual(['General', 'Pipeline*', 'Engine']);
    openTab('General');
    expect(tabs()).toEqual(['General*', 'Pipeline', 'Engine']);
    await act(async () => {
      window.location.hash = `${SETTINGS}?tab=integrations`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(tabs()).toEqual(['General', 'Pipeline*', 'Engine']);
  } finally {
    window.matchMedia = original;
  }
});

test('Backups & Engine lists snapshots newest first, takes one, restores one and removes the project only after asking; files are kept unless ticked', async () => {
  const screen = renderSettings(`${SETTINGS}?tab=engine`);
  await screen.answer('global.projects.backups', { backups: [] });
  expect(region('Backups')?.textContent).toContain('No backups yet');

  click('Backup now');
  await screen.answer('global.projects.backups', { backups: [{ id: 'old', at: 1_000, bytes: 2_000 }, { id: 'new', at: 9_000_000, bytes: 3_500_000 }] });
  const rows = Array.from(region('Backups')?.querySelectorAll('li') ?? []);
  expect(rows.map((row) => row.querySelector('.caption')?.textContent)).toEqual(['3.5 MB', '2 KB']);

  act(() => button('Restore', rows[1]).click());
  expect(dialog()?.textContent).toContain(new Date(1_000).toLocaleString());
  click('Cancel', dialog() as HTMLElement);
  act(() => button('Restore', rows[1]).click());
  click('Restore', dialog() as HTMLElement);
  expect(screen.calls('global.projects.backups')).toEqual([{ op: 'list', projectId: 'p1' }, { op: 'create', projectId: 'p1' }, { op: 'restore', projectId: 'p1', backupId: 'old' }]);

  click('Restart');
  expect(screen.calls('global.projects.restartEngine')).toEqual([{ projectId: 'p1' }]);
  await screen.answer('global.projects.restartEngine', { ok: true });
  expect(region('Engine')?.querySelector('[role="status"]')?.textContent).toBe('Engine restarted');

  await screen.show('projects', { projects: [{ projectId: 'p1', path: '/work/p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }] });
  expect(document.body.textContent).toContain('Applies to P only'); // named once the host `projects` view arrives
  click('Remove');
  const box = dialog()?.querySelector<HTMLButtonElement>('[role="checkbox"]') as HTMLButtonElement;
  expect([box.getAttribute('aria-checked'), dialog()?.textContent?.includes('/work/p1')]).toEqual(['false', true]);
  act(() => box.click());
  click('Remove and delete files', dialog() as HTMLElement);
  await screen.answer('global.projects.remove', { ok: true });
  expect(screen.calls('global.projects.remove')).toEqual([{ projectId: 'p1', deleteFiles: true }]);
});

test('the app opens System settings and Project settings at their routes', async () => {
  localStorage.clear();
  window.location.hash = '#/settings/general';
  const app = render((socket) => <App socket={socket} themePreference={new ThemePreference({ root: document.documentElement, storage: localStorage, rpc: socket })} />);
  await app.show('host', { version: '3.20.0', updateAvailable: null, onboarding: { required: false, dismissedAt: 1, initialPath: null } }); // the app paints once the host answers
  await act(() => import('./SystemSettings'));
  expect(['Appearance', 'Lead', 'Notifications', 'Host'].map((title) => region(title) !== null)).toEqual([true, false, false, false]); // the route picks General, on its Appearance tab

  await app.show('projects', { projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }] });
  await act(async () => {
    window.location.hash = '#/p/p1/settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await import('./ProjectSettings');
  });
  expect(region('House rules')).not.toBeNull();
  await app.show('projectWorkflows', { workflows: [
    { workflow: { ...DEFAULT_WORKFLOW_TEMPLATES.feature, id: 'wf-feature' }, scope: 'project', overridden: true },
    { workflow: { ...DEFAULT_WORKFLOW_TEMPLATES.research, id: 'wf-research' }, scope: 'global', overridden: false },
    { workflow: { ...DEFAULT_WORKFLOW_TEMPLATES.research, id: 'wf-own', slug: 'own', builtIn: false }, scope: 'project', overridden: false },
  ] });
  expect(region('Workflows')?.textContent).toContain('1 override · 1 inherited');
  // Manage mounts React Flow, which measures its container in a browser.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; });
  click('Manage');
  await act(() => import('./Workflows'));
  expect(dialog()?.querySelector('[aria-label="Workflow scope"]')?.textContent).toBe('P');
  expect(window.location.hash).toBe('#/p/p1/settings?settings=workflows');
  window.location.hash = '';
});
