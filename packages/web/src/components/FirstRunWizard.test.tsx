// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DEFAULT_VERSION, EMPTY_CAPABILITIES } from '@relay-v3/contract';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { FirstRunWizard } from './FirstRunWizard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  await app.answer('global.projects.browse', { path: '/home/me/dev/my-app', entries: [], inspection: { path: '/home/me/dev/my-app', name: 'my-app', branch: 'main', checkCommand: 'npm run check' } });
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

test('Step 1 lists only the AI CLIs it found and marks none as required', async () => {
  const app = render(null);
  await app.answer('global.host.environment', environment(1));
  const aiRows = lines().filter((row) => /Claude Code|Antigravity|Codex|GitHub Copilot/.test(row));
  expect(aiRows).toHaveLength(2);
  expect(text()).not.toContain('Codex');
  expect(aiRows.join()).not.toContain('Optional');
  expect(text()).not.toContain('Install an AI CLI');
  expect(text()).toContain('Install another AI CLI');
});

test('with no AI CLI found, the installer installs the chosen ones, shows failures and refreshes the list from the answer', async () => {
  const app = render(null);
  await app.answer('global.host.environment', environment(1, null, NONE));
  expect(text()).toContain('Install an AI CLI');
  expect(text()).toContain('Antigravity is installed');
  expect(button('Install selected').disabled).toBe(true);
  act(() => document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[0]?.click());
  act(() => document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.click());
  click('Install selected');
  expect(inputOf(app.calls('global.host.environment').at(-1))).toEqual({ op: 'installCli', clis: ['claude', 'copilot'] });
  expect(text()).toContain('Installing…');
  await app.answer('global.host.environment', environment(2, null, { ...NONE, claude: tool('ready') }, { installResults: [{ cli: 'claude', ok: true, error: null }, { cli: 'copilot', ok: false, error: 'npm exploded' }] }));
  expect(text()).toContain('GitHub Copilot: npm exploded');
  expect(lines().some((row) => row.startsWith('Claude Code'))).toBe(true);
});

test('with an AI CLI found, the installer sits behind the Install another AI CLI toggle', async () => {
  const app = render(null);
  await app.answer('global.host.environment', environment(1));
  click('Install another AI CLI');
  expect(text()).toContain('Install an AI CLI');
  expect(document.body.textContent).toContain('Codex');
});

test('Sign in on a needs-sign-in AI CLI adds its subscription, opens the sheet and re-probes when closed', async () => {
  const app = render(null);
  await app.answer('global.host.environment', environment(1, null, { ...CAPABILITIES, claude: tool('needs_auth') }));
  click('Sign in');
  expect(inputOf(app.calls('global.subscriptions.change')[0])).toEqual({ op: 'add', label: 'Claude Code', providerKey: 'claude' });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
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
