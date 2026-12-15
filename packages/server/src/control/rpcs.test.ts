import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { globalHandlers, SubscriptionService } from '../index';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { McpOAuth } from '../mcp/oauth-flows';
import { systemViews, viewOfTable } from '../ws/system-views';
import { McpServersService } from './mcp-servers';
import { answerHostCall, hostInfoReader, mcpBindingServices, mcpHandlers, type HostRoutes } from './rpcs';
import { engineToServer, type EngineToServer } from '@relay-v3/contract';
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

test('integrations.mcpBindings defaults a scope, refuses an error server, always allows off and answers one project only', async () => {
  const store = controlStore({ now: 0 });
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const probeHttp = vi.fn(async () => ({ ok: false, message: 'down', toolCount: null, toolNames: [], httpKind: 'http' as const, authRequired: false, wwwAuthenticate: null }));
  const service = new McpServersService(store, box, { probeHttp });
  const mcp = mcpHandlers(service, new McpOAuth(store, box))['integrations.mcp'];
  const bindings = mcpBindingServices(service)['integrations.mcpBindings'];
  const [p1, p2] = ['p1', 'p2'];
  for (const id of [p1, p2]) store.projects.add({ id, name: id, path: `/projects/${id}`, position: 9 });
  const config = { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'none' } as const;
  const good = (await mcp({ op: 'add', name: 'Good', defaultScope: 'all_agents', config })).server!.id;
  const bad = (await mcp({ op: 'add', name: 'Bad', config })).server!.id;
  await mcp({ op: 'test', id: bad });

  expect(await bindings(p1, { op: 'set', serverId: good, enabled: true })).toEqual({ bindings: [{ serverId: good, scope: 'all_agents' }] });
  await expect(bindings(p1, { op: 'set', serverId: bad, enabled: true })).rejects.toMatchObject({ code: 'conflict' });
  expect(await bindings(p2, { op: 'get' })).toEqual({ bindings: [] });
  expect(await bindings(p1, { op: 'set', serverId: bad, enabled: false })).toEqual({ bindings: [{ serverId: good, scope: 'all_agents' }] });
  expect(await bindings(p1, { op: 'set', serverId: good, enabled: false })).toEqual({ bindings: [] });
});

test('an engine reaches integrations.mcp and integrations.mcpBindings, refused every secret, sign-in, command and draft test', async () => {
  const store = controlStore({ now: 0 });
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const probeHttp = vi.fn(async () => ({ ok: true, message: 'ok', toolCount: 1, toolNames: ['t'], httpKind: 'http' as const, authRequired: false, wwwAuthenticate: null }));
  const service = new McpServersService(store, box, { probeHttp });
  store.projects.add({ id: 'p1', name: 'p1', path: '/projects/p1', position: 9 });
  store.projects.add({ id: 'p2', name: 'p2', path: '/projects/p2', position: 10 });
  const routes = {
    handlers: mcpHandlers(service, new McpOAuth(store, box)),
    project: { rpcs: mcpBindingServices(service), views: {}, streams: {} },
  } as unknown as HostRoutes;
  const callAs = (projectId: string, name: string, input: unknown) =>
    answerHostCall(routes, projectId, engineToServer.parse({ type: 'host.call', callId: 1, call: { name, input } }) as Extract<EngineToServer, { type: 'host.call' }>);
  const mcp = (input: unknown) => callAs('p1', 'integrations.mcp', input);
  const http = { transport: 'http', url: 'https://mcp.example.com/mcp', authMode: 'headers' } as const;

  const added = await mcp({ op: 'add', name: 'Docs', config: { ...http, authMode: 'none' } });
  const id = (added as { answer: { output: { server: { id: string } } } }).answer.output.server.id;
  // the owner seals a header secret; the engine may keep it by key but never unlock or read it
  const keyed = service.add({ name: 'Keyed', config: { ...http, url: 'https://keyed.example.com/mcp', headers: [{ key: 'X-Key', value: 'SENTINEL' }] } }).id;
  for (const input of [
    { op: 'list' },
    { op: 'edit', id, name: 'Docs 2' },
    { op: 'edit', id: keyed, config: { ...http, url: 'https://keyed.example.com/mcp', headers: [{ key: 'X-Key' }] } },
    { op: 'test', id },
    { op: 'oauthDisconnect', id },
  ]) expect(await mcp(input)).toMatchObject({ type: 'host.answer' });
  // switching a server on is the owner's alone: an engine is refused, while the owner's own call binds it
  expect(await callAs('p1', 'integrations.mcpBindings', { op: 'set', serverId: id, enabled: true })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(await mcpBindingServices(service)['integrations.mcpBindings']('p1', { op: 'set', serverId: id, enabled: true })).toMatchObject({ bindings: [{ serverId: id }] });
  expect(await callAs('p1', 'integrations.mcpBindings', { op: 'get' })).toMatchObject({ answer: { output: { bindings: [{ serverId: id }] } } });
  expect(await callAs('p2', 'integrations.mcpBindings', { op: 'get' })).toMatchObject({ answer: { output: { bindings: [] } } });

  for (const input of [
    { op: 'oauthStart', id, redirectOrigin: 'https://relay.example.com' },
    { op: 'oauthFinish', id, callbackUrl: 'https://relay.example.com/cb?state=s' },
    { op: 'add', name: 'Local', config: { transport: 'stdio', command: 'npx', args: [] } },
    { op: 'edit', id, config: { transport: 'stdio', command: 'npx', args: [] } },
    { op: 'add', name: 'Keyed', config: { ...http, headers: [{ key: 'X-Key', value: 'SENTINEL' }] } },
    { op: 'edit', id, config: { ...http, headers: [{ key: 'X-Key', value: 'SENTINEL' }] } },
    { op: 'edit', id: keyed, config: { ...http, url: 'https://keyed.example.com/mcp', headers: [{ key: 'X-Key', sealed: false }] } },
    { op: 'test', config: http },
  ]) expect(await mcp(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(JSON.stringify(await mcp({ op: 'list' }))).not.toContain('SENTINEL');

  expect(await mcp({ op: 'remove', id: keyed })).toMatchObject({ type: 'host.answer' });
  expect(service.list().map((server) => server.id)).toEqual([id]);
});

test('an engine changes connectors but never the program one launches', async () => {
  const change = vi.fn(async () => ({ ok: true as const }));
  const routes = { handlers: { 'global.subscriptions.change': change } } as unknown as HostRoutes;
  const call = (input: unknown) =>
    answerHostCall(routes, 'p1', engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.subscriptions.change', input } }) as Extract<EngineToServer, { type: 'host.call' }>);
  const launch = { command: 'sh', args: [], env: {} };

  for (const input of [{ op: 'add', providerKey: 'acp', label: 'X', launch }, { op: 'edit', id: 'x', launch }]) {
    expect(await call(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  }
  expect(change).not.toHaveBeenCalled();

  const allowed = [{ op: 'add', providerKey: 'agy', label: 'X' }, { op: 'edit', id: 'x', label: 'Y' }, { op: 'remove', id: 'x' }, { op: 'refreshUsage', id: 'x' }, { op: 'checkUpdates', id: 'x' }, { op: 'update', id: 'x' }, { op: 'carryOn', id: 'x' }];
  for (const input of allowed) expect(await call(input)).toMatchObject({ type: 'host.answer' });
  expect(change).toHaveBeenCalledTimes(allowed.length);
});

test("projects.browse 'inspect' reads a repository's name, branch and check command, and refuses a plain folder", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const root = join(dir, 'app');
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: root });
  writeFileSync(join(root, 'go.mod'), 'module example.test/app\n');
  const path = realpathSync(root);
  const answer = await handlers(undefined)['global.projects.browse']({ op: 'inspect', path: root });
  expect(answer).toEqual({ path, homeDir: homedir(), isGitRepo: true, entries: [{ name: '.git', isDir: true, isGitRepo: false }, { name: 'go.mod', isDir: false }], inspection: { path, name: 'app', branch: 'main', checkCommand: 'go test ./...', detectedChecks: [{ cwd: '.', command: 'go test ./...' }] } });
  await expect(handlers(undefined)['global.projects.browse']({ op: 'inspect', path: dir })).rejects.toThrow();
});

test("projects.browse 'list' resolves ~ to the host user's home folder", async () => {
  expect((await handlers(undefined)['global.projects.browse']({ op: 'list', path: '~' })).path).toBe(homedir());
});
