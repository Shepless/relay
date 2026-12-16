// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { ProjectMcpPanel } from './ProjectMcpPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly subId?: string; readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown }; readonly view?: { readonly name: string } };
const roots: Root[] = [];

function render() {
  const sent: Sent[] = [];
  let events: { opened(): void; message(text: string): void } | undefined;
  const socket = new RelaySocket((handlers) => ((events = handlers), { send: (text) => void sent.push(JSON.parse(text) as Sent), close: () => undefined }), {
    frames: { request: () => 1, cancel: () => undefined },
    timer: () => () => undefined,
  });
  act(() => events?.opened());
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><ProjectMcpPanel projectId="p1" /></TransportProvider>));
  const say = (message: object) => act(async () => events?.message(JSON.stringify(message)));
  const named = (name: string) => sent.filter((message) => message.call?.name === name);
  return {
    calls: () => named('integrations.mcpBindings').map((message) => message.call?.input),
    answer: (bindings: object[], call = -1) => say({ type: 'rpc.answer', callId: named('integrations.mcpBindings').at(call)?.callId, answer: { name: 'integrations.mcpBindings', output: { bindings } } }),
    fail: (message: string) => say({ type: 'rpc.error', callId: named('integrations.mcpBindings').at(-1)?.callId, error: { code: 'failed', message } }),
    servers: (mcpServers: object[]) => say({ type: 'view.patch', subId: sent.find((message) => message.view?.name === 'integrations')?.subId, rev: 1, view: { name: 'integrations', value: { catalog: [], connections: [], mcpServers } } }),
  };
}

const server = (id: string, extra: object = {}) => ({
  id, name: id, slug: id, transport: 'http', url: 'https://x.test', httpKind: 'http', authMode: 'none', command: null, args: [], entries: [], oauth: null,
  defaultScope: 'lead_and_playbooks', status: 'connected', toolCount: 3, toolNames: [], lastTestedAt: null, lastError: null, usedByProjects: 0, createdAt: 0, updatedAt: 0, ...extra,
});
const toggle = (name: string) => document.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="Enable ${name} for this project"]`) as HTMLButtonElement;
const scopes = (name: string) => Array.from(document.querySelectorAll(`[aria-label="${name} role scope"] [data-state="on"]`)).map((each) => each.textContent);
const scopeDisabled = (name: string) => Array.from(document.querySelectorAll<HTMLButtonElement>(`[aria-label="${name} role scope"] button`)).map((each) => each.disabled);
const alert = () => document.querySelector('[role="alert"]')?.textContent;

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('servers start off with a count; switching on sends enabled, shows the default scope, and a failed set rolls back with an inline error', async () => {
  const screen = render();
  await screen.servers([server('linear', { defaultScope: 'all_agents' }), server('pg', { transport: 'stdio' })]);
  await screen.answer([{ serverId: 'pg', scope: 'lead_and_playbooks' }]);
  expect(document.querySelector('header')?.textContent).toContain('1 of 2 on');
  expect([toggle('linear').getAttribute('aria-checked'), scopes('linear')]).toEqual(['false', []]);

  act(() => toggle('linear').click());
  expect(screen.calls().at(-1)).toEqual({ op: 'set', serverId: 'linear', enabled: true });
  expect([toggle('linear').getAttribute('aria-checked'), scopes('linear')]).toEqual(['true', ['All agents']]);
  await screen.fail('host down');
  expect([toggle('linear').getAttribute('aria-checked'), scopes('linear'), alert(), toggle('pg').getAttribute('aria-checked')]).toEqual(['false', [], 'Not saved: host down', 'true']);

  act(() => toggle('linear').click());
  await screen.answer([{ serverId: 'pg', scope: 'lead_and_playbooks' }, { serverId: 'linear', scope: 'all_agents' }]);
  expect([document.querySelector('header')?.textContent, alert()]).toEqual(['4Agent ToolsConnections whose tools this project’s agents may call. Off by default.2 of 2 onManage connections', undefined]);
});

test('a sign-in-required server is switched off and says where to sign in', async () => {
  const screen = render();
  await screen.servers([server('sentry', { status: 'untested', authMode: 'oauth', oauth: { status: 'auth_required', clientId: null, clientRegistration: null, hasClientSecret: false, scope: null, expiresAt: null, lastError: null } })]);
  await screen.answer([]);
  expect([toggle('sentry').disabled, document.body.textContent?.includes('Sign in under Connections first')]).toEqual([true, true]);
});

test('a scope change is sent for an enabled server; a server that cannot attach may only be switched off', async () => {
  const screen = render();
  await screen.servers([server('pg'), server('sentry', { status: 'error' }), server('gone', { status: 'error' })]);
  await screen.answer([{ serverId: 'pg', scope: 'lead_and_playbooks' }, { serverId: 'gone', scope: 'all_agents' }]);
  act(() => (document.querySelectorAll(`[aria-label="pg role scope"] button`)[1] as HTMLButtonElement).click());
  expect(screen.calls().at(-1)).toEqual({ op: 'set', serverId: 'pg', enabled: true, scope: 'all_agents' });
  expect([scopeDisabled('pg'), scopeDisabled('gone')]).toEqual([[true, true], [true, true]]);
  expect(toggle('sentry').disabled).toBe(true);
  expect(Array.from(document.querySelectorAll('input')).some((input) => input.placeholder.length > 0)).toBe(false); // no per-tool instruction box
  expect(document.body.textContent).not.toContain('Events');
  expect(document.body.textContent).toContain('Fix its connection first');
  expect([toggle('gone').disabled, toggle('gone').getAttribute('aria-checked')]).toEqual([false, 'true']);
});

test('an older answer for one server does not undo another server\'s newer change', async () => {
  const screen = render();
  await screen.servers([server('a'), server('b')]);
  await screen.answer([]);
  act(() => toggle('a').click());
  act(() => toggle('b').click());
  await screen.answer([{ serverId: 'a', scope: 'lead_and_playbooks' }, { serverId: 'b', scope: 'lead_and_playbooks' }]);
  await screen.answer([{ serverId: 'a', scope: 'lead_and_playbooks' }], -2);
  expect([toggle('a').getAttribute('aria-checked'), toggle('b').getAttribute('aria-checked')]).toEqual(['true', 'true']);
});

test('no servers says where to add them', async () => {
  const screen = render();
  await screen.servers([]);
  await screen.answer([]);
  window.location.hash = '#/p/p1/settings?tab=pipeline';
  expect(document.body.textContent).toContain('Add connections with tools in System Settings → Connections to enable them for this project.');
  act(() => (Array.from(document.querySelectorAll('button')).find((each) => each.textContent === 'Open Connections') as HTMLButtonElement).click());
  expect(window.location.hash).toBe('#/p/p1/settings?tab=pipeline&settings=connections.tools');
});
