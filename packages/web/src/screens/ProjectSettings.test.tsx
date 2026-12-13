// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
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
const headerOf = (panel: Element | null) => panel?.querySelector(':scope > header')?.textContent;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`input[aria-label="${label}"], textarea[aria-label="${label}"]`) as HTMLInputElement | HTMLTextAreaElement;
const type = (label: string, text: string) =>
  act(() => {
    const input = field(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.location.hash = '';
});

const TAG = { integrationKey: 'relay', mode: 'tag' } as const;
/** What `integrations.bindings` answers: `target` for the deployment Area, every other Area its default. */
const bindings = (target: object, source = 'saved', problem: string | null = null) => ({
  deployment: { target, source, problem },
  preview: { integrationKey: 'local-docker', connectionId: null, source: 'default' },
  events: { integrationKey: 'relay', connectionId: null, source: 'default' },
});
const connection = (id: string, label: string, status = 'connected') => ({
  id, integrationKey: 'docker-registry', label, config: { registry: 'docker.io', username: 'me' }, hasSecret: true, secretHint: '••••a1b2',
  status, lastTestedAt: null, lastError: null, createdAt: 0, updatedAt: 0,
});
const COMPOSE = { kind: 'web-compose', composeFile: 'docker-compose.yml', devBridge: false };
const PREVIEW = {
  state: 'stopped', url: 'http://10.99.0.10:4173', pinned: false, services: [], adapter: 'web-compose', target: null, targets: [], config: COMPOSE,
  surface: 'web', capabilities: { worktrees: false, multiService: true, stdin: false, httpProxy: true, exec: true, browserInspect: true },
};
const HOST = { version: '3.21.0', updateAvailable: null };
const deployWith = () => document.querySelector<HTMLElement>('[role="combobox"][aria-label="Deploy with"]') as HTMLElement;
const options = () => Array.from(document.querySelectorAll('[role="option"]'));
/** Opens Deploy with and picks the entry whose text starts with `text`. */
const pick = (text: string) => {
  act(() => void deployWith().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  act(() => (options().find((option) => option.textContent?.startsWith(text)) as HTMLElement).click());
};
const openIntegrations = async (target: object, source = 'saved', problem: string | null = null) => {
  const screen = renderSettings(`${SETTINGS}?tab=integrations`);
  await screen.answer('integrations.bindings', bindings(target, source, problem));
  return screen;
};

test('General links house rules to Documents and saves the check command only once changed, says a refused save, and the tabs swap their panels and live in the URL', async () => {
  const screen = renderSettings();
  expect(tabs()).toEqual(['General*', 'Integrations', 'Backups & Engine']);
  expect(document.body.textContent).toContain('Saved');
  expect(document.body.textContent).toContain('Applies to this project only'); // before the host `projects` view names it
  await screen.answer('pipeline.tests', { command: 'npm test', standing: 'failing' });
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
  await screen.answer('pipeline.tests', { command: 'npm run check', standing: 'unknown' });
  expect(region('Checks')?.querySelector('[data-tone]')).toBeNull();
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', command: 'npm run check' }, { op: 'set', command: 'npm run check' }]);
  expect(screen.projects()).toEqual(new Set(['p1']));

  openTab('Integrations');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=integrations`);
  await screen.answer('integrations.bindings', bindings(TAG));
  expect([region('House rules'), region('Deployment'), region('Preview'), region('Events')].map(Boolean)).toEqual([false, true, true, true]);
  openTab('Backups & Engine');
  expect(window.location.hash).toBe(`${SETTINGS}?tab=engine`);
  expect([region('Deployment'), region('Backups'), region('Engine'), region('Remove project')].map(Boolean)).toEqual([false, true, true, true]);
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
  expect(tabs()).toEqual(['General', 'Integrations', 'Backups & Engine*']);
  openTab('General');
  expect(tabs()).toEqual(['General*', 'Integrations', 'Backups & Engine']);
  // Back and Forward only change the hash; jsdom would fire its event on a later task
  const go = (hash: string) => act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
  await go(`${SETTINGS}?tab=engine`);
  expect(tabs()).toEqual(['General', 'Integrations', 'Backups & Engine*']);
  await go(`${SETTINGS}?tab=nope`);
  expect(tabs()).toEqual(['General*', 'Integrations', 'Backups & Engine']);
});

test('Checks accepts the detected command in one click, then runs the saved check inline', async () => {
  const screen = renderSettings();
  await screen.answer('pipeline.tests', { command: null, standing: 'unknown', detectedCommand: 'pnpm run check' });
  const checks = region('Checks') as HTMLElement;
  expect(field('Check command').getAttribute('placeholder')).toBe('pnpm run check');
  expect(checks.textContent).toContain('Found in the repository: pnpm run check');
  expect(button('Run check', checks).disabled).toBe(true); // nothing saved to run yet

  click('Use detected', checks);
  await screen.answer('pipeline.tests', { command: 'pnpm run check', standing: 'unknown', detectedCommand: 'pnpm run check' });
  expect(() => button('Use detected', checks)).toThrow(); // what is saved needs no suggestion

  click('Run check', checks);
  expect(button('Running…', checks).disabled).toBe(true);
  await screen.answer('pipeline.tests', { command: 'pnpm run check', standing: 'passing', detectedCommand: 'pnpm run check' });
  expect(checks.querySelector('[data-tone]')?.textContent).toBe('Passing');
  expect(screen.calls('pipeline.tests')).toEqual([{ op: 'get' }, { op: 'set', command: 'pnpm run check' }, { op: 'run' }]);
});

test('Integrations offers every deployment from the catalog and the connections in one Select, saves a connection binding, each release switch at once and the preview recipe as a config', async () => {
  const screen = await openIntegrations(TAG);
  await screen.answer('release.settings', { settings: { byItself: false, pullRequests: false } });
  await screen.answer('release.pullRequests', { canOpen: false, reason: 'No GitHub remote', open: [] });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me'), connection('ghcr', 'GHCR · ci', 'error')] });
  expect(deployWith().textContent).toBe('Relay · Git Tag');
  act(() => void deployWith().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  expect(Array.from(document.querySelectorAll('[data-slot="select-label"]')).map((label) => label.textContent)).toEqual(['Built-in', 'Connected']);
  expect(options().map((option) => option.textContent)).toEqual([
    'None', 'Relay · Git Tag', 'Relay · Shell Command', 'Local Docker · Local OCI Registry', 'Docker Hub · medocker.io', 'GHCR · cidocker.ioError', 'Manage connections →',
  ]);
  act(() => (options().find((option) => option.textContent?.startsWith('Docker Hub')) as HTMLElement).click());

  const deployment = region('Deployment') as HTMLElement;
  const save = button('Save', deployment);
  expect(save.disabled).toBe(true); // an image is still missing
  type('Image', ' me/app ');
  expect(deployment.textContent).toContain('Pushes docker.io/me/app:<version> and :latest.');
  act(() => save.click());
  const saved = { integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app' };
  await screen.answer('integrations.bindings', bindings(saved));
  expect(screen.calls('integrations.bindings')).toEqual([{ op: 'get' }, { op: 'save', binding: { area: 'deployment', ...saved } }]);
  expect(save.disabled).toBe(true);

  const pulls = button('Merge through pull requests');
  expect(pulls.disabled).toBe(true);
  expect(document.getElementById(pulls.getAttribute('aria-describedby') ?? '')?.textContent).toBe('No GitHub remote');
  click('Release when a milestone finishes');
  await screen.answer('release.settings', { settings: { byItself: true, pullRequests: false } });
  expect(screen.calls('release.settings')).toEqual([{ op: 'get' }, { op: 'set', changes: { byItself: true } }]);

  // Events and Preview name their one integration, honestly badged Built-in.
  for (const area of ['Events', 'Preview']) expect(region(area)?.querySelector('[aria-label$="built-in"]')?.textContent?.endsWith('Built-in'), area).toBe(true);
  expect(document.body.textContent).not.toContain('Always active');
  expect([region('Events'), region('Preview')].map((panel) => panel?.querySelector('[aria-label$="built-in"]')?.getAttribute('aria-label')))
    .toEqual(['Events provider: Relay Internal Events, built-in', 'Preview provider: Local Docker Compose, built-in']);

  await screen.show('preview', PREVIEW);
  expect(field('Run recipe').value).toBe('docker compose -f docker-compose.yml up'); // the saved config, read live as its recipe
  expect(button('Save', region('Preview') as HTMLElement).disabled).toBe(true);
  type('Run recipe', 'npm run dev');
  click('Restart preview on save');
  click('Save', region('Preview') as HTMLElement);
  expect(screen.calls('preview.configure')).toEqual([
    { config: { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', port: 'auto', entry: true }], devBridge: false }, startNew: true },
  ]);

});

// a recipe could state only part of the Compose or service config, so saving one back would drop the rest
test.each([
  ['console', { kind: 'console', name: 'job', command: 'node', args: ['job.js'] }],
  ['web-compose', { ...COMPOSE, devBridge: true }],
  ['web-process', { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev', cwd: 'app' }] }],
])('the Preview panel shows a %s config no recipe can state, and does not make it editable', async (kind, config) => {
  const screen = await openIntegrations(TAG);
  await screen.show('preview', { ...PREVIEW, config });
  const panel = region('Preview') as HTMLElement;
  expect([panel.querySelector('input[aria-label="Run recipe"]'), panel.textContent]).toEqual([null, expect.stringContaining(`Set by Lead as a ${kind} preview`)]);
});

test('Deployment keeps typed build paths across providers, saves a local registry binding trimmed without blank paths, and resets to detected', async () => {
  const screen = await openIntegrations({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'owner/app', context: 'docker' });
  expect([field('Build context').value, field('Build context').getAttribute('placeholder')]).toEqual(['docker', '.']);
  const save = button('Save', region('Deployment') as HTMLElement);
  expect(save.disabled).toBe(true); // nothing changed yet

  pick('Relay · Shell Command');
  expect(field('Build context')).toBeNull();
  type('Release command', 'make ship');
  pick('Local Docker');
  expect(field('Build context').value).toBe('docker'); // switching back keeps what was there
  type('Build context', ' ');
  type('Dockerfile', ' deploy/Dockerfile ');
  act(() => save.click());
  const local = { integrationKey: 'local-docker', registry: 'localhost:5000', image: 'owner/app', dockerfile: 'deploy/Dockerfile' };
  await screen.answer('integrations.bindings', bindings(local));

  click('Reset to detected');
  await screen.answer('integrations.bindings', bindings(TAG, 'detected'));
  expect(screen.calls('integrations.bindings')).toEqual([{ op: 'get' }, { op: 'save', binding: { area: 'deployment', ...local } }, { op: 'reset', area: 'deployment' }]);
  expect(() => button('Reset to detected')).toThrow(); // nothing saved to reset
});

test('Deployment badges a detected target and saves it as it stands', async () => {
  const screen = await openIntegrations({ integrationKey: 'relay', mode: 'command', command: 'make release' }, 'detected');
  const deployment = region('Deployment') as HTMLElement;
  expect(headerOf(deployment)).toBe('DeploymentAuto-detected');
  const save = button('Save', deployment);
  expect(save.disabled).toBe(false);
  act(() => save.click());
  await screen.answer('integrations.bindings', bindings({ integrationKey: 'relay', mode: 'command', command: 'make release' }));
  expect([headerOf(deployment), save.disabled]).toEqual(['Deployment', true]);
});

test('Deployment says what is wrong with a target and keeps Save off until an edit fixes it', async () => {
  await openIntegrations({ integrationKey: 'local-docker', registry: 'ghcr.io', image: 'owner/app', dockerfile: 'Gone' }, 'saved', 'The repository has no file Gone');
  const deployment = region('Deployment') as HTMLElement;
  const save = button('Save', deployment);
  expect(deployment.querySelector('[role="alert"]')?.textContent).toBe('The repository has no file Gone');
  expect(deployment.textContent).toContain('Save is off until the deployment is edited to fix this.');
  expect(save.disabled).toBe(true);
  type('Dockerfile', 'Dockerfile');
  expect([save.disabled, deployment.textContent?.includes('Save is off')]).toEqual([false, false]);
});

test('Deployment warns when its bound connection was removed and asks for another provider', async () => {
  const screen = await openIntegrations({ integrationKey: 'docker-registry', connectionId: 'gone', registry: 'docker.io', image: 'me/app' });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')] });
  const deployment = region('Deployment') as HTMLElement;
  expect(headerOf(deployment)).toBe('DeploymentConnection removed');
  expect(deployment.querySelector('[role="alert"]')?.textContent).toContain('was removed, so releases can’t push');
  expect([deployWith().textContent, deployWith().getAttribute('aria-invalid'), button('Save', deployment).disabled]).toEqual(['Choose a provider…', 'true', true]);
  pick('Docker Hub');
  expect([deployWith().getAttribute('aria-invalid'), field('Image').value, button('Save', deployment).disabled]).toEqual(['false', 'me/app', false]);
});

test('Deploy with Local Docker starts from the host registry, never a connection\'s docker.io, and keeps a saved custom one', async () => {
  const screen = await openIntegrations({ integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app' });
  await screen.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')] });
  // the slow host view, never the 5-second server telemetry
  expect(screen.views().map(({ name }) => name)).toContain('host');
  expect(screen.views().map(({ name }) => name)).not.toContain('server');
  await screen.show('host', { ...HOST, localRegistry: 'reg.lan:5000' });
  pick('Local Docker');
  expect(field('Registry').value).toBe('reg.lan:5000');

  // no host registry named: the built-in default
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  const bare = await openIntegrations({ integrationKey: 'docker-registry', connectionId: 'hub', registry: 'docker.io', image: 'me/app' });
  await bare.show('integrations', { catalog: [], connections: [connection('hub', 'Docker Hub · me')] });
  pick('Local Docker');
  expect(field('Registry').value).toBe('localhost:5000');

  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  const custom = await openIntegrations({ integrationKey: 'local-docker', registry: 'my.reg:5000', image: 'o/a' });
  await custom.show('host', { ...HOST, localRegistry: 'reg.lan:5000' });
  expect(field('Registry').value).toBe('my.reg:5000');
});

test('Manage connections opens Settings → Integrations from this project', async () => {
  const screen = await openIntegrations({ integrationKey: 'docker-registry', connectionId: 'gone', registry: 'docker.io', image: 'me/app' });
  await screen.show('integrations', { catalog: [], connections: [] });
  expect(region('Deployment')?.querySelector('[role="alert"] a')?.getAttribute('href')).toBe('#/settings/integrations?from=p1');
  pick('Manage connections');
  expect(window.location.hash).toBe('#/settings/integrations?from=p1');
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
  await act(() => import('./SystemSettings'));
  expect(['Appearance', 'Lead', 'Notifications', 'Host'].map((title) => region(title) !== null)).toEqual([true, true, true, false]); // the route picks General

  await app.show('projects', { projects: [{ projectId: 'p1', engine: 'cold', summary: { title: 'P', active: 0, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1 } }] });
  await act(async () => {
    window.location.hash = '#/p/p1/settings';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await import('./ProjectSettings');
  });
  expect(region('House rules')).not.toBeNull();
  window.location.hash = '';
});
