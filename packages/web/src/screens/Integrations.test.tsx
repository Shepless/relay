// @vitest-environment jsdom
import { INTEGRATION_CATALOG } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { Integrations } from './Integrations';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly type: string; readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };

const roots: Root[] = [];

/** The screen on a socket over a fake wire: `show` pushes the `integrations` view, `calls`/`answer`/`fail` follow RPCs, `drop` loses the wire. */
function renderIntegrations() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><Integrations /></TransportProvider>));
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
const card = (label: string) => find<HTMLElement>(`article[aria-label="${label}"]`);
const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());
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
const section = (title: string) => Array.from(document.querySelectorAll('section')).find((each) => each.querySelector('h2')?.textContent?.startsWith(title)) ?? (() => { throw new Error(`no section ${title}`); })();

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('Built in and Connected render as sections of cards in their state; loading, empty and error states each say so', async () => {
  const screen = renderIntegrations();
  expect(find('[role="status"]').textContent).toBe('Loading integrations…');
  expect(document.body.textContent).toContain('Applies to all projects on this host');

  await screen.show([
    connection('hub', 'Docker Hub · shepless'),
    connection('ghcr', 'GHCR · acme-ci', { status: 'error', config: { registry: 'ghcr.io', username: 'acme-ci' }, lastError: '401 Unauthorized: the token was refused.' }),
    connection('harbor', 'Harbor · deploy-bot', { status: 'needs_secret', hasSecret: false, secretHint: null, lastTestedAt: null }),
    connection('quay', 'Quay · build', { status: 'untested', secretHint: '••••77de', lastTestedAt: null }),
  ]);
  const badge = (label: string) => find('[data-tone]', card(label)).textContent;
  expect(['Docker Hub · shepless', 'GHCR · acme-ci', 'Harbor · deploy-bot', 'Quay · build'].map(badge)).toEqual(['Connected', 'Error', 'Needs token', 'Untested']);
  expect(card('Docker Hub · shepless').textContent).toContain('Docker · docker.io · shepless');
  expect(card('Docker Hub · shepless').textContent).toContain('Token ••••a1b2 · tested 4m ago');
  expect(card('GHCR · acme-ci').textContent).toContain('401 Unauthorized: the token was refused. · ');
  expect(card('Quay · build').textContent).toContain('Token ••••77de · not tested yet');
  expect(Array.from(card('Harbor · deploy-bot').querySelectorAll('button')).map((each) => each.textContent)).toEqual(['', 'Add token']);

  // the sections carry their counts; built-in integrations are always Ready and need no setup
  expect(section('Built in').querySelector('h2')?.textContent).toBe('Built in2No setup needed');
  expect(section('Connected').querySelector('h2')?.textContent).toBe('Connected4');
  expect(Array.from(section('Built in').querySelectorAll('article')).map((each) => each.querySelector('h3')?.textContent)).toEqual(['Relay', 'Local Docker']);
  expect(Array.from(section('Built in').querySelectorAll('[data-tone]')).map((each) => each.textContent)).toEqual(['Ready', 'Ready']);
  const marks = (scope: ParentNode) => Array.from(scope.querySelectorAll('[data-brand-tile]')).map((tile) => tile.getAttribute('data-brand-tile'));
  expect(marks(section('Built in'))).toEqual(['relay', 'docker']); // each wears its real brand mark
  expect(marks(card('Docker Hub · shepless'))).toEqual(['docker']);
  expect(document.body.textContent).not.toContain('Available');

  // a card's Test signs in to the saved connection: it waits meanwhile, and a refused call says so
  click('Test', card('Docker Hub · shepless'));
  expect(screen.calls('integrations.connections')).toEqual([{ op: 'test', id: 'hub' }]);
  expect(button('Testing…', card('Docker Hub · shepless')).disabled).toBe(true);
  await screen.fail('integrations.connections', 'server busy');
  expect(find('[role="alert"]').textContent).toBe('Test failed: server busy');

  // with no connections the Connected section says so; Built in stays
  await screen.show([]);
  expect(section('Connected').textContent).toContain('No connections yet');
  expect(section('Built in').querySelectorAll('article')).toHaveLength(2);

  const failed = renderIntegrations();
  failed.drop();
  expect(document.body.textContent).toContain('Couldn’t load integrations');
  expect(button('Try again')).toBeDefined();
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

  click('Add integration');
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
  click('Add integration');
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

test('the MCP servers section sits below Connected, counts the host\'s servers and removes one through the shared confirm', async () => {
  const screen = renderIntegrations();
  await screen.show([], [{
    id: 'linear', name: 'Linear', slug: 'linear', transport: 'http', url: 'https://mcp.linear.app/sse', httpKind: 'sse', authMode: 'headers', command: null, args: [],
    entries: [], oauth: null, defaultScope: 'lead_and_playbooks', status: 'connected', toolCount: 14, toolNames: [], lastTestedAt: null, lastError: null, usedByProjects: 2, createdAt: 0, updatedAt: 0,
  }]);
  expect(Array.from(document.querySelectorAll('section h2')).map((each) => each.textContent?.slice(0, 11))).toEqual(['Built in2No', 'Connected0', 'MCP servers']);
  expect(section('MCP servers').querySelector('h2')?.textContent).toContain('1');
  await pick('Linear actions', 'Remove…');
  expect(dialog()?.textContent).toContain('Remove Linear?');
  click('Remove', dialog() as HTMLElement);
  expect(screen.calls('integrations.mcp')).toEqual([{ op: 'remove', id: 'linear' }]);
});
