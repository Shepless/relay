// @vitest-environment jsdom
import type { McpServer } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { MCP_PRESETS } from './mcp-presets';
import { McpServerSheet } from './McpServerSheet';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Sent = { readonly callId?: number; readonly call?: { readonly name: string; readonly input: unknown } };
const roots: Root[] = [];

function render(server: McpServer | null, extra: { preset?: (typeof MCP_PRESETS)[number]; onBack?: () => void } = {}) {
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
  act(() => root.render(<TransportProvider socket={socket}><McpServerSheet server={server} {...extra} onClose={onClose} /></TransportProvider>));
  return {
    onClose,
    calls: () => sent.flatMap((message) => (message.call?.name === 'integrations.mcp' ? [message.call.input] : [])),
    answer: (output: object) => act(async () => events?.message(JSON.stringify({ type: 'rpc.answer', callId: sent.at(-1)?.callId, answer: { name: 'integrations.mcp', output } }))),
    fail: (message: string) => act(async () => events?.message(JSON.stringify({ type: 'rpc.error', callId: sent.at(-1)?.callId, error: { code: 'failed', message } }))),
  };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const button = (text: string) => {
  const found = Array.from(dialog().querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.trim().startsWith(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
};
const click = (text: string) => act(() => button(text).click());
const type = (input: HTMLInputElement | undefined | null, value: string) => {
  if (!input) throw new Error('no input');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const inputByLabel = (label: string) => Array.from(dialog().querySelectorAll<HTMLElement>('label')).find((each) => each.textContent?.includes(label))?.querySelector('input');
const inputByAria = (label: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

const stored = (extra: Partial<McpServer> = {}): McpServer => ({
  id: 'linear', name: 'Linear', slug: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp', httpKind: 'http', authMode: 'headers', command: null, args: [],
  entries: [{ kind: 'header', key: 'Authorization', hint: '••••9f2a', sealed: true, value: null }], oauth: null, defaultScope: 'lead_and_playbooks',
  status: 'connected', toolCount: 14, toolNames: [], lastTestedAt: null, lastError: null, usedByProjects: 0, createdAt: 0, updatedAt: 0, ...extra,
});

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('Save stays disabled until the name and URL are valid, with the problem and slug shown live', () => {
  render(null);
  expect(button('Save').disabled).toBe(true);
  type(inputByLabel('Name'), 'relay-x');
  expect(dialog().textContent).toContain('reserved');
  type(inputByLabel('Name'), 'My Server');
  expect(dialog().textContent).toContain('my-server__*');
  type(inputByLabel('Endpoint URL'), 'http://example.com/mcp');
  expect(button('Save').disabled).toBe(true);
  type(inputByLabel('Endpoint URL'), 'https://example.com/mcp');
  expect(button('Save').disabled).toBe(false);
});

test('Add sends the draft config; the footer buttons fill the width', async () => {
  const sheet = render(null);
  expect(Array.from(dialog().querySelectorAll('footer button')).every((each) => each.className.includes('w-full'))).toBe(true);
  type(inputByLabel('Name'), 'Linear');
  type(inputByLabel('Endpoint URL'), 'https://mcp.linear.app/mcp');
  click('Headers');
  click('Add header');
  type(inputByAria('Headers name'), 'Authorization');
  type(inputByAria('Headers value'), 'Bearer x');
  click('Save');
  expect(sheet.calls()).toEqual([{ op: 'add', name: 'Linear', defaultScope: 'lead_and_playbooks', config: { transport: 'http', url: 'https://mcp.linear.app/mcp', authMode: 'headers', headers: [{ key: 'Authorization', value: 'Bearer x', sealed: true }] } }]);
  await sheet.answer({ servers: [], server: stored() });
  expect(sheet.onClose).toHaveBeenCalledOnce();
});

test('editing keeps the transport locked and omits an untouched sealed value until Replace', async () => {
  const sheet = render(stored());
  expect(button('Local command').disabled).toBe(true);
  expect(dialog().textContent).toContain('••••9f2a');
  click('Save');
  expect(sheet.calls().at(-1)).toMatchObject({ op: 'edit', id: 'linear', config: { headers: [{ key: 'Authorization' }] } });
  expect(JSON.stringify(sheet.calls().at(-1))).not.toContain('value');
  await sheet.answer({ servers: [] });
  click('Replace');
  type(inputByAria('Headers value'), 'new-secret');
  click('Save');
  expect(sheet.calls().at(-1)).toMatchObject({ config: { headers: [{ key: 'Authorization', value: 'new-secret', sealed: true }] } });
});

test('a local command splits quoted arguments and shows the npx callout', () => {
  const sheet = render(null);
  click('Local command');
  expect(dialog().textContent).toContain('npx');
  type(inputByLabel('Name'), 'Sentry');
  type(inputByLabel('Command'), 'npx');
  type(inputByLabel('Arguments'), "a 'b c' d");
  click('Save');
  expect(sheet.calls()).toEqual([{ op: 'add', name: 'Sentry', defaultScope: 'lead_and_playbooks', config: { transport: 'stdio', command: 'npx', args: ['a', 'b c', 'd'], env: [] } }]);
});

test('Test connection lists tool names, and a 401 on a server that can sign in suggests OAuth', async () => {
  const sheet = render(null);
  type(inputByLabel('Endpoint URL'), 'https://mcp.linear.app/mcp');
  click('Test connection');
  expect(sheet.calls()).toEqual([{ op: 'test', config: { transport: 'http', url: 'https://mcp.linear.app/mcp', authMode: 'none', headers: [] } }]);
  await sheet.answer({ servers: [], testResult: { ok: true, message: 'ok', toolCount: 2, toolNames: ['list_issues', 'get_issue'], httpKind: 'http', authRequired: false, testedAt: 1 } });
  expect(dialog().textContent).toContain('Connected · 2 tools discovered');
  click('Show tool names');
  expect(dialog().textContent).toContain('list_issues get_issue');
  click('Test connection');
  await sheet.answer({ servers: [], testResult: { ok: false, message: '401 Unauthorized', toolCount: null, toolNames: [], httpKind: null, authRequired: true, testedAt: 2 } });
  expect(dialog().textContent).toContain('This server offers OAuth sign-in');
  click('Switch to OAuth');
  expect(button('Save & sign in')).toBeDefined();
});

test('Save & sign in opens the sign-in page for the saved server', async () => {
  const tab = { opener: {}, closed: false, close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const sheet = render(null);
  type(inputByLabel('Name'), 'Notion');
  type(inputByLabel('Endpoint URL'), 'https://mcp.notion.com/mcp');
  click('OAuth');
  click('Save & sign in');
  await sheet.answer({ servers: [], server: stored({ id: 'notion', authMode: 'oauth' }) });
  expect(sheet.calls().at(-1)).toMatchObject({ op: 'oauthStart', id: 'notion' });
  await sheet.answer({ servers: [], authorizationUrl: 'https://auth.example/authorize' });
  expect(tab.location.href).toBe('https://auth.example/authorize');
  expect(tab.opener).toBeNull();
  expect(sheet.onClose).toHaveBeenCalledOnce();
});

test('a failed Save & sign in closes the blank tab while it is still attached', async () => {
  const opener = {};
  const tab = { opener, closed: false, close: vi.fn(), location: { href: '' } };
  vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const sheet = render(null);
  type(inputByLabel('Name'), 'Notion');
  type(inputByLabel('Endpoint URL'), 'https://mcp.notion.com/mcp');
  click('OAuth');
  click('Save & sign in');
  await sheet.answer({ servers: [], server: stored({ id: 'notion', authMode: 'oauth' }) });
  await sheet.fail('no registration endpoint');
  expect(tab.close).toHaveBeenCalledOnce();
  expect(tab.opener).toBe(opener);
  expect(tab.location.href).toBe('');
  expect(dialog().textContent).toContain('no registration endpoint');
});

test('the GitHub preset starts on Headers with a sealed Authorization row and the token hint', () => {
  const github = MCP_PRESETS.find((preset) => preset.id === 'github') as (typeof MCP_PRESETS)[number];
  const sheet = render(null, { preset: github });
  expect(dialog().textContent).toContain('Bearer ghp_');
  expect(inputByAria('Headers name')?.value).toBe('Authorization');
  expect(inputByAria('Headers value')?.type).toBe('password');
  type(inputByAria('Headers value'), 'Bearer ghp_abc');
  click('Save');
  expect(sheet.calls()).toEqual([{ op: 'add', name: 'GitHub', defaultScope: 'lead_and_playbooks', config: { transport: 'http', url: 'https://api.githubcopilot.com/mcp/', authMode: 'headers', headers: [{ key: 'Authorization', value: 'Bearer ghp_abc', sealed: true }] } }]);
});

test('a preset pre-fills every field, shows the callout and back arrow, and stays editable', async () => {
  const onBack = vi.fn();
  const jira = MCP_PRESETS[0] as (typeof MCP_PRESETS)[number];
  const sheet = render(null, { preset: jira, onBack });
  expect(dialog().textContent).toContain('Pre-filled from the Jira / Atlassian preset');
  expect(inputByLabel('Name')?.value).toBe('Jira');
  expect(inputByLabel('Endpoint URL')?.value).toBe('https://mcp.atlassian.com/v2/mcp');
  click('Back to catalog');
  expect(onBack).toHaveBeenCalledOnce();
  type(inputByLabel('Name'), 'Jira Work');
  click('Save');
  expect(sheet.calls()).toEqual([{ op: 'add', name: 'Jira Work', defaultScope: 'lead_and_playbooks', config: { transport: 'http', url: 'https://mcp.atlassian.com/v2/mcp', authMode: 'oauth', headers: [] } }]);
  await sheet.answer({ servers: [] });
});
