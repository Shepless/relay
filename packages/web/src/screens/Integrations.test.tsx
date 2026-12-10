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
    show: (connections: object[]) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'integrations')?.subId, rev: ++rev, view: { name: 'integrations', value: { catalog: INTEGRATION_CATALOG, connections } } }),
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
const listing = { catalog: INTEGRATION_CATALOG, connections: [] };

const find = <T extends Element>(selector: string, scope: ParentNode = document) => scope.querySelector<T>(selector) ?? (() => { throw new Error(`no ${selector}`); })();
const card = (label: string) => find<HTMLElement>(`[data-slot="card"][aria-label="${label}"]`);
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
const names = (list: string) => Array.from(document.querySelectorAll(`ul[aria-label="${list}"] li`)).map((item) => item.textContent);

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('connections show as cards in their state; Available and Built-in render from the catalog; loading, empty and error states each say so', async () => {
  const screen = renderIntegrations();
  expect(find('[role="status"]').textContent).toBe('Loading integrations…');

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
  expect(Array.from(card('Harbor · deploy-bot').querySelectorAll('button')).map((each) => each.textContent)).toEqual(['Add token', 'Remove']);
  expect(names('Available integrations')).toEqual(['DockerPush release images to Docker Hub, GHCR or any private registry.DeploymentAdd']);
  expect(names('Built-in integrations')).toEqual([
    'RelayRoadmap, release tags and events inside Relay itself.DeploymentEvents',
    "Local DockerBuild, preview and push to this server's Docker and local registry.DeploymentPreview",
  ]);
  const logos = (list: string) => Array.from(document.querySelectorAll(`ul[aria-label="${list}"] svg`)).map((svg) => svg.getAttribute('data-integration-logo') ?? svg.getAttribute('viewBox'));
  expect([...logos('Available integrations'), ...logos('Built-in integrations')]).toEqual(['docker', '0 0 100 100', 'docker']); // Relay wears its own mark
  expect(document.body.textContent).toContain('Built-in · No setup needed');
  expect(document.body.textContent).not.toContain('Always active');

  // a card's Test signs in to the saved connection: it waits meanwhile, and a refused call says so
  click('Test', card('Docker Hub · shepless'));
  expect(screen.calls('integrations.connections')).toEqual([{ op: 'test', id: 'hub' }]);
  expect(button('Testing…', card('Docker Hub · shepless')).disabled).toBe(true);
  await screen.fail('integrations.connections', 'server busy');
  expect(find('[role="alert"]').textContent).toBe('Test failed: server busy');

  // with no connections the empty invitation stands in for Available; Built-in stays
  await screen.show([]);
  expect(document.body.textContent).toContain('No connections yet');
  expect(button('Add Docker')).toBeDefined();
  expect(document.querySelector('ul[aria-label="Available integrations"]')).toBeNull();
  expect(names('Built-in integrations')).toHaveLength(2);

  const failed = renderIntegrations();
  failed.drop();
  expect(document.body.textContent).toContain('Couldn’t load integrations');
  expect(button('Try again')).toBeDefined();
});

test('Remove asks first, warning about deploying projects and, when it is the update connection, Relay updates', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('hub', 'Docker Hub · shepless')]);
  click('Remove', card('Docker Hub · shepless'));
  await screen.answer('global.settings.get', { settings: { theme: 'original', highlight: 'tint', notify: true, leadDefault: null, spillWatermarkPercent: 80, updateConnectionId: 'hub' } });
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

test('the modal has exactly host, label, username and token: Add starts on docker.io, tests the draft inline and saves; Edit keeps or clears the saved token', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('harbor', 'Harbor · deploy-bot', { status: 'needs_secret', config: { registry: 'registry.example.com:8443', username: 'deploy-bot', scheme: 'http' }, hasSecret: false, secretHint: null }), connection('hub', 'Docker Hub · shepless')]);

  click('Add integration');
  const labels = () => Array.from((dialog() as HTMLElement).querySelectorAll('label')).map((each) => each.firstChild?.textContent);
  expect(labels()).toEqual(['Registry host', 'Label', 'Username', 'Access token']);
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
  click('Edit', card('Docker Hub · shepless'));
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

test('Add on an Available card opens the picker on it; a passed Test is recorded on the new connection, and a failing follow-up test never blocks the save', async () => {
  const screen = renderIntegrations();
  await screen.show([connection('hub', 'Docker Hub · shepless')]);
  click('Add', find('ul[aria-label="Available integrations"]'));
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
  click('Edit', card('Docker Hub · shepless'));
  click('Test connection');
  await screen.answer('integrations.connections', { ...listing, testResult: { ok: true, status: 200, message: 'Signed in', testedAt: 2 } });
  fill('Username', 'other');
  click('Save');
  await screen.answer('integrations.connections', listing);
  expect(screen.calls('integrations.connections').map((call) => (call as { op: string }).op).slice(-2)).toEqual(['test', 'edit']);
  expect(dialog()).toBeNull();
});
