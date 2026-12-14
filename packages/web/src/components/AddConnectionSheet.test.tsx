// @vitest-environment jsdom
import type { McpServer } from '@relay-v3/contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { TransportProvider } from '../transport/react';
import { RelaySocket } from '../transport/ws';
import { AddConnectionSheet } from './AddConnectionSheet';
import { MCP_PRESETS, presetAddedCount } from './mcp-presets';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const server = (url: string): McpServer => ({
  id: url, name: 'x', slug: 'x', transport: 'http', url, httpKind: 'http', authMode: 'oauth', command: null, args: [], entries: [], oauth: null, defaultScope: 'lead_and_playbooks',
  status: 'connected', toolCount: 0, toolNames: [], lastTestedAt: null, lastError: null, usedByProjects: 0, createdAt: 0, updatedAt: 0,
});

function render(servers: readonly McpServer[]) {
  const socket = new RelaySocket(() => ({ send: () => undefined, close: () => undefined }), { frames: { request: () => 1, cancel: () => undefined }, timer: () => () => undefined });
  const onDockerRegistry = vi.fn();
  const onClose = vi.fn();
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  act(() => root.render(<TransportProvider socket={socket}><AddConnectionSheet servers={servers} onDockerRegistry={onDockerRegistry} onClose={onClose} /></TransportProvider>));
  return { onDockerRegistry, onClose };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]') as HTMLElement;
const click = (text: string) => {
  const found = Array.from(dialog().querySelectorAll<HTMLButtonElement>('button')).find((each) => each.textContent?.includes(text) || each.getAttribute('aria-label') === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  act(() => found.click());
};

afterEach(() => {
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
});

test('the presets are the six verified endpoints; only GitHub signs in with a token header', () => {
  expect(MCP_PRESETS.map((preset) => [preset.name, preset.url])).toEqual([
    ['Jira / Atlassian', 'https://mcp.atlassian.com/v2/mcp'],
    ['GitHub', 'https://api.githubcopilot.com/mcp/'],
    ['Linear', 'https://mcp.linear.app/mcp'],
    ['Cloudflare', 'https://mcp.cloudflare.com/mcp'],
    ['Sentry', 'https://mcp.sentry.dev/mcp'],
    ['Notion', 'https://mcp.notion.com/mcp'],
  ]);
  expect(MCP_PRESETS.map((preset) => [preset.id, preset.authMode])).toEqual([['jira', 'oauth'], ['github', 'headers'], ['linear', 'oauth'], ['cloudflare', 'oauth'], ['sentry', 'oauth'], ['notion', 'oauth']]);
  expect(MCP_PRESETS[1]?.defaultHeaders).toEqual([{ key: 'Authorization', secret: true }]);
  expect(MCP_PRESETS.every((preset) => preset.defaultScope === 'lead_and_playbooks')).toBe(true);
  expect(presetAddedCount(MCP_PRESETS[1] as (typeof MCP_PRESETS)[number], [server('https://api.githubcopilot.com/mcp'), server('https://other')])).toBe(1);
});

test('the catalog shows its three groups and "N added" only for matching servers', () => {
  render([server('https://mcp.linear.app/mcp'), server('https://mcp.linear.app/mcp/')]);
  const text = dialog().textContent ?? '';
  for (const heading of ['Pipelines & registries', 'Popular agent tools', 'Custom', 'Docker / OCI registry', 'Custom MCP server']) expect(text).toContain(heading);
  expect(text).toContain('2 added');
  expect(text.match(/added/g)).toHaveLength(1);
});

test('a preset opens the pre-filled form and the back arrow returns to the catalog', () => {
  render([]);
  click('Notion');
  expect(dialog().textContent).toContain('Pre-filled from the Notion preset');
  expect((dialog().querySelector('input[type="url"]') as HTMLInputElement).value).toBe('https://mcp.notion.com/mcp');
  click('Back to catalog');
  expect(dialog().textContent).toContain('Popular agent tools');
});

test('Custom MCP server opens a blank form; Docker registry calls back', () => {
  const sheet = render([]);
  click('Custom MCP server');
  expect(dialog().textContent).toContain('Add MCP server');
  expect(dialog().textContent).not.toContain('Pre-filled');
  act(() => roots.splice(0).forEach((root) => root.unmount()));
  document.body.innerHTML = '';
  const second = render([]);
  click('Docker / OCI registry');
  expect(second.onDockerRegistry).toHaveBeenCalledOnce();
  expect(sheet.onDockerRegistry).not.toHaveBeenCalled();
});
