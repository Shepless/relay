import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { globalHandlers, SubscriptionService } from '../../src/index';
import { controlStore, fakeEngines, fakeTools } from './fixture';
import { McpOAuth } from '../../src/mcp/oauth-flows';
import { systemViews, viewOfTable } from '../../src/ws/system-views';
import { McpServersService } from '../../src/control/mcp-servers';
import { projectOpsHandlers } from '../../src/control/project-ops';
import { CodedError } from '../../src/ws/project-served';
import { answerHostCall, hostInfoReader, mcpBindingServices, mcpHandlers, serverHandlers, type HostRoutes } from '../../src/control/rpcs';
import { engineToServer, type EngineToServer } from '@relay-v3/contract';
import { SecretBox } from '../../src/control/secret-box';
import { GithubWebhooks } from '../../src/external/github-webhooks';

let dir = '';
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function handlers(projectsDir: string | undefined) {
  const store = controlStore({ now: 0 });
  const engines = fakeEngines([]);
  return globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()), projectsDir });
}

test("projects.add 'clone' refuses without a projects folder and rejects a bad URL", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  await expect(handlers(undefined)['global.projects.add']({ op: 'clone', url: 'https://example.test/o/r.git' })).rejects.toMatchObject({ payload: { reason: 'no_projects_folder' } });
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

test('global.server.status resolves while updater.status() is pending and shares an injected hostInfoReader', async () => {
  let resolveStatus!: (value: { image: string; latestDigest: null; latestVersion: string; updateAvailable: boolean; busy: boolean }) => void;
  const updater = { status: vi.fn(() => new Promise<{ image: string; latestDigest: null; latestVersion: string; updateAvailable: boolean; busy: boolean }>((resolve) => (resolveStatus = resolve))) };
  const onUpdateChanged = vi.fn();
  const hostFacts = async () => ({
    installMode: 'native-direct' as const,
    service: { mode: 'native-direct' as const, installed: false, enabled: false, running: true, unitName: null },
    onboarding: { required: false, dismissedAt: 1, initialPath: null },
    capabilities: {
      gh: { installed: true, state: 'ready' as const, version: '2.0.0', detail: null },
      docker: { installed: true, state: 'ready' as const, version: '27.0.0', daemonRunning: true, composeAvailable: true, viaSidecar: false, detail: null },
    },
  });
  const hostInfo = hostInfoReader({ updater: updater as never, updateAuth: () => undefined, version: '3.0.0', hostFacts }, onUpdateChanged);
  const store = controlStore({ now: 0 });
  const rpc = serverHandlers({
    store,
    engines: { active: () => [], restart: async () => undefined, whileStopped: async (_id, work) => work() },
    updater: updater as never,
    hostInfo,
    updateAuth: () => undefined,
    backups: {} as never,
    home: '/tmp',
    version: '3.0.0',
    hostFacts,
    bootId: 'boot-1',
    now: () => 0,
    announce: () => undefined,
    uptimeMs: () => 10,
    cpu: () => ({ idleMs: 0, totalMs: 10, cores: 2, load1m: 0 }),
    memory: () => ({ totalBytes: 100, freeBytes: 50, rssBytes: 10 }),
    disk: () => ({ freeBytes: 50, totalBytes: 100 }),
    mediaTools: async () => ({ ffmpeg: false, ffprobe: false, transcriber: null }),
    restart: async () => undefined,
  });

  // global.server.status resolves immediately while updater.status() is pending, and a sibling hostInfo() read joins the same call.
  const statusWhilePending = await rpc['global.server.status']({});
  const firstRead = await hostInfo();
  expect(firstRead).toMatchObject({ updateAvailable: null, updateInfo: { checkedAt: null } });
  expect(statusWhilePending).toMatchObject({ updateAvailable: null, updateInfo: { checkedAt: null } });
  expect(updater.status).toHaveBeenCalledTimes(1);
  expect(onUpdateChanged).not.toHaveBeenCalled();

  resolveStatus({ image: 'relay:latest', latestDigest: null, latestVersion: '3.1.0', updateAvailable: true, busy: false });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(onUpdateChanged).toHaveBeenCalledTimes(1);

  const settledStatus = await rpc['global.server.status']({});
  const settledHost = await hostInfo();
  expect(settledStatus.updateAvailable).toBe('3.1.0');
  expect(settledStatus.updateInfo?.checkedAt).toBeTypeOf('number');
  expect(settledStatus.updateInfo?.checkedAt).toBe(settledHost.updateInfo?.checkedAt);
  expect(updater.status).toHaveBeenCalledTimes(2);
});

test('project handlers need only project dependencies, and remove unregisters while the engine is stopped', async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const store = controlStore({ now: 0 });
  const log: string[] = [];
  const rpc = projectOpsHandlers({
    store,
    engines: {
      restart: async () => undefined,
      whileStopped: async (_id, work) => {
        log.push('stopped');
        const result = await work();
        log.push(store.projects.get('p-a') ? 'still registered' : 'unregistered');
        return result;
      },
    },
    backups: {} as never,
    home: dir,
    onProjectRemoved: async () => void log.push('preview removed'),
  });
  const before = store.projects.get('p-a')!;
  expect(await rpc['global.projects.rename']({ projectId: 'p-a', name: '  New name ' })).toEqual({ name: 'New name', previewUrl: null });
  for (const bad of ['   ', 'x'.repeat(81)]) await expect(rpc['global.projects.rename']({ projectId: 'p-a', name: bad })).rejects.toThrow('project name');
  await expect(rpc['global.projects.rename']({ projectId: 'nowhere', name: 'x' })).rejects.toThrow('no longer in Relay');
  expect(store.projects.get('p-a')).toMatchObject({ name: 'New name', path: before.path, summary: { title: 'New name' } });
  await rpc['global.projects.remove']({ projectId: 'p-a', deleteFiles: false });
  expect(log).toEqual(['stopped', 'preview removed', 'unregistered']);
});

test('a project whose files cannot be deleted is still removed from Relay, and the error names only that project\'s folder', async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const store = controlStore({ now: 0 });
  const projectPath = store.projects.get('p-a')!.path;
  // captured from node's `rm` on a folder whose parent is read-only
  const refusal = (path: string) => Object.assign(new Error(`EACCES: permission denied, rmdir '${path}'`), { code: 'EACCES' });
  const removalFor = async (refused: string, deleteFiles: boolean) => {
    const rpc = projectOpsHandlers({
      store, engines: { restart: async () => undefined, whileStopped: (_id, work) => work() }, backups: {} as never, home: dir,
      remove: async (path) => { if (path.startsWith(refused)) throw refusal(path); },
    });
    if (!store.projects.get('p-a')) store.projects.add({ id: 'p-a', name: 'A', path: projectPath, position: 0 });
    return rpc['global.projects.remove']({ projectId: 'p-a', deleteFiles }).catch((e: unknown) => e);
  };
  for (const [refused, folder, deleteFiles] of [
    [join(dir, 'projects', 'p-a'), join(dir, 'projects', 'p-a'), false],
    [join(dir, 'project-icons', 'p-a'), join(dir, 'project-icons'), false],
    [projectPath, projectPath, true],
  ] as const) {
    const error = await removalFor(refused, deleteFiles);
    expect(error).toMatchObject({ payload: { reason: 'project_files_left_behind', params: { folder }, detail: expect.stringContaining('EACCES') } });
    expect((error as Error).message).toContain('removed from Relay');
    expect(store.projects.get('p-a')).toBeUndefined();
  }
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

test("projects.browse 'inspect' reads a repository's name and branch, and refuses a plain folder", async () => {
  dir = mkdtempSync(join(tmpdir(), 'rpcs-'));
  const root = join(dir, 'app');
  execFileSync('git', ['init', '--quiet', '-b', 'main', root]);
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: root });
  writeFileSync(join(root, 'go.mod'), 'module example.test/app\n');
  const path = realpathSync(root);
  const answer = await handlers(undefined)['global.projects.browse']({ op: 'inspect', path: root });
  expect(answer).toMatchObject({ path, homeDir: homedir(), isGitRepo: true, entries: [{ name: '.git', isDir: true, isGitRepo: false }, { name: 'go.mod', isDir: false }], inspection: { path, name: 'app', branch: 'main' } });
  await expect(handlers(undefined)['global.projects.browse']({ op: 'inspect', path: dir })).rejects.toThrow();
});

test("projects.browse 'list' resolves ~ to the host user's home folder", async () => {
  expect((await handlers(undefined)['global.projects.browse']({ op: 'list', path: '~' })).path).toBe(homedir());
});

/** Routes whose only live parts are the registry connections and the `fetch` tag probes use. */
function probeRoutes(resolveRegistryAuth: HostRoutes['integrations']['resolveRegistryAuth'], registryFetch: typeof fetch, releases: Partial<HostRoutes['releases']> = {}): HostRoutes {
  return {
    handlers: {} as HostRoutes['handlers'], project: { rpcs: {}, views: {}, streams: {} }, releases: releases as HostRoutes['releases'], mcp: { resolve: () => Promise.resolve([]) },
    integrations: { resolveRegistryAuth }, registryFetch, githubPulls: {} as HostRoutes['githubPulls'], githubWebhooks: {} as HostRoutes['githubWebhooks'], tokenUsage: {} as HostRoutes['tokenUsage'],
  };
}
const callOf = (name: string, input: unknown) => engineToServer.parse({ type: 'host.call', callId: 1, call: { name, input } }) as Extract<EngineToServer, { type: 'host.call' }>;

test("an engine's host.release.probe answers each tag exists, missing or error, with the named connection's credentials for its own registry", async () => {
  const seen: { url: string; authorization: string | null }[] = [];
  const registryFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/1.0.0')) return new Response(null, { headers: { 'docker-content-digest': 'sha256:abc' } });
    return new Response(null, { status: url.endsWith('/denied') ? 403 : 404 });
  }) as typeof fetch;
  const resolve = vi.fn(() => ({ auth: { username: 'robot', password: 'pw' } }));
  const targets = [{ id: 'primary', image: 'acme/app', tag: '1.0.0' }, { id: 'updater', image: 'acme/updater', tag: '0.9.0' }, { id: 'signer', image: 'acme/signer', tag: 'denied' }];
  const reply = await answerHostCall(probeRoutes(resolve, registryFetch), 'p-a', callOf('host.release.probe', { registry: 'localhost:5000', connectionId: 'conn-1', targets }));

  expect(resolve).toHaveBeenCalledWith('conn-1', 'localhost:5000');
  expect(reply).toMatchObject({
    type: 'host.answer',
    answer: {
      name: 'host.release.probe',
      output: {
        results: [
          { id: 'primary', status: 'exists', digest: 'sha256:abc', error: null },
          { id: 'updater', status: 'missing', digest: null, error: null },
          { id: 'signer', status: 'error', digest: null, error: expect.stringContaining('not allowed') },
        ],
      },
    },
  });
  // an explicit scheme the connection was saved with reaches the probe: `https` is never downgraded to plain HTTP on a private host
  resolve.mockReturnValueOnce({ auth: { username: 'robot', password: 'pw' }, scheme: 'https' } as never);
  seen.length = 0;
  await answerHostCall(probeRoutes(resolve, registryFetch), 'p-a', callOf('host.release.probe', { registry: 'localhost:5000', connectionId: 'conn-1', targets: targets.slice(0, 1) }));
  expect(seen[0]?.url).toBe('https://localhost:5000/v2/acme/app/manifests/1.0.0');
  // with no connection named the registry is probed anonymously, and no credential is resolved
  resolve.mockClear();
  seen.length = 0;
  await answerHostCall(probeRoutes(resolve, registryFetch), 'p-a', callOf('host.release.probe', { registry: 'localhost:5000', targets: targets.slice(0, 1) }));
  expect(resolve).not.toHaveBeenCalled();
  expect(seen.every((request) => request.authorization === null)).toBe(true);
});

test("an engine's host.github.webhook answers for its own project's repository alone, and says off when that project is unwatched", async () => {
  const store = controlStore({ now: 1_000 });
  store.hostAccess.save({ publicUrl: 'https://relay.example.com' });
  store.githubPulls.setProjectRepo('p-a', 'o/mine');
  store.githubPulls.setProjectRepo('p-b', 'o/theirs');
  const run = vi.fn();
  const githubWebhooks = new GithubWebhooks({ store, box: new SecretBox(Buffer.alloc(32, 7), 1, 'github_webhook'), run, now: () => 1_000 });
  const routes = { ...probeRoutes(vi.fn(), fetch), githubWebhooks };
  const statusOf = async (projectId: string, input: unknown) => (await answerHostCall(routes, projectId, callOf('host.github.webhook', input)) as { answer: { output: unknown } }).answer.output;

  expect(await statusOf('p-a', { op: 'get' })).toMatchObject({ repo: 'o/mine', state: 'pending' });
  expect(await statusOf('p-b', { op: 'get' })).toMatchObject({ repo: 'o/theirs' });
  // an engine cannot name a repository: the contract refuses the field outright
  expect(() => callOf('host.github.webhook', { op: 'get', repo: 'o/theirs' })).toThrow('unknown key');
  // an unwatched project has no repository and nothing is asked of GitHub
  store.githubPulls.setProjectRepo('p-a', null);
  expect(await statusOf('p-a', { op: 'get', refresh: true })).toMatchObject({ repo: null, state: 'off', instant: false });
  expect(await statusOf('p-a', { op: 'register' })).toMatchObject({ repo: null, state: 'off' });
  expect(run).not.toHaveBeenCalled();
});

test('an engine may test a saved connection, but never an unsaved config or a token of its own', async () => {
  const connections = vi.fn(async () => ({ ok: true }));
  const routes = { handlers: { 'integrations.connections': connections } } as unknown as HostRoutes;
  const call = (input: unknown) => answerHostCall(routes, 'p-a', callOf('integrations.connections', input));
  expect(await call({ op: 'test', id: 'conn-1' })).toMatchObject({ type: 'host.answer' });
  for (const input of [{ op: 'test', config: { registry: 'evil.example', username: 'me' } }, { op: 'test', id: 'conn-1', secret: 'x' }]) {
    expect(await call(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  }
  expect(connections).toHaveBeenCalledTimes(1);
});

test("host.release.probe refuses a connection saved for another registry before any request, and bounds its targets", async () => {
  const registryFetch = vi.fn();
  const mismatch = vi.fn(() => {
    throw new CodedError('invalid', 'Connection Hub is for docker.io, not localhost:5000');
  });
  const targets = [{ id: 'primary', image: 'acme/app', tag: '1.0.0' }];
  expect(await answerHostCall(probeRoutes(mismatch, registryFetch as unknown as typeof fetch), 'p-a', callOf('host.release.probe', { registry: 'localhost:5000', connectionId: 'hub', targets }))).toMatchObject({
    type: 'host.error', error: { code: 'invalid', message: expect.stringContaining('is for docker.io') },
  });
  expect(registryFetch).not.toHaveBeenCalled();

  const many = Array.from({ length: 18 }, (_, at) => ({ id: `i${at}`, image: 'acme/app', tag: '1.0.0' }));
  for (const bad of [[], many]) expect(() => callOf('host.release.probe', { registry: 'localhost:5000', targets: bad })).toThrow();
});

test('a verify release job is never handed registry credentials, while a build or push of the same image is; every image field is passed on', async () => {
  const startReleaseJob = vi.fn<HostRoutes['releases']['startReleaseJob']>(async () => ({ jobId: 'j1', phase: 'verify' as const, status: 'running' as const, image: 'reg:5000/app:1.2.0', digest: null, outputTail: '', error: null, durationMs: null }));
  const resolve = vi.fn(() => ({ auth: { username: 'robot', password: 'pw' } }));
  const routes = probeRoutes(resolve, fetch, { startReleaseJob });
  const start = {
    op: 'start', idempotencyKey: 'rel-1', registry: 'reg:5000', image: 'app', version: '1.2.0', commitId: 'abc123', connectionId: 'conn-1',
    imageId: 'updater', tags: ['1.2.0'], includeVersionArg: false, target: 'runtime', platforms: ['linux/amd64'], pruneOldTags: false,
  };

  await answerHostCall(routes, 'p-a', callOf('host.release.job', { ...start, phase: 'verify', verifyCommand: './verify.sh {{image}}' }));
  expect(resolve).not.toHaveBeenCalled();
  expect(startReleaseJob.mock.calls[0]?.[1]).toEqual({
    idempotencyKey: 'rel-1', phase: 'verify', registry: 'reg:5000', image: 'app', version: '1.2.0', commitId: 'abc123', imageId: 'updater', tags: ['1.2.0'],
    includeVersionArg: false, target: 'runtime', platforms: ['linux/amd64'], pruneOldTags: false, verifyCommand: './verify.sh {{image}}',
  });

  await answerHostCall(routes, 'p-a', callOf('host.release.job', { ...start, phase: 'push' }));
  expect(resolve).toHaveBeenCalledWith('conn-1', 'reg:5000');
  expect(startReleaseJob.mock.calls[1]?.[1]).toMatchObject({ phase: 'push', auth: { username: 'robot' } });
});

test('Home triage snoozes a listed item and refuses one that is not', async () => {
  const store = controlStore({ now: 0 });
  store.previews.save({ projectId: 'p-a', state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
  const rpc = serverHandlers({ store, now: () => 0 } as unknown as Parameters<typeof serverHandlers>[0]);
  await expect(rpc['global.inbox.triage']({ op: 'unsnooze', kind: 'sign_in', entityId: 'claude', occurrence: '1' })).rejects.toMatchObject({ code: 'conflict' });
  await rpc['global.inbox.triage']({ op: 'snooze', kind: 'preview_down', entityId: 'p-a', occurrence: '900', until: 5_000 });
  expect(store.hostInbox.list()).toMatchObject([{ kind: 'preview_down', entityId: 'p-a', projectId: 'p-a', occurrence: '900', snoozedUntil: 5_000 }]);
});
