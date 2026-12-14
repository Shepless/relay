import { afterEach, expect, test, vi } from 'vitest';
import type { McpRoleScope, ResolvedMcpServer } from '@relay-v3/contract';
import { externalMcp } from './external-mcp';

afterEach(() => vi.restoreAllMocks());

const descriptor = (id: string, scope: McpRoleScope) => ({ id, slug: id, scope });
const http = (id: string, token = 't'): ResolvedMcpServer => ({ transport: 'http', id, slug: id, url: 'https://x.test/mcp', headers: [{ name: 'Authorization', value: token }] });

function setup(enabled: ReturnType<typeof descriptor>[], resolve = vi.fn(async (ids: readonly string[]) => ids.map((id) => http(id)))) {
  return { resolve, mcp: externalMcp({ enabled: () => enabled, resolve, timeoutMs: 50 }) };
}

test('nothing applicable to the kind answers empty without calling the host', async () => {
  const { mcp, resolve } = setup([descriptor('a', 'lead_and_playbooks')]);
  expect(await mcp.for('chat')).toEqual({ servers: [], fingerprint: '' });
  expect(resolve).not.toHaveBeenCalled();
});

test('lead_and_playbooks resolves for lead and playbook only; all_agents for every kind', async () => {
  const { mcp, resolve } = setup([descriptor('a', 'lead_and_playbooks'), descriptor('b', 'all_agents')]);
  const ids = async (kind: 'lead' | 'chat' | 'playbook' | 'delivery') => (await mcp.for(kind)).servers.map((server) => server.id);
  expect(await ids('lead')).toEqual(['a', 'b']);
  expect(await ids('playbook')).toEqual(['a', 'b']);
  expect(await ids('chat')).toEqual(['b']);
  expect(await ids('delivery')).toEqual(['b']);
  expect(resolve).toHaveBeenCalledTimes(4);
});

test('a rejected resolve answers empty and logs a line without the error text', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { mcp } = setup([descriptor('a', 'all_agents')], vi.fn(async () => Promise.reject(new Error('Bearer SECRET'))));
  expect(await mcp.for('lead')).toEqual({ servers: [], fingerprint: '' });
  expect(log).toHaveBeenCalledTimes(1);
  expect(String(log.mock.calls[0]?.[0])).not.toContain('SECRET');
});

test('a timed-out resolve answers empty and leaves no timer running', async () => {
  vi.useFakeTimers();
  try {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { mcp } = setup([descriptor('a', 'all_agents')], vi.fn(() => new Promise<never>(() => undefined)));
    const answer = mcp.for('lead');
    await vi.advanceTimersByTimeAsync(50);
    expect(await answer).toEqual({ servers: [], fingerprint: '' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('timed out'));
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('the fingerprint changes with a header value and is stable across entry order', async () => {
  const enabled = [descriptor('a', 'all_agents'), descriptor('b', 'all_agents')];
  const answer = (servers: ResolvedMcpServer[]) => externalMcp({ enabled: () => enabled, resolve: async () => servers }).for('lead');
  const base = (await answer([http('a'), http('b')])).fingerprint;
  expect((await answer([http('b'), http('a')])).fingerprint).toBe(base);
  expect((await answer([http('a', 'rotated'), http('b')])).fingerprint).not.toBe(base);
});
