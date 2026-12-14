// @vitest-environment jsdom
import type { McpServer } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { McpServersSection } from './McpServersSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };

/** The section on a socket over a fake wire; `answer`/`fail` settle the latest RPC of a name. */
function render(servers: readonly McpServer[] | null, extra: { onAdd?: () => void; onEdit?: (server: McpServer) => void } = {}) {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void; closed(): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><McpServersSection servers={servers} {...extra} /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const latest = () => sent.at(-1)?.callId;
  return {
    calls: () => sent.flatMap((message) => (message.call?.name === 'integrations.mcp' ? [message.call.input] : [])),
    answer: (output: object) => say({ type: 'rpc.answer', callId: latest(), answer: { name: 'integrations.mcp', output } }),
    fail: (message: string) => say({ type: 'rpc.error', callId: latest(), error: { code: 'failed', message } }),
  };
}

const server = (id: string, extra: Partial<McpServer> = {}): McpServer => ({
  id, name: id, slug: id, transport: 'http', url: `https://mcp.example.com/${id}`, httpKind: 'http', authMode: 'headers', command: null, args: [],
  entries: [{ kind: 'header', key: 'Authorization', hint: '••••9f2a', sealed: true, value: null }], oauth: null, defaultScope: 'lead_and_playbooks',
  status: 'connected', toolCount: 14, toolNames: [], lastTestedAt: Date.now() - 240_000, lastError: null, usedByProjects: 2, createdAt: 0, updatedAt: 0, ...extra,
});
const oauth = (status: 'connected' | 'auth_required' | 'error', lastError: string | null = null) => ({ status, clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError });

const card = (name: string) => document.querySelector<HTMLElement>(`article[aria-label="${name} MCP server"]`) ?? (() => { throw new Error(`no card ${name}`); })();
const button = (text: string, scope: ParentNode = document) => {
  const found = Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim() === text || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string, scope?: ParentNode) => act(() => button(text, scope).click());

afterEach(() => {
  vi.unstubAllGlobals();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('loading shows skeletons, and no servers shows the empty state with Add', () => {
  const added = vi.fn();
  render(null);
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  render([], { onAdd: added });
  expect(document.body.textContent).toContain('No MCP servers yet');
  click('Add MCP server');
  expect(added).toHaveBeenCalledOnce();
});

test('each card shows its transport, status, tools, auth chip and footer; ≥ 25 tools warns in amber', () => {
  render([
    server('linear'),
    server('fresh', { status: 'untested', toolCount: null, lastTestedAt: null, entries: [], authMode: 'none' }),
    server('broken', { status: 'error', lastError: 'connection refused' }),
    server('notion', { authMode: 'oauth', entries: [], oauth: oauth('auth_required'), status: 'untested' }),
    server('github', { toolCount: 48, usedByProjects: 1 }),
    server('db', { transport: 'stdio', url: null, command: 'pg-mcp', args: ['--ro'], authMode: 'none', entries: [{ kind: 'env', key: 'DATABASE_URL', hint: '••••41c0', sealed: true, value: null }] }),
    server('bare', { authMode: 'headers', entries: [], status: 'untested' }),
    server('mixed', { authMode: 'oauth', oauth: oauth('connected'), entries: [{ kind: 'header', key: 'X-Team', hint: 'core', sealed: false, value: null }] }),
    server('expired', { authMode: 'oauth', entries: [], oauth: oauth('error', 'refresh token revoked'), status: 'connected', lastError: null }),
  ]);
  const text = (name: string) => card(name).textContent ?? '';
  const badge = (name: string) => card(name).querySelector('[data-tone]')?.textContent;
  expect(['linear', 'fresh', 'broken', 'notion', 'github', 'db'].map(badge)).toEqual(['Connected', 'Not tested', 'Error', 'Sign-in needed', 'Connected', 'Connected']);
  expect(text('linear')).toContain('HTTP');
  expect(text('linear')).toContain('14 tools');
  expect(text('linear')).toContain('Authorization · ••••9f2a');
  expect(text('linear')).toContain('Used by 2 projects · tested 4m ago');
  expect(text('fresh')).toContain('No auth');
  expect(text('fresh')).toContain('not tested yet');
  expect(text('broken')).toContain('connection refused');
  expect(text('notion')).toContain('OAuth');
  expect(text('github')).toContain('48 tools');
  expect(text('github')).toContain('Large toolset — keep on Lead & Playbooks only to save context.');
  expect(text('github')).toContain('Used by 1 project ·');
  expect(text('linear')).not.toContain('Large toolset');
  expect(card('github').querySelector('.text-warning')).not.toBeNull();
  expect(text('db')).toContain('Command');
  expect(text('db')).toContain('pg-mcp --ro');
  expect(text('db')).toContain('Spawns per session');
  expect(text('bare')).toContain('Headers');
  expect(text('bare')).not.toContain('No auth');
  expect(text('mixed')).toContain('OAuth');
  expect(text('mixed')).toContain('X-Team · core');
  // a failed OAuth refresh is recorded on `oauth` only; the card still says what went wrong
  expect(badge('expired')).toBe('Error');
  expect(text('expired')).toContain('refresh token revoked');
  expect(text('expired')).not.toContain('Used by');
  expect(button('Reconnect', card('expired'))).toBeDefined();
});

test('Test spins and disables while pending, and a refused call is reported on that card only', async () => {
  const screen = render([server('a'), server('b')]);
  click('Test', card('a'));
  expect(screen.calls()).toEqual([{ op: 'test', id: 'a' }]);
  expect(button('Testing…', card('a')).disabled).toBe(true);
  expect(button('Test', card('b')).disabled).toBe(false);
  await screen.fail('refused');
  expect(card('a').querySelector('[role="alert"]')?.textContent).toBe('Test failed: refused');
  expect(card('b').querySelector('[role="alert"]')).toBeNull();
  expect(button('Test', card('a')).disabled).toBe(false);
});

test('Test reports a failure the server answered but did not record, and stays quiet when the card already shows it', async () => {
  const screen = render([server('a'), server('b')]);
  const result = { ok: false, message: 'Sign in first', toolCount: null, toolNames: [], httpKind: null, authRequired: true, testedAt: 1 };
  click('Test', card('a'));
  await screen.answer({ servers: [server('a'), server('b')], testResult: result });
  expect(card('a').querySelector('[role="alert"]')?.textContent).toBe('Test failed: Sign in first');
  click('Test', card('b'));
  await screen.answer({ servers: [server('a'), server('b', { status: 'error', lastError: 'Sign in first' })], testResult: result });
  expect(card('b').querySelector('[role="alert"]')).toBeNull();
});

test('Sign in opens a tab in the click and points it at the authorization URL; a failure closes it and says why', async () => {
  const tab = { location: { href: '' }, close: vi.fn(), closed: false, opener: window as unknown };
  vi.stubGlobal('open', vi.fn(() => tab));
  const screen = render([server('notion', { authMode: 'oauth', entries: [], oauth: oauth('auth_required'), status: 'untested' })]);
  click('Sign in');
  expect(window.open).toHaveBeenCalledWith('', '_blank');
  expect(tab.opener).toBeNull();
  expect(screen.calls()).toEqual([{ op: 'oauthStart', id: 'notion', redirectOrigin: window.location.origin }]);
  await screen.answer({ servers: [], authorizationUrl: 'https://auth.example.com/authorize?x=1' });
  expect(tab.location.href).toBe('https://auth.example.com/authorize?x=1');

  click('Sign in');
  await screen.fail('no metadata');
  expect(tab.close).toHaveBeenCalledOnce();
  expect(card('notion').querySelector('[role="alert"]')?.textContent).toBe('Sign-in failed: no metadata');
});

test('a blocked tab shows the URL as a link and a paste field that finishes the sign-in; an errored OAuth server offers Reconnect', async () => {
  vi.stubGlobal('open', vi.fn(() => null));
  const screen = render([server('notion', { authMode: 'oauth', entries: [], oauth: oauth('auth_required'), status: 'untested' }), server('old', { authMode: 'oauth', entries: [], oauth: oauth('error'), status: 'error', lastError: 'refresh failed' })]);
  expect(button('Reconnect', card('old'))).toBeDefined();
  click('Sign in');
  await screen.answer({ servers: [], authorizationUrl: 'https://auth.example.com/authorize' });
  expect(card('notion').querySelector('a')?.getAttribute('href')).toBe('https://auth.example.com/authorize');
  const input = card('notion').querySelector('input') as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '  http://localhost/cb?code=1 ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  click('Finish', card('notion'));
  expect(screen.calls().at(-1)).toEqual({ op: 'oauthFinish', id: 'notion', callbackUrl: 'http://localhost/cb?code=1' });
});

test('Edit raises the callback and Remove… opens a confirm that removes the server', async () => {
  const edited = vi.fn();
  const linear = server('linear');
  const screen = render([linear], { onEdit: edited });
  const open = (item: string) => {
    act(() => void button('linear actions').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    const found = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((each) => each.textContent?.startsWith(item));
    return act(async () => found?.click());
  };
  await open('Edit');
  expect(edited).toHaveBeenCalledWith(linear);
  await open('Remove…');
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
  expect(dialog.textContent).toContain('Remove linear?');
  expect(dialog.textContent).toContain('2 projects use it');
  click('Remove', dialog);
  expect(screen.calls()).toEqual([{ op: 'remove', id: 'linear' }]);
  await screen.answer({ servers: [] });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
