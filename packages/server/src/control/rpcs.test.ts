import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { globalHandlers, SubscriptionService } from '../index';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { McpOAuth } from '../mcp/oauth-flows';
import { systemViews, viewOfTable } from '../ws/system-views';
import { McpServersService } from './mcp-servers';
import { hostInfoReader, mcpHandlers } from './rpcs';
import { SecretBox } from './secret-box';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function handlers(projectsDir: string | undefined) {
  const store = controlStore({ now: 0 });
  const engines = fakeEngines([]);
  return globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()), projectsDir });
}

test("projects.add 'clone' refuses without a projects folder and rejects a bad URL", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  await expect(handlers(undefined)['global.projects.add']({ op: 'clone', url: 'https://example.test/o/r.git' })).rejects.toThrow('RELAY_PROJECTS_DIR');
  await expect(handlers(dir)['global.projects.add']({ op: 'clone', url: 'file:///tmp/x' })).rejects.toThrow('must start with');
});

test("projects.add 'clone' registers the cloned repository as a project", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const origin = join(dir, 'origin');
  execFileSync('git', ['init', '--quiet', '-b', 'main', origin]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: origin });
  const saved = { ...process.env };
  Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://example.test/o/r.git' });
  try {
    const answer = await handlers(join(dir, 'projects'))['global.projects.add']({ op: 'clone', url: 'https://example.test/o/r.git' });
    expect(answer).toEqual({ projectId: expect.any(String), said: 'Added r' });
  } finally {
    process.env = saved;
  }
});

test('the host view carries projectsDir', async () => {
  const read = hostInfoReader({ updater: { status: async () => null } as never, updateAuth: () => undefined, version: '1', projectsDir: '/p' });
  expect(await read()).toMatchObject({ projectsDir: '/p' });
});

test('integrations.mcp adds, lists masked, tests and removes a server, and the integrations view follows every MCP table', async () => {
  const store = controlStore({ now: 0 });
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const probeHttp = vi.fn(async () => ({ ok: true, message: 'Connected, 1 tools', toolCount: 1, toolNames: ['t'], httpKind: 'http' as const, authRequired: false, wwwAuthenticate: null }));
  const rpc = mcpHandlers(new McpServersService(store, box, { probeHttp }), new McpOAuth(store, box))['integrations.mcp'];
  for (const table of ['mcp_servers', 'mcp_server_secrets', 'mcp_oauth', 'project_mcp_servers']) expect(viewOfTable(table)).toBe('integrations');

  const added = await rpc({ op: 'add', name: 'Docs', config: { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers', headers: [{ key: 'X-Api-Key', value: 'SENTINEL-token' }] } });
  const id = added.server!.id;
  expect(JSON.stringify(await rpc({ op: 'list' }))).not.toContain('SENTINEL');
  expect(systemViews(store, () => 'active')('integrations')).toMatchObject({ value: { mcpServers: [{ id, slug: 'docs' }] } });
  expect((await rpc({ op: 'edit', id, name: 'Docs v2' })).servers).toMatchObject([{ id, name: 'Docs v2' }]);

  expect((await rpc({ op: 'test', id })).testResult).toMatchObject({ ok: true, toolCount: 1 });
  expect((await rpc({ op: 'list' })).servers[0]).toMatchObject({ status: 'connected', toolCount: 1 });

  expect((await rpc({ op: 'remove', id })).servers).toEqual([]);
  await expect(rpc({ op: 'remove', id })).rejects.toThrow('No MCP server');
});
