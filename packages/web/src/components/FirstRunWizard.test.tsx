// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { FirstRunWizard } from './FirstRunWizard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined; // the Select scrolls its chosen option into view

type Sent = { readonly callId?: number; readonly subId?: number; readonly view?: { readonly name: string }; readonly call?: { readonly name: string; readonly input: Record<string, unknown> } };
const roots: Root[] = [];

const tool = (state: string, extra: object = {}) => ({ installed: state !== 'missing', state, version: null, detail: null, ...extra });
const CAPABILITIES = {
  claude: tool('ready', { autoAdded: true }),
  codex: tool('missing'),
  agy: tool('ready', { version: '1.0.0' }),
  copilot: tool('missing'),
  git: tool('ready', { version: 'git version 2.47.1' }),
  gh: tool('needs_auth'),
  docker: { ...tool('missing'), daemonRunning: false, composeAvailable: false, viaSidecar: false },
};

const environment = (probedAt: number, dismissedAt: number | null = null, capabilities: object = CAPABILITIES, extra: object = {}) => ({
  probedAt,
  capabilities,
  ...extra,
  installMode: 'native-direct',
  service: { mode: 'native-direct', installed: false, enabled: false, running: true, unitName: null },
  onboarding: { required: false, dismissedAt, initialPath: null },
});

/** The wizard on a socket whose RPC calls the test answers by name. */
function render(initialPath: string | null, dockerInstalled = false) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const onClose = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><FirstRunWizard initialPath={initialPath} projectsDir="/home/me/projects" dockerInstalled={dockerInstalled} onClose={onClose} /></TransportProvider>));
  const calls = (name: string) => sent.filter((message) => message.call?.name === name);
  const answer = (name: string, output: object) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: calls(name).at(-1)?.callId, answer: { name, output } })));
  const integrations = (connections: object[], mcpServers: object[]) =>
    act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'integrations')?.subId, rev: 1, view: { name: 'integrations', value: { catalog: [], connections, mcpServers } } })));
  const subscriptions = (list: object[]) =>
    act(async () => events?.message(JSON.stringify({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'subscriptions')?.subId, rev: 1, view: { name: 'subscriptions', value: { subscriptions: list } } })));
  return { onClose, calls, answer, integrations, subscriptions };
}

const inputOf = (message: Sent | undefined) => message?.call?.input;
const text = () => document.body.textContent ?? '';
const button = (label: string) => {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(label));
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
};
const click = (label: string) => act(() => button(label).click());

afterEach(() => {
  vi.useRealTimers();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

test('walks the three steps: scan with auto-add, debounced folder inspection, then connections and dismissal', async () => {
  vi.useFakeTimers();
  const app = render('~/dev/my-app');
  expect(inputOf(app.calls('global.host.environment')[0])).toEqual({ op: 'probe', refresh: false, autoAdd: true });
  // one Skip setup, in the header, on every step
  expect(Array.from(document.querySelectorAll('button')).filter((each) => each.textContent === 'Skip setup')).toHaveLength(1);
  expect(text()).toContain('Checking this machine');
  await app.answer('global.host.environment', environment(1));
  expect(text()).toContain('3 of 5 ready');
  expect(text()).toContain('1 needs sign-in');
  expect(text()).toContain('Connected · auto-added');
  click('Check again');
  expect(app.calls('global.host.environment')).toHaveLength(2);
  expect(inputOf(app.calls('global.host.environment')[1])).toEqual({ op: 'probe', refresh: true, autoAdd: true });

  await app.answer('global.host.environment', environment(2));
  click('Continue');
  expect(button('Add & continue').disabled).toBe(true);
  expect(app.calls('global.projects.browse')).toHaveLength(0);
  await act(async () => void vi.advanceTimersByTime(300));
  expect(inputOf(app.calls('global.projects.browse')[0])).toEqual({ op: 'inspect', path: '~/dev/my-app' });
  await app.answer('global.projects.browse', { path: '/home/me/dev/my-app', entries: [], inspection: { path: '/home/me/dev/my-app', name: 'my-app', branch: 'main', checkCommand: 'npm run check', detectedChecks: [{ cwd: '.', command: 'npm run check' }] } });
  expect(text()).toContain('Found my-app');
  click('Add & continue');
  expect(inputOf(app.calls('global.projects.add')[0])).toEqual({ op: 'folder', path: '/home/me/dev/my-app' });
  await app.answer('global.projects.add', { projectId: 'p1', said: null });

  expect(text()).toContain('Optional');
  const registry = Array.from(document.querySelectorAll('div')).find((each) => each.textContent?.startsWith('Docker RegistryPush'));
  expect(registry?.querySelector('button')?.disabled).toBe(true);
  click('Open Relay');
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'dismissOnboarding' });
  await app.answer('global.host.environment', environment(3, 3));
  expect(app.onClose).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe('#/p/p1/work');
});

const NONE = { ...CAPABILITIES, claude: tool('missing'), agy: tool('missing') };
const lines = () => Array.from(document.querySelectorAll('[class*="divide-y"] > div')).map((row) => row.textContent ?? '');

const AGENT = { id: 'goose', name: 'Goose', description: '', website: null, launch: { command: 'goose', args: ['acp'], env: {} }, version: '1.0.0', packageName: null, updateKind: 'own' };
const REGISTRY = { presets: [], registry: [AGENT, { ...AGENT, id: 'broken', name: 'Broken', launch: null }], fetchedAt: 1 };
const subscription = (id: string, providerKey: string, label: string, status = 'auth_required') => ({ id, label, providerKey, launch: { command: id, args: [], env: {} }, status, lastError: null, lastProbedAt: null, auth: { signedIn: status === 'ready', account: null, signInCommand: null, authMethods: [], secretHints: [], authFlow: null }, capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [] });
const options = () => Array.from(document.querySelectorAll('[role="option"]')).map((option) => option.textContent);
const openDropdown = () => act(() => void document.querySelector<HTMLElement>('[aria-label="AI CLI to install"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
const pick = (label: string) => act(() => (Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((option) => option.textContent === label) as HTMLElement).click());
/** Step 1 with the scan and the Registry answered. */
async function ready(capabilities: object = CAPABILITIES) {
  const app = render(null);
  await app.answer('global.host.environment', environment(1, null, capabilities));
  await app.answer('global.subscriptions.registry', REGISTRY);
  return app;
}

test('Step 1 lists the AI CLIs it found and one dropdown of every other runnable one', async () => {
  await ready();
  const aiRows = lines().filter((row) => /Claude Code|Antigravity|Codex|GitHub Copilot/.test(row));
  expect(aiRows).toHaveLength(2);
  expect(aiRows.join()).not.toContain('Optional');
  openDropdown();
  expect(options()).toEqual(['GitHub Copilot', 'Codex', 'Goose']);
});

test('Install & connect on a built-in installs it and opens the sign-in sheet only when it needs one', async () => {
  const app = await ready(NONE);
  expect(button('Install & connect').disabled).toBe(true);
  openDropdown();
  pick('Claude Code');
  click('Install & connect');
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'installCli', clis: ['claude'] });
  await app.answer('global.host.environment', environment(2, null, { ...NONE, claude: tool('ready') }, { installResults: [{ cli: 'claude', ok: true, error: null }] }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(lines().some((row) => row.startsWith('Claude Code'))).toBe(true);

  openDropdown();
  pick('Codex');
  click('Install & connect');
  await app.answer('global.host.environment', environment(3, null, { ...NONE, codex: tool('needs_auth') }, { installResults: [{ cli: 'codex', ok: true, error: null }] }));
  expect(inputOf(app.calls('global.subscriptions.change')[0])).toEqual({ op: 'add', label: 'Codex', providerKey: 'codex' });
  await app.subscriptions([subscription('codex', 'codex', 'Codex')]);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Codex');
});

test('a failed install shows its reason inline', async () => {
  const app = await ready(NONE);
  openDropdown();
  pick('GitHub Copilot');
  click('Install & connect');
  await app.answer('global.host.environment', environment(2, null, NONE, { installResults: [{ cli: 'copilot', ok: false, error: 'npm exploded' }] }));
  expect(text()).toContain('GitHub Copilot: npm exploded');
});

test('a Registry agent is added, probed and opens the sign-in sheet when it needs one', async () => {
  const app = await ready();
  openDropdown();
  expect(options()).not.toContain('Broken');
  pick('Goose');
  click('Install & connect');
  expect(inputOf(app.calls('global.subscriptions.change')[0])).toEqual({ op: 'add', id: 'goose', label: 'Goose', providerKey: 'acp', launch: AGENT.launch });
  await app.answer('global.subscriptions.change', { ok: true });
  expect(inputOf(app.calls('global.subscriptions.probe')[0])).toEqual({ id: 'goose' });
  await app.answer('global.subscriptions.probe', { models: [], subscriptions: [subscription('goose', 'acp', 'Goose')] });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('goose');
});

test('an added agent is listed with its own Sign in, and native Antigravity points to its own site', async () => {
  const app = await ready({ ...CAPABILITIES, agy: tool('missing') });
  await app.subscriptions([subscription('goose', 'acp', 'Goose')]);
  expect(lines().some((row) => row.startsWith('Goose') && row.includes('Needs sign-in'))).toBe(true);
  openDropdown();
  pick('Antigravity');
  expect(text()).toContain('Antigravity is installed from its own site');
  expect(document.body.textContent).not.toContain('Install & connect');
  click('Check again');
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'probe', refresh: true, autoAdd: true });
});

test('Sign in on a needs-sign-in AI CLI adds its subscription, opens the sheet and re-probes when closed', async () => {
  const app = render(null);
  await app.answer('global.host.environment', environment(1, null, { ...CAPABILITIES, claude: tool('needs_auth') }));
  click('Sign in');
  expect(inputOf(app.calls('global.subscriptions.change')[0])).toEqual({ op: 'add', label: 'Claude Code', providerKey: 'claude' });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  click('Sign in');
  expect(app.calls('global.subscriptions.change')).toHaveLength(1);
  await app.subscriptions([{ id: 'claude', label: 'Claude Code', providerKey: 'claude', launch: { command: 'claude-acp', args: [], env: {} }, status: 'auth_required', lastError: null, lastProbedAt: null, auth: { signedIn: false, account: null, signInCommand: null, authMethods: [], secretHints: [], authFlow: null }, capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [] }]);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Claude Code');
  click('Close');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'probe', refresh: true, autoAdd: true });
});

test('a folder that is not a repository shows the reason and keeps Add & continue off', async () => {
  vi.useFakeTimers();
  const app = render('~/nowhere');
  click('Continue');
  await act(async () => void vi.advanceTimersByTime(300));
  await app.answer('global.projects.browse', { path: '/home/me/nowhere', entries: [] });
  expect(text()).toContain('No git repository at ~/nowhere.');
  expect(button('Add & continue').disabled).toBe(true);
});

const found = (detectedChecks: object[]) => ({ path: '/home/me/app', entries: [], inspection: { path: '/home/me/app', name: 'app', branch: 'main', checkCommand: null, detectedChecks } });
const check = (cwd: string, command: string) => ({ cwd, command });

test.each([
  ['no checks', [], 'Branch main · no checks detected'],
  ['a root check', [check('.', 'npm run check')], 'Branch main · check npm run check'],
  ['a single subfolder check', [check('game', 'npm run lint')], 'Branch main · check game: npm run lint'],
  ['several checks, space-named folders included', [check('game', 'npm run lint'), check('ticket fetcher', 'npm test')], 'Branch main · 2 checks detected (game: npm run lint, ticket fetcher: npm test)'],
  ['more checks than are named', ['a', 'b', 'c', 'd', 'e'].map((cwd) => check(cwd, 'make test')), 'Branch main · 5 checks detected (a: make test, b: make test, c: make test, +2 more)'],
])('the folder callout summarises %s', async (_label, checks, summary) => {
  vi.useFakeTimers();
  const app = render('~/app');
  click('Continue');
  await act(async () => void vi.advanceTimersByTime(300));
  await app.answer('global.projects.browse', found(checks));
  expect(text()).toContain('Found app');
  expect(text()).toContain(summary);
  expect(button('Add & continue').disabled).toBe(false);
});

test('Browse… opens the folder picker at the projects folder and a picked folder is inspected', async () => {
  vi.useFakeTimers();
  const app = render(null);
  click('Continue');
  expect(document.querySelector('input')?.getAttribute('placeholder')).toBe('/home/me/projects/my-app');
  expect(text()).toContain('Pick an existing git repository on this machine.');
  click('Browse…');
  expect(inputOf(app.calls('global.projects.browse')[0])).toEqual({ op: 'list', path: '/home/me/projects' });
  await app.answer('global.projects.browse', { path: '/home/me/projects', entries: [{ name: 'my-app', isDir: true }] });
  click('my-app');
  click('Use this folder');
  expect((document.querySelector('input') as HTMLInputElement).value).toBe('/home/me/projects/my-app');
  await act(async () => void vi.advanceTimersByTime(300));
  expect(inputOf(app.calls('global.projects.browse').at(-1))).toEqual({ op: 'inspect', path: '/home/me/projects/my-app' });
});

const server = (name: string, url: string, extra: object = {}) => ({
  id: name, name, slug: name, transport: 'http', url, httpKind: 'http', authMode: 'oauth', command: null, args: [], entries: [], oauth: { status: 'connected', clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError: null },
  defaultScope: 'lead_and_playbooks', status: 'connected', toolCount: 3, toolNames: [], lastTestedAt: null, lastError: null, usedByProjects: 0, createdAt: 0, updatedAt: 0, ...extra,
});
const card = (name: string) => Array.from(document.querySelectorAll('div')).find((each) => each.className.includes('rounded-md border') && each.textContent?.includes(name)) as HTMLElement;
const connect = (name: string) => act(() => card(name).querySelector('button')?.click());
const endpoint = () => document.querySelector<HTMLInputElement>('[role="dialog"] input[value^="https://"]')?.value;
const toStep3 = (app: ReturnType<typeof render>) => {
  click('Continue');
  click('Skip this step');
  return app;
};

test('Connect on Jira, GitHub and Cloudflare opens the exact preset sheet over the wizard without dismissing it', () => {
  const app = toStep3(render(null));
  expect(document.querySelector('[aria-label="First-run setup"]')?.parentElement?.className).toContain('z-40');
  for (const [name, url] of [['Jira', 'https://mcp.atlassian.com/v2/mcp'], ['GitHub', 'https://api.githubcopilot.com/mcp/'], ['Cloudflare', 'https://mcp.cloudflare.com/mcp']] as const) {
    connect(name);
    expect(endpoint()).toBe(url);
    click('Cancel');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  }
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  expect(app.calls('global.host.environment').filter((call) => inputOf(call)?.op === 'dismissOnboarding')).toHaveLength(0);
  expect(window.location.hash).toBe('');
});

test('Connect on Docker Registry opens the registry modal over the wizard without dismissing it', () => {
  const app = toStep3(render(null, true));
  connect('Docker Registry');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Registry host');
  expect(document.querySelector('[aria-label="First-run setup"]')).not.toBeNull();
  expect(app.calls('global.host.environment').filter((call) => inputOf(call)?.op === 'dismissOnboarding')).toHaveLength(0);
});

test('Step 3 cards show the live state of saved servers and registries from the integrations view', async () => {
  const app = toStep3(render(null, true));
  expect(text()).not.toContain('Connected');
  await app.integrations(
    [{ id: 'r1', integrationKey: 'docker-registry', label: 'Hub', status: 'untested', config: { registry: 'docker.io' }, hasSecret: false, secretHint: '', lastTestedAt: 0, lastError: '', createdAt: 0, updatedAt: 0 }],
    [
      server('jira', 'https://mcp.atlassian.com/v2/mcp'),
      server('github', 'https://api.githubcopilot.com/mcp', { oauth: { ...server('x', '').oauth, status: 'auth_required' } }),
      server('cloudflare', 'https://mcp.cloudflare.com/mcp', { authMode: 'none', oauth: null, status: 'untested' }),
    ],
  );
  const words = ['Jira', 'GitHub', 'Cloudflare', 'Docker Registry'].map((name) => ['Connected', 'Needs sign-in', 'Added'].find((word) => card(name).textContent?.includes(word)));
  expect(words).toEqual(['Connected', 'Needs sign-in', 'Added', 'Added']);
});

test('a card whose server or registry is already saved reads Configure and reopens it in edit mode', async () => {
  const app = toStep3(render(null, true));
  expect(button('Connect')).toBeDefined();
  await app.integrations(
    [{ id: 'r1', integrationKey: 'docker-registry', label: 'Hub', status: 'untested', config: { registry: 'docker.io' }, hasSecret: false, secretHint: '', lastTestedAt: 0, lastError: '', createdAt: 0, updatedAt: 0 }],
    [server('github', 'https://api.githubcopilot.com/mcp', { authMode: 'headers', oauth: null })],
  );
  expect(card('GitHub').querySelector('button')?.textContent).toBe('Configure');
  expect(card('Jira').querySelector('button')?.textContent).toBe('Connect');
  connect('GitHub');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Edit MCP server');
  click('Cancel');
  expect(card('Docker Registry').querySelector('button')?.textContent).toBe('Configure');
  connect('Docker Registry');
  expect(document.querySelector<HTMLInputElement>('[role="dialog"] input[value="Hub"]')).not.toBeNull();
});
