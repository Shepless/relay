// @vitest-environment jsdom
import { INTEGRATION_CATALOG, type McpServer } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { SettingsModal } from '../layouts/SettingsModal';
import { useLocation } from '../layouts/nav';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { Integrations } from './Integrations';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

const roots: Root[] = [];

beforeAll(() => {
  // jsdom has no layout: the modal's tab bar only needs the observer to exist.
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

/** The screen inside the real modal, on the hash the app would have, so its tab bar takes the counts and the Add button. */
function InModal() {
  const location = useLocation();
  return <SettingsModal location={location} updateTo={null} render={() => <Integrations />} />;
}

/** The screen on a socket over a fake wire: `show` pushes the `integrations` view, `calls`/`answer`/`fail` follow RPCs, `drop` loses the wire. */
function renderIntegrations(tab?: 'tools', hosted = false) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}>{hosted ? <InModal /> : <Integrations tab={tab} />}</TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  let rev = 0;
  const latest = (name: string) => sent.findLast((message) => message.call?.name === name)?.callId;
  return {
    show: (connections: object[], mcpServers: object[] = []) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'integrations')?.subId, rev: ++rev, view: { name: 'integrations', value: { catalog: INTEGRATION_CATALOG, connections, mcpServers } } }),
    calls: (name: string) => sent.filter((message) => message.call?.name === name).map((message) => message.call?.input),
    answer: (name: string, output: object) => say({ type: 'rpc.answer', callId: latest(name), answer: { name, output } }),
    fail: (name: string, message: string) => say({ type: 'rpc.error', callId: latest(name), error: { code: 'failed', message } }),
    drop: () => act(() => events?.closed()),
  };
}

const connection = (id: string, label: string, extra: object = {}) => ({
  id, integrationKey: 'docker-registry', label, config: { registry: 'docker.io', username: 'shepless' }, hasSecret: true, secretHint: '••••a1b2',
  status: 'connected', lastTestedAt: Date.now() - 240_000, lastError: null, createdAt: 0, updatedAt: 0, ...extra,
});
const listing = { catalog: INTEGRATION_CATALOG, connections: [], mcpServers: [] };

const find = <T extends Element>(selector: string, scope: ParentNode = document) => scope.querySelector<T>(selector) ?? (() => { throw new Error(`no ${selector}`); })();
const card = (label: string) => find<HTMLElement>(`article[aria-label="${label}, container registry"]`);
const mcpCard = (name: string) => find<HTMLElement>(`article[aria-label="${name}, agent tools"]`);
const server = (id: string, extra: Partial<McpServer> = {}): McpServer => ({
  id, name: id, slug: id, transport: 'http', url: `https://mcp.example.com/${id}`, httpKind: 'http', authMode: 'headers', command: null, args: [],
  entries: [{ kind: 'header', key: 'Authorization', hint: '••••9f2a', sealed: true, value: null }], oauth: null, defaultScope: 'lead_and_playbooks',
  status: 'connected', toolCount: 14, toolNames: [], lastTestedAt: Date.now() - 240_000, lastError: null, usedByProjects: 2, createdAt: 0, updatedAt: 0, ...extra,
});
const oauth = (status: 'connected' | 'auth_required' | 'error', lastError: string | null = null) => ({ status, clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError });
const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
/** A catalog entry's button also holds its badge and description, so it is found by the title it starts with. */
const entry = (title: string) => act(() => void (Array.from(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? []).find((each) => each.textContent?.startsWith(title)) ?? (() => { throw new Error(`no entry ${title}`); })()).click());
const addRegistry = () => { click('Add connection'); entry('Docker / OCI registry'); };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) => Array.from(document.querySelectorAll('label')).find((each) => each.textContent?.startsWith(label))?.querySelector('input') as HTMLInputElement;
const fill = (label: string, value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field(label), value);
    field(label).dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Opens a ⋯ menu the way a keyboard does (Radix opens on pointer down or Enter, never on a bare click), and picks its item. */
const pick = async (menu: string, item: string) => {
  act(() => void button(menu).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.startsWith(item));
  if (found === undefined) throw new Error(`no menu item ${item}`);
  await act(async () => found.click());
};

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '#');
});

test('registry cards render in their state; loading, empty and error states each say so', async () => {
  const screen = renderIntegrations();
  expect(find('[role="status"]').textContent).toBe('Loading connections…');
  expect(find('[aria-busy="true"]')).toBeDefined();
  expect(document.querySelector('h1')).toBeNull();

  await screen.show([
    connection('hub', 'Docker Hub · shepless'),
    connection('ghcr', 'GHCR · acme-ci', { status: 'error', config: { registry: 'ghcr.io', username: 'acme-ci' }, lastError: '401 Unauthorized: the token was refused.' }),
    connection('harbor', 'Harbor · deploy-bot', { status: 'needs_secret', hasSecret: false, secretHint: null, lastTestedAt: null }),
    connection('quay', 'Quay · build', { status: 'untested', secretHint: '••••77de', lastTestedAt: null }),
  ]);
  const badge = (label: string) => find('[data-tone]', card(label)).textContent;
  expect(['Docker Hub · shepless', 'GHCR · acme-ci', 'Harbor · deploy-bot', 'Quay · build'].map(badge)).toEqual(['Connected', 'Error', 'Needs token', 'Untested']);
  expect(card('Docker Hub · shepless').textContent).toContain('Docker · docker.io · shepless');
  expect(card('Docker Hub · shepless').textContent).toContain('Container registry');
  expect(card('Docker Hub · shepless').textContent).toContain('Token · ••••a1b2');
  expect(card('Docker Hub · shepless').textContent).toContain('Tested 4m ago');
  expect(card('GHCR · acme-ci').textContent).toContain('401 Unauthorized: the token was refused. · ');
  expect(card('Quay · build').textContent).toContain('Not tested yet');
  expect(Array.from(card('Harbor · deploy-bot').querySelectorAll('button')).map((each) => each.textContent)).toEqual(['', 'Add token']);
  expect(document.body.textContent).not.toContain('Built in');
  expect(Array.from(card('Docker Hub · shepless').querySelectorAll('[data-brand-tile]')).map((tile) => tile.getAttribute('data-brand-tile'))).toEqual(['docker']);

  // a card's Test signs in to the saved connection: it waits meanwhile, and a refused call says so
  click('Test', card('Docker Hub · shepless'));
  expect(screen.calls('integrations.connections')).toEqual([{ op: 'test', id: 'hub' }]);
  expect(button('Testing…', card('Docker Hub · shepless')).disabled).toBe(true);
  await screen.fail('integrations.connections', 'server busy');
  expect(find('[role="alert"]').textContent).toBe('Test failed: server busy');

  await screen.show([]);
  expect(find('.border-dashed').textContent).toContain('No registries yet');
  expect(find('.border-dashed').textContent).toContain('Connect a container registry like Docker Hub or GHCR');
  click('Add connection', find('.border-dashed'));
  expect(dialog()?.textContent).toContain('Docker / OCI registry');
});

test('a failed read says so in an alert with a Retry', async () => {
  const screen = renderIntegrations();
  screen.drop();
  expect(find('[role="alert"]').textContent).toContain('Couldn’t load connections');
  expect(button('Retry')).toBeDefined();
});

test('agent tool cards: capability badge, amber large toolset, auth chips and status; registries stay on their own tab', async () => {
  const screen = renderIntegrations('tools');
  await screen.show([connection('hub', 'Docker Hub · shepless')], [
    server('linear'),
    server('fresh', { status: 'untested', toolCount: null, lastTestedAt: null, entries: [], authMode: 'none' }),
    server('broken', { status: 'error', lastError: 'connection refused' }),
    server('github', { toolCount: 48, usedByProjects: 1 }),
    server('db', { transport: 'stdio', url: null, command: 'pg-mcp', args: ['--ro'], authMode: 'none', entries: [] }),
    server('bare', { authMode: 'headers', entries: [], status: 'untested' }),
    server('mixed', { authMode: 'oauth', oauth: oauth('connected'), entries: [{ kind: 'header', key: 'X-Team', hint: 'core', sealed: false, value: null }] }),
    server('expired', { authMode: 'oauth', entries: [], oauth: oauth('error', 'refresh token revoked'), status: 'connected', lastError: null }),
  ]);
  const text = (name: string) => mcpCard(name).textContent ?? '';
  expect(document.querySelector('article[aria-label$=", container registry"]')).toBeNull();
  expect(text('linear')).toContain('Agent tools · 14 tools');
  expect(text('linear')).toContain('Authorization · ••••9f2a');
  expect(text('linear')).toContain('Used by 2 projects · tested 4m ago');
  expect(text('linear')).not.toContain('Large toolset');
  expect(text('fresh')).toContain('No auth');
  expect(text('fresh')).toContain('not tested yet');
  expect(text('broken')).toContain('connection refused');
  expect(text('github')).toContain('Agent tools · 48 tools');
  expect(text('github')).toContain('Large toolset — keep it on Lead & Playbooks to save context.');
  expect(mcpCard('github').querySelector('.text-warning')).not.toBeNull();
  expect(text('db')).toContain('pg-mcp --ro');
  expect(text('db')).toContain('Spawns per session');
  expect(text('bare')).toContain('Headers');
  expect(text('mixed')).toContain('X-Team · core');
  // a failed OAuth refresh is recorded on `oauth` only; the card still says what went wrong
  expect(find('[data-tone]', mcpCard('expired')).textContent).toBe('Error');
  expect(text('expired')).toContain('refresh token revoked');
  expect(button('Reconnect', mcpCard('expired'))).toBeDefined();
});

test('the empty Agent tools tab says so and offers Add connection', async () => {
  const screen = renderIntegrations('tools');
  await screen.show([connection('hub', 'Docker Hub · shepless')]);
  expect(find('.border-dashed').textContent).toContain('No agent tools yet');
  expect(find('.border-dashed').textContent).toContain('turn it on per project under Pipeline › Agent tools');
  click('Add connection', find('.border-dashed'));
  expect(dialog()?.textContent).toContain('Popular agent tools');
});

test('inside the modal each tab carries its live count and the one Add connection button sits in the tab bar', async () => {
  window.history.replaceState(null, '', '#/home?settings=connections.tools');
  const screen = renderIntegrations(undefined, true);
  await screen.show([connection('hub', 'Docker Hub · shepless'), connection('ghcr', 'GHCR')], [server('linear')]);
  const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
  expect(tabs.map((tab) => tab.textContent)).toEqual(['Registries2', 'Agent tools1']);
  expect(tabs.map((tab) => tab.getAttribute('aria-selected'))).toEqual(['false', 'true']);
  expect(document.querySelectorAll('article[aria-label$=", agent tools"]')).toHaveLength(1);
  const adds = Array.from(document.querySelectorAll('button')).filter((each) => each.textContent?.trim() === 'Add connection');
  expect(adds).toHaveLength(1);
  expect(adds[0]?.closest('[role="tabpanel"]')).toBeNull();
  await screen.show([connection('hub', 'Docker Hub · shepless')], []);
  expect(Array.from(document.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent)).toEqual(['Registries1', 'Agent tools0']);
});

test('MCP Test is reported on its card only, and Sign in opens a tab in the click and points it at the authorization URL', async () => {
  const tab = { location: { href: '' }, close: vi.fn(), closed: false, opener: window as unknown };
  vi.stubGlobal('open', vi.fn(() => tab));
  const screen = renderIntegrations('tools');
  await screen.show([], [server('a'), server('b'), server('notion', { authMode: 'oauth', entries: [], oauth: oauth('auth_required'), status: 'untested' })]);
  click('Test', mcpCard('a'));
  expect(screen.calls('integrations.mcp')).toEqual([{ op: 'test', id: 'a' }]);
  expect(button('Testing…', mcpCard('a')).disabled).toBe(true);
  await screen.fail('integrations.mcp', 'refused');
  expect(find('[role="alert"]', mcpCard('a')).textContent).toBe('Test failed: refused');
  expect(mcpCard('b').querySelector('[role="alert"]')).toBeNull();

  click('Sign in', mcpCard('notion'));
  expect(window.open).toHaveBeenCalledWith('', '_blank');
  expect(tab.opener).toBeNull();
  expect(screen.calls('integrations.mcp').at(-1)).toEqual({ op: 'oauthStart', id: 'notion', redirectOrigin: window.location.origin });
  await screen.answer('integrations.mcp', { servers: [], authorizationUrl: 'https://auth.example.com/authorize?x=1' });
  expect(tab.location.href).toBe('https://auth.example.com/authorize?x=1');

  click('Sign in', mcpCard('notion'));
  await screen.fail('integrations.mcp', 'no metadata');
  expect(tab.close).toHaveBeenCalledOnce();
  expect(find('[role="alert"]', mcpCard('notion')).textContent).toBe('Sign-in failed: no metadata');
});

test('MCP Test reports a failure the server answered but did not record, and stays quiet when the card already shows it', async () => {
  const screen = renderIntegrations('tools');
  await screen.show([], [server('a'), server('b')]);
  const result = { ok: false, message: 'Sign in first', toolCount: null, toolNames: [], httpKind: null, authRequired: true, testedAt: 1 };
  click('Test', mcpCard('a'));
  await screen.answer('integrations.mcp', { servers: [server('a'), server('b')], testResult: result });
  expect(find('[role="alert"]', mcpCard('a')).textContent).toBe('Test failed: Sign in first');
  click('Test', mcpCard('b'));
  await screen.answer('integrations.mcp', { servers: [server('a'), server('b', { status: 'error', lastError: 'Sign in first' })], testResult: result });
  expect(mcpCard('b').querySelector('[role="alert"]')).toBeNull();
});

test('a blocked Sign in tab shows the URL as a link and a paste field that finishes the sign-in', async () => {
  vi.stubGlobal('open', vi.fn(() => null));
  const screen = renderIntegrations('tools');
  await screen.show([], [server('notion', { authMode: 'oauth', entries: [], oauth: oauth('auth_required'), status: 'untested' })]);
  click('Sign in', mcpCard('notion'));
  await screen.answer('integrations.mcp', { servers: [], authorizationUrl: 'https://auth.example.com/authorize' });
  expect(mcpCard('notion').querySelector('a')?.getAttribute('href')).toBe('https://auth.example.com/authorize');
  const input = find<HTMLInputElement>('input', mcpCard('notion'));
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '  http://localhost/cb?code=1 ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Finish', mcpCard('notion'));
  expect(screen.calls('integrations.mcp').at(-1)).toEqual({ op: 'oauthFinish', id: 'notion', callbackUrl: 'http://localhost/cb?code=1' });
});

test('Add connection opens the catalog: Docker / OCI registry opens the registry modal, a preset or Custom opens the MCP form', async () => {
  const screen = renderIntegrations();
  await screen.show([]);
  click('Add connection');
  expect(dialog()?.textContent).toContain('Popular agent tools');
  entry('Docker / OCI registry');
  expect(dialog()?.textContent).not.toContain('Popular agent tools');
  expect(dialog()).not.toBeNull();
  click('Cancel');
  click('Add connection');
  entry('Custom MCP server');
  expect(dialog()?.textContent).toContain('Add MCP server');
});

test('Remove asks first, warning about deploying projects and, when it is the update connection, Relay updates', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('hub', 'Docker Hub · shepless')]);
  await pick('Docker Hub · shepless actions', 'Remove…');
  await screen.answer('global.settings.get', { settings: { theme: 'original', notify: true, leadDefault: null, spillWatermarkPercent: 80, updateConnectionId: 'hub' } });
  expect(dialog()?.textContent).toContain('Remove Docker Hub · shepless?');
  expect(dialog()?.textContent).toContain('Projects that deploy through it can’t push');
  expect(dialog()?.textContent).toContain('Relay updates use it too');

  click('Remove', dialog() as HTMLElement);
  expect(screen.calls('integrations.connections')).toEqual([{ op: 'remove', id: 'hub' }]);
  await screen.fail('integrations.connections', 'gone already');
  expect(find('[role="alert"]', dialog() as HTMLElement).textContent).toBe('Not removed: gone already');
  click('Remove', dialog() as HTMLElement);
  await screen.answer('integrations.connections', listing);
  expect(dialog()).toBeNull();
});

test('the modal has exactly the picker, host, label, username and token: Add starts on docker.io, tests the draft inline and saves; Edit keeps or clears the saved token', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('harbor', 'Harbor · deploy-bot', { status: 'needs_secret', config: { registry: 'registry.example.com:8443', username: 'deploy-bot', scheme: 'http' }, hasSecret: false, secretHint: null }), connection('hub', 'Docker Hub · shepless')]);

  addRegistry();
  const labels = () => Array.from((dialog() as HTMLElement).querySelectorAll('label')).map((each) => each.firstChild?.textContent);
  expect(labels()).toEqual(['Integration', 'Registry host', 'Label', 'Username', 'Access token']);
  expect(dialog()?.querySelector('[role="combobox"]')?.textContent).toBe('Docker'); // the Integration picker, on the only addable one
  expect(dialog()?.textContent).not.toContain('Registry preset');
  expect(field('Registry host').value).toBe('docker.io');
  expect(button('Save').disabled).toBe(true);
  fill('Label', 'Docker Hub · me');
  fill('Username', 'me');
  fill('Access token', 'dckr_pat_1');
  expect(field('Access token').type).toBe('password');
  click('Show token');
  expect(field('Access token').type).toBe('text');

  click('Test connection');
  expect(button('Testing…').disabled).toBe(true);
  expect(find('[role="status"]', dialog() as HTMLElement).textContent).toBe('Contacting docker.io…');
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: false, status: 401, message: '401 Unauthorized: docker.io refused this username and token.', testedAt: 1 } });
  expect(find('[role="alert"]', dialog() as HTMLElement).textContent).toBe('401 Unauthorized: docker.io refused this username and token.');
  // an edit while a test is out drops it: its late answer is about fields that have changed
  click('Test connection');
  fill('Username', 'me2');
  fill('Username', 'me');
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: true, status: 200, message: 'Signed in', testedAt: 2 } });
  expect(dialog()?.textContent).not.toContain('Signed in');
  click('Save');
  expect(screen.calls('integrations.connections')).toEqual([
    { op: 'test', integrationKey: 'docker-registry', config: { registry: 'docker.io', username: 'me' }, secret: 'dckr_pat_1' },
    { op: 'test', integrationKey: 'docker-registry', config: { registry: 'docker.io', username: 'me' }, secret: 'dckr_pat_1' },
    { op: 'add', integrationKey: 'docker-registry', label: 'Docker Hub · me', config: { registry: 'docker.io', username: 'me' }, secret: 'dckr_pat_1' },
  ]);
  await screen.answer('integrations.connections', listing);
  expect(dialog()).toBeNull();

  // a Lead-added row opens on its token; a typed token is saved, and its scheme is kept on test and save
  click('Add token', card('Harbor · deploy-bot'));
  expect(document.activeElement).toBe(field('Access token'));
  fill('Access token', 'harbor-pat');
  click('Test connection');
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'test', id: 'harbor', config: { registry: 'registry.example.com:8443', username: 'deploy-bot', scheme: 'http' }, secret: 'harbor-pat' });
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: true, status: 200, message: 'Signed in', testedAt: 3 } });
  click('Save');
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'edit', id: 'harbor', label: 'Harbor · deploy-bot', config: { registry: 'registry.example.com:8443', username: 'deploy-bot', scheme: 'http' }, secret: 'harbor-pat' });
  await screen.answer('integrations.connections', listing);
  // the passed Test is recorded on the saved connection before the modal closes
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'test', id: 'harbor' });
  expect(dialog()).not.toBeNull();
  await screen.answer('integrations.connections', listing);
  expect(dialog()).toBeNull();

  // a blank token keeps the saved one; Clear token drops it on save
  await pick('Docker Hub · shepless actions', 'Edit');
  expect(field('Access token').placeholder).toBe('Leave blank to keep existing token');
  expect(dialog()?.textContent).toContain('Saved token ••••a1b2');
  click('Test connection');
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'test', id: 'hub', config: { registry: 'docker.io', username: 'shepless' } });
  click('Clear token');
  // typing a token after Clear replaces the saved one rather than clearing it
  fill('Access token', 'new-pat');
  expect(dialog()?.textContent).toContain('Saved token ••••a1b2');
  fill('Access token', '');
  click('Clear token');
  click('Save');
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'edit', id: 'hub', label: 'Docker Hub · shepless', config: { registry: 'docker.io', username: 'shepless' }, secret: null });
  await screen.fail('integrations.connections', 'disk full');
  expect(find('[role="alert"]', dialog() as HTMLElement).textContent).toBe('Not saved: disk full');
});

test('a passed Test is recorded on the new connection, and a failing follow-up test never blocks the save', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('hub', 'Docker Hub · shepless')]);
  addRegistry();
  expect(dialog()?.textContent).toContain('Add integration');
  expect(dialog()?.querySelector('[role="combobox"]')?.textContent).toBe('Docker');

  fill('Label', 'Docker Hub · me');
  fill('Username', 'me');
  fill('Access token', 'dckr_pat_1');
  click('Test connection');
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: true, status: 200, message: 'Signed in', testedAt: 1 } });
  click('Save');
  await screen.answer('integrations.connections', { ...listing, connection: connection('new', 'Docker Hub · me') });
  expect(screen.calls('integrations.connections').at(-1)).toEqual({ op: 'test', id: 'new' });
  await screen.fail('integrations.connections', 'registry unreachable');
  expect(dialog()).toBeNull();

  // an edit after the pass drops it, so a plain save runs no test
  await pick('Docker Hub · shepless actions', 'Edit');
  click('Test connection');
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: true, status: 200, message: 'Signed in', testedAt: 2 } });
  fill('Username', 'other');
  click('Save');
  await screen.answer('integrations.connections', listing);
  expect(screen.calls('integrations.connections').map((call) => (call as { op: string }).op).slice(-2)).toEqual(['test', 'edit']);
  expect(dialog()).toBeNull();
});

test('an MCP card\'s Edit opens the sheet on the stored server and Remove… confirms before removing it', async () => {
  const screen = renderIntegrations('tools');
  await screen.show([], [server('linear')]);
  await pick('linear actions', 'Edit');
  expect(dialog()?.textContent).toContain('Edit MCP server');
  click('Cancel');
  await pick('linear actions', 'Remove…');
  expect(dialog()?.textContent).toContain('Remove linear?');
  expect(dialog()?.textContent).toContain('2 projects use it');
  click('Remove', dialog() as HTMLElement);
  expect(screen.calls('integrations.mcp')).toEqual([{ op: 'remove', id: 'linear' }]);
  await screen.answer('integrations.mcp', { servers: [] });
  expect(dialog()).toBeNull();
});
