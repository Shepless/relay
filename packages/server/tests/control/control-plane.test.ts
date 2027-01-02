import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { engineToServer, serverToEngine, WORKER_PATHS, type EngineToServer, type RunId, type ServerToEngine, type Subscription } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { expect, onTestFinished, test, vi } from 'vitest';
import { EngineSupervisor, globalHandlers, LeaseArbiter, SubscriptionService, type EngineChild, type ProviderTools } from '../../src/index';
import { openStoreOrExit } from '../../src/main';
import type { RunCommand } from '../../src/updater/commands';
import { AuthFlowManager } from '../../src/control/auth-flows';
import { pushMcp } from '../../src/control/engines';
import { controlStore, fakeEngines, fakeTools, probeAnswer, testGovernor } from './fixture';
import { HostInbox } from '../../src/control/host-inbox';
import { IntegrationsService } from '../../src/control/integrations';
import { McpServersService } from '../../src/control/mcp-servers';
import { resolveForProject } from '../../src/mcp/resolve';
import { answerHostCall, hostAccessHandlers, hostEnvironmentHandlers, integrationHandlers, serverHandlers, type HostRoutes } from '../../src/control/rpcs';
import { createWorkerControl } from '../../src/control/workers';
import { SecretBox } from '../../src/control/secret-box';
import { pushSnapshots } from '../../src/supervisor/ipc-bridge';
import { CodedError } from '../../src/ws/project-served';
import { ProjectBackups, UpdaterClient, type UpdateSource } from '../../src/control/server-ops';
import { chmodSync, copyFileSync, readdirSync } from 'node:fs';
import { afterEach, describe } from 'vitest';
import { bootRecover, engineEnv } from '../../src/main';
import { HostProbe, probeEnvOf, type HostProbeDeps } from '../../src/control/host-probe';
import { McpOAuth } from '../../src/mcp/oauth-flows';
import { mcpBindingServices, mcpHandlers } from '../../src/control/rpcs';
import { GithubWebhooks } from '../../src/external/github-webhooks';
import { backupHostRules } from '../../src/control/standards-backup';
import { LocalDockerReleases } from '../../src/control/local-docker-releases';
import type { DockerEndpointSource } from '../../src/control/docker-endpoint';
import { NativeSelfUpdater, type NativeSelfUpdaterDeps } from '../../src/control/native-updater';
import { layoutOf } from '../../src/cli/runtime';
import { relayHome, scratch } from '../updater/fixture';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/** What a probe recorded for `subscription`, to change one part of. */
const probeRecordOf = (subscription: Subscription) => ({
  status: subscription.status, lastError: null, auth: subscription.auth, capabilities: subscription.capabilities, options: subscription.options, versionCurrent: null,
});

function plane(active: string[], tools = fakeTools(), now: () => number = () => 1_000) {
  const store = controlStore({ now: 1_000 });
  const engines = fakeEngines(active);
  const subscriptions = new SubscriptionService(store, engines, tools, now);
  return { store, engines, tools, subscriptions, rpc: globalHandlers({ store, engines, subscriptions }) };
}

/** Release jobs, for a test that never starts one. */
const notReleases = {
  startReleaseJob: () => Promise.reject(new Error('no release job here')),
  pollReleaseJob: () => Promise.reject(new Error('no release job here')),
  cancelReleaseJob: () => Promise.reject(new Error('no release job here')),
};
/** Registry connections, for a test whose release jobs name none. */
const noIntegrations = {
  resolveRegistryAuth: (): never => {
    throw new Error('no registry connection here');
  },
};

/** MCP servers, for a test whose engine resolves none. */
const noMcp = { resolve: () => Promise.resolve([]) };
const noPulls = {} as HostRoutes['githubPulls'];
const noWebhooks = {} as HostRoutes['githubWebhooks'];
const noUsage = {} as HostRoutes['tokenUsage'];

const sentTypes = (engines: ReturnType<typeof fakeEngines>) => engines.sent.map(([projectId, message]) => [projectId, message.type]);

/**
 * The host's own operations over a real supervisor whose engines are stand-ins: each spawn is recorded, says it is
 * ready at once, and exits when it is sent `lifecycle.drain`. `p-a`'s data lives in a scratch Relay home, and each of its
 * engines records the notes its database held when it started.
 */
function host(localRegistry?: string) {
  const store = controlStore({ now: 1_000 });
  const home = mkdtempSync(join(tmpdir(), 'relay-host-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const hooks = { exited: (): void => undefined };
  const spawned: { projectId: string; sent: ServerToEngine[]; saw: unknown[] }[] = [];
  const spawn = (project: { id: string }): EngineChild => {
    const engine = { projectId: project.id, sent: [] as ServerToEngine[], saw: project.id === 'p-a' ? notes() : [] };
    spawned.push(engine);
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      kill: () => child.emit('exit', 1, null),
      send: (message: ServerToEngine) => {
        engine.sent.push(message);
        if (message.type === 'lifecycle.drain') queueMicrotask(() => (child.emit('exit', 0, null), hooks.exited()));
        return true;
      },
    });
    queueMicrotask(() => child.emit('message', { type: 'lifecycle.ready', version: '3.0.0' }));
    return child as unknown as EngineChild;
  };
  const leases = new LeaseArbiter(store, {
    governor: testGovernor().governor, ttlMs: 60_000, send: () => undefined, now: () => 0,
  });
  const supervisor = new EngineSupervisor({ store, leases, spawn, route: () => undefined, catalog: () => [], subscriptions: () => [] });
  const updater = {
    status: vi.fn<(source?: UpdateSource, options?: { readonly fresh?: boolean }) => Promise<null>>(async () => null), backup: vi.fn(async () => undefined), dockerPrune: vi.fn(async () => undefined),
    apply: vi.fn<(source?: UpdateSource) => Promise<undefined>>(async () => undefined),
    assertCanApply: vi.fn(),
  };
  const updateAuth = vi.fn((): UpdateSource | undefined => undefined);
  const restart = vi.fn(async () => undefined);
  const announce = vi.fn();
  const onUpdateChecked = vi.fn();
  const onProjectRemoved = vi.fn(async () => undefined);
  const cpu = { idleMs: 300, totalMs: 400, cores: 4, load1m: 1.5 };
  const mediaTools = vi.fn(async () => ({ ffmpeg: true, ffprobe: true, transcriber: 'whisper-cli' as string | null }));
  const rpc = serverHandlers({
    store, engines: supervisor, updater, updateAuth, backups: new ProjectBackups({ home, now: () => Date.UTC(2026, 11, 7) }), home,
    version: '3.0.0', bootId: 'boot-1', now: () => 1234, announce, uptimeMs: () => 42, restart, cpu: () => cpu,
    memory: () => ({ totalBytes: 16e9, freeBytes: 4e9, rssBytes: 2e8 }), disk: () => ({ freeBytes: 7, totalBytes: 10 }),
    mediaTools, governor: () => leases.status(), localRegistry, onUpdateChecked, onProjectRemoved,
  });
  const dataDir = join(home, 'projects', 'p-a');
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'project.db'));
  db.exec("CREATE TABLE notes (text TEXT) STRICT; INSERT INTO notes VALUES ('before')");
  db.close();
  const notes = () => {
    const live = new DatabaseSync(join(dataDir, 'project.db'), { readOnly: true });
    try {
      return live.prepare('SELECT text FROM notes').all().map((row) => row['text']);
    } finally {
      live.close();
    }
  };
  return { store, home, dataDir, hooks, spawned, supervisor, updater, updateAuth, restart, announce, onUpdateChecked, onProjectRemoved, rpc, notes, cpu, leases };
}

test('bootRecover purges stale concurrency_leases and wakes only projects with active, queued, or release-ready work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-boot-'));
  dirs.push(dir);
  const { conn, store } = openGlobalStore(join(dir, 'global.db'), () => 1_000);
  try {
    store.projects.add({ id: 'p-active', name: 'Active', path: '/a', position: 1 });
    store.projects.add({ id: 'p-queued', name: 'Queued', path: '/q', position: 2 });
    store.projects.add({ id: 'p-release', name: 'Release', path: '/r', position: 3 });
    store.projects.add({ id: 'p-idle', name: 'Idle', path: '/i', position: 4 });
    store.projects.setSummary('p-active', { title: 'Active', active: 1, queued: 0, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-queued', { title: 'Queued', active: 0, queued: 2, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-release', { title: 'Release', active: 0, queued: 0, releaseReady: 1, updatedAt: 1_000 });
    store.projects.setSummary('p-idle', { title: 'Idle', active: 0, queued: 0, releaseReady: 0, updatedAt: 1_000 });

    // Seed stale leases from a prior crashed server instance.
    store.leases.acquire({ scope: 'agent', holder: 'agent:stale', projectId: 'p-active', capacity: 4, ttlMs: 120_000 });
    store.leases.acquire({ scope: 'test', holder: 'test:stale', projectId: 'p-queued', capacity: 2, ttlMs: 120_000 });
    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 2 });

    const wake = vi.fn<(id: string) => Promise<void>>(() => Promise.resolve());
    const woken = bootRecover(store, { wake });

    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 0 });
    expect(woken).toEqual(['p-active', 'p-queued', 'p-release']);
    expect(wake.mock.calls.map(([id]) => id)).toEqual(['p-active', 'p-queued', 'p-release']);
  } finally {
    conn.db.close();
  }
});

test("neither a forked engine nor a probed tool ever holds the server's secrets", () => {
  const vars = {
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_TOKEN: 'secret-1', UPDATER_TOKEN: 'secret-2', relay_docker_token: 'secret-3', DOCKER_TOKEN: 'secret-4', RELAY_UPDATER_URL: 'http://127.0.0.1:4179',
    RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team', UNSET: undefined,
  };
  const env = engineEnv(vars);
  expect(env).toEqual({
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_URL: 'http://127.0.0.1:4179', RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team',
  });
  expect(Object.values(env)).not.toContain('secret-1');
  expect(Object.values(env)).not.toContain('secret-2');
  expect(Object.values(env)).not.toContain('secret-3');
  expect(Object.values(env)).not.toContain('secret-4');
  // the server's own environment is read, never changed
  expect(vars.RELAY_UPDATER_TOKEN).toBe('secret-1');
  const probed = { PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', DOCKER_HOST: 'd', DOCKER_CONTEXT: 'c', RELAY_ACCESS_TOKEN: 's', NODE_OPTIONS: 'x' };
  expect(probeEnvOf(probed)).toEqual({ PATH: '/bin', HOME: '/h', USER: 'u', TMPDIR: '/t', DOCKER_HOST: 'd', DOCKER_CONTEXT: 'c' });
});

test('startup retires the old rules once, seeds missing workflows around the owner\'s quick, and keeps both files on a collision or link', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-seed-'));
  try {
    const dbPath = join(home, 'global.db');
    const source = join(home, 'rules.md');
    const backup = join(home, 'rules.md.bak');
    const first = await openStoreOrExit(dbPath, home);
    expect(existsSync(backup)).toBe(false);
    expect(first.store.workflows.list().map(({ workflow }) => workflow.slug)).toContain('quick');
    // an older host: no Quick task, but the owner's own workflow of that name
    first.conn.db.prepare("DELETE FROM workflows WHERE slug IN ('quick', 'docs')").run();
    const research = first.store.workflows.list().find(({ workflow }) => workflow.slug === 'research')!.workflow;
    first.store.workflows.save({ ...research, slug: 'quick', title: 'Mine' });
    first.conn.db.prepare("UPDATE workflows SET built_in = 0 WHERE slug = 'quick'").run();
    first.conn.db.close();

    writeFileSync(source, 'Final host rules');
    const { store, conn } = await openStoreOrExit(dbPath, home);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(backup, 'utf8')).toBe('Final host rules');
    const saved = lstatSync(backup);
    expect(saved.mode & 0o777).toBe(0o600);
    const titles = Object.fromEntries(store.workflows.list().map(({ workflow }) => [workflow.slug, workflow.title]));
    expect(titles).toMatchObject({ docs: 'Documentation', quick: 'Mine' });
    const engines = fakeEngines([]);
    const rpc = globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()) });
    await expect(rpc['global.workflows.change']({ op: 'reset', slug: 'quick' })).rejects.toThrow('not built in');
    conn.db.close();

    const restarted = await openStoreOrExit(dbPath, home);
    restarted.conn.db.close();
    expect(lstatSync(backup)).toMatchObject({ ino: saved.ino, ctimeMs: saved.ctimeMs });
    // different rules beside an existing backup, or a link in their place, are kept as they are; the error names paths, never contents
    writeFileSync(source, 'Other private rules', { mode: 0o600 });
    const refused = expect(backupHostRules(home)).rejects;
    await refused.toThrow(backup);
    await refused.not.toThrow(/Other private|Final host/);
    expect([readFileSync(source, 'utf8'), readFileSync(backup, 'utf8')]).toEqual(['Other private rules', 'Final host rules']);
    rmSync(source);
    symlinkSync(backup, source);
    await expect(backupHostRules(home)).rejects.toThrow(backup);
    expect(lstatSync(source).isSymbolicLink()).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('boot settles crashed probes; the catalog is read from global.db; a failed probe keeps its models but makes them unavailable', async () => {
  const { store, subscriptions, tools } = plane([]);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude' });
  await subscriptions.probe('claude');
  store.subscriptions.setStatus('claude', 'probing');

  const restarted = new SubscriptionService(store, fakeEngines([]), fakeTools());
  expect(store.subscriptions.get('claude')!.status).toBe('ready');
  expect(restarted.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: true }]);

  tools.probe.mockRejectedValueOnce(new Error('claude-agent-acp: no ACP answer within 30000 ms'));
  await subscriptions.probe('claude', true);
  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'error', lastError: expect.stringContaining('no ACP answer'), models: [{ id: 'opus' }] });
  expect(subscriptions.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: false }]);
});

/** Tools whose `/usage` reads each wait for `finish` (a `null` percent answers signed out); everything else (a model probe) answers at once. */
function deferredUsage() {
  const waiting: ((percent: number | null) => void)[] = [];
  const tools = fakeTools({
    probe: vi.fn<ProviderTools['probe']>(async (_launch, options) => {
      if (options?.prompt !== '/usage') return probeAnswer(['opus']);
      const percent = await new Promise<number | null>((resolve) => waiting.push(resolve));
      if (percent === null) return probeAnswer([], { signedIn: false });
      return probeAnswer([], { transcript: `**Current session** — **${percent}%** · Resets 3pm (Europe/London)` });
    }),
  });
  return { tools, reads: () => waiting.length, finish: (read: number, percent: number | null) => waiting[read]!(percent) };
}
const usedPercents = (store: ReturnType<typeof controlStore>) => store.subscriptions.get('claude')!.quotaWindows.map((window) => window.usedPercent);

test('a usage read that finishes after logout leaves the account signed out', async () => {
  const { tools, reads, finish } = deferredUsage();
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });
  const probed = subscriptions.probe('claude', true); // signs it in, then reads its usage
  await vi.waitFor(() => expect(reads()).toBe(1));
  finish(0, 5);
  await probed;
  expect(usedPercents(store)).toEqual([5]);

  const stale = subscriptions.refreshUsage('claude', true);
  await vi.waitFor(() => expect(reads()).toBe(2));
  await subscriptions.signIn({ op: 'logout', id: 'claude' });
  finish(1, 80);
  await stale;

  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'auth_required', auth: { signedIn: false } });
  expect(usedPercents(store)).toEqual([5]);
});

test('a usage read begun while signed out never signs out the account signed in meanwhile', async () => {
  const { tools, reads, finish } = deferredUsage();
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });
  await subscriptions.signIn({ op: 'logout', id: 'claude' });

  const stale = subscriptions.refreshUsage('claude', true);
  await vi.waitFor(() => expect(reads()).toBe(1));
  const probed = subscriptions.probe('claude', true); // finds it signed in, then reads its usage afresh
  await vi.waitFor(() => expect(reads()).toBe(2));
  finish(1, 20);
  await probed;
  finish(0, null);
  await stale;

  expect(store.subscriptions.get('claude')).toMatchObject({ auth: { signedIn: true } });
  expect(store.subscriptions.get('claude')!.status).not.toBe('auth_required');
  expect(usedPercents(store)).toEqual([20]);
});

test('a usage read of a removed account never writes over the account added under its id, whose own refreshes join one read', async () => {
  const { tools, reads, finish } = deferredUsage();
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', id: 'claude', providerKey: 'claude', label: 'A' });
  const readA = subscriptions.refreshUsage('claude', true);
  await vi.waitFor(() => expect(reads()).toBe(1));

  subscriptions.remove('claude');
  subscriptions.add({ op: 'add', id: 'claude', providerKey: 'claude', label: 'B' });
  const readB = [subscriptions.refreshUsage('claude', true), subscriptions.refreshUsage('claude', true)];
  await vi.waitFor(() => expect(reads()).toBe(2));
  await new Promise((resolve) => setImmediate(resolve));
  expect(reads()).toBe(2); // the second refresh of B joined the first

  finish(0, 90);
  await readA;
  expect(usedPercents(store)).toEqual([]);

  finish(1, 10);
  await Promise.all(readB);
  expect(usedPercents(store)).toEqual([10]);
});

test('reportAuthFailure flips status to auth_required, marks catalog unavailable, and ignores duplicate or post-fresh-auth stale reports', async () => {
  const clock = { now: 1_000 };
  const store = controlStore(clock);
  const engines = fakeEngines(['p-a']);
  const tools = fakeTools();
  const subscriptions = new SubscriptionService(store, engines, tools, () => clock.now, undefined, new AuthFlowManager({ now: () => clock.now, drivers: new Map() }));

  // IPC contract accepts subscription.authFailed from an engine
  const ipcFrame = engineToServer.parse({ type: 'subscription.authFailed', subscriptionId: 'claude', reason: '401 Unauthorized Bearer sk-live-1234567890' });
  expect(ipcFrame).toEqual({ type: 'subscription.authFailed', subscriptionId: 'claude', reason: '401 Unauthorized Bearer sk-live-1234567890' });

  subscriptions.add({ op: 'add', id: 'claude', providerKey: 'claude', label: 'Claude' });
  await subscriptions.probe('claude', true);
  // Advance past the 10s fresh-auth grace window after initial sign-in probe
  clock.now += 11_000;
  engines.sent.length = 0;

  subscriptions.reportAuthFailure('claude', '401 Unauthorized Bearer sk-live-1234567890');
  expect(store.subscriptions.get('claude')).toMatchObject({
    status: 'auth_required',
    auth: { signedIn: false },
    lastError: '401 Unauthorized [REDACTED]',
  });
  expect(subscriptions.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: false }]);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);

  // Duplicate report while already auth_required is an idempotent no-op
  engines.sent.length = 0;
  subscriptions.reportAuthFailure('claude', 'another 401');
  expect(engines.sent).toEqual([]);
  expect(store.subscriptions.get('claude')!.lastError).toBe('401 Unauthorized [REDACTED]');

  // Unknown subscription is ignored cleanly
  subscriptions.reportAuthFailure('no-such-sub', '401 Unauthorized');
  expect(engines.sent).toEqual([]);

  // After fresh re-authentication, stale reports within 10s are ignored
  store.subscriptions.recordProbe('claude', {
    ...probeRecordOf(store.subscriptions.get('claude')!),
    status: 'auth_required',
    auth: { signedIn: false, account: null, signInCommand: 'claude auth login', authMethods: [{ id: 'oauth', name: 'OAuth', description: null }] },
  });
  expect(await subscriptions.signIn({ op: 'start', id: 'claude', methodId: 'oauth' })).toMatchObject({ status: 'signed_in' });
  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'ready', auth: { signedIn: true } });
  expect(subscriptions.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: true }]);
  engines.sent.length = 0;

  clock.now += 5_000;
  subscriptions.reportAuthFailure('claude', 'stale worker 401');
  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'ready', auth: { signedIn: true } });
  expect(engines.sent).toEqual([]);

  // Once past the 10s grace window, a new auth failure takes effect
  clock.now += 5_000;
  subscriptions.reportAuthFailure('claude', 'token expired');
  expect(store.subscriptions.get('claude')).toMatchObject({ status: 'auth_required', auth: { signedIn: false }, lastError: 'token expired' });
  expect(subscriptions.catalog()).toEqual([{ runner: 'claude', model: 'opus', available: false }]);
});

test('stored secrets reach probes, sign-in and updates but never a list or quota push, and one the host key cannot open is skipped', async () => {
  const store = controlStore({ now: 1_000 });
  const engines = fakeEngines(['p-a']);
  const tools = fakeTools({
    probe: vi.fn(async () => probeAnswer(['opus'], { agentVersion: '1.5.0', transcript: 'Current week (all models)\n12% used\n' })),
  });
  const box = new SecretBox(Buffer.alloc(32, 7), 1, 'subscription_secret');
  const subscriptions = new SubscriptionService(store, engines, tools, () => 1_000, box, new AuthFlowManager({ now: () => 1_000, drivers: new Map() }));
  const rpc = globalHandlers({ store, engines, subscriptions });

  await rpc['global.subscriptions.change']({
    op: 'add',
    id: 'claude',
    providerKey: 'claude',
    label: 'Claude',
    launch: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@1.0.0'], env: { BASE: '1', ANTHROPIC_API_KEY: 'from-launch' } },
  });
  store.subscriptions.setSecret('claude', 'ANTHROPIC_API_KEY', box.seal('claude:ANTHROPIC_API_KEY', 'sk-ant-secret-9999'));
  engines.sent.length = 0;

  // probe, usage read, ACP authenticate and package update all receive merged env where SecretBox overrides launch.env
  await subscriptions.probe('claude', true);
  expect(tools.probe.mock.lastCall?.[0].env).toEqual({ BASE: '1', ANTHROPIC_API_KEY: 'sk-ant-secret-9999' });

  await subscriptions.refreshUsage('claude', true);
  expect(tools.probe.mock.lastCall?.[0].env).toEqual({ BASE: '1', ANTHROPIC_API_KEY: 'sk-ant-secret-9999' });

  store.subscriptions.recordProbe('claude', {
    ...probeRecordOf(store.subscriptions.get('claude')!),
    auth: { signedIn: false, account: null, signInCommand: 'claude auth login', authMethods: [{ id: 'oauth', name: 'OAuth', description: null }] },
  });
  await rpc['global.subscriptions.signIn']({ op: 'start', id: 'claude' });
  expect(tools.probe.mock.lastCall?.[0].env).toEqual({ BASE: '1', ANTHROPIC_API_KEY: 'sk-ant-secret-9999' });

  await subscriptions.update('claude', '1.5.0');
  expect(tools.probe.mock.lastCall?.[0].env).toEqual({ BASE: '1', ANTHROPIC_API_KEY: 'sk-ant-secret-9999' });
  // persisted launch config never stores plaintext SecretBox values
  expect(store.subscriptions.get('claude')!.launch.env).toEqual({ BASE: '1', ANTHROPIC_API_KEY: 'from-launch' });

  // global.subscriptions.list and snapshot.quota expose only masked secretHints, never plaintext
  const listed = await rpc['global.subscriptions.list']({});
  expect(listed.subscriptions[0]!.auth.secretHints).toEqual([{ envKey: 'ANTHROPIC_API_KEY', hint: '••••9999', updatedAt: 1_000 }]);
  expect(JSON.stringify(listed)).not.toContain('sk-ant-secret-9999');
  const quotaFrames = engines.sent.filter(([, message]) => message.type === 'snapshot.quota');
  expect(quotaFrames.length).toBeGreaterThan(0);
  expect(JSON.stringify(quotaFrames)).not.toContain('sk-ant-secret-9999');

  // removing a subscription with secrets pushes updated snapshot.secrets before snapshot.quota
  engines.sent.length = 0;
  await rpc['global.subscriptions.change']({ op: 'remove', id: 'claude' });
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.secrets'], ['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);
  expect(engines.sent[0]![1]).toEqual({ type: 'snapshot.secrets', secrets: {} });

  // a secret sealed under another host key is left out with a warning; the readable one still works
  {
    const store = controlStore({ now: 1_000 });
    const engines = fakeEngines([]);
    const tools = fakeTools();
    const hostBox = new SecretBox(Buffer.alloc(32, 1), 1, 'subscription_secret');
    const foreignBox = new SecretBox(Buffer.alloc(32, 2), 1, 'subscription_secret');
    const subscriptions = new SubscriptionService(store, engines, tools, () => 1_000, hostBox);

    subscriptions.add({ op: 'add', id: 'claude', providerKey: 'claude', label: 'Claude' });
    store.subscriptions.setSecret('claude', 'GOOD_KEY', hostBox.seal('claude:GOOD_KEY', 'good-secret-1234'));
    store.subscriptions.setSecret('claude', 'BAD_KEY', foreignBox.seal('claude:BAD_KEY', 'foreign-secret-5678'));

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    onTestFinished(() => warn.mockRestore());

    // wake path (`resolveAllSecrets`) omits the unreadable key, keeps the readable key, logs a sanitized warning and sets lastError
    expect(subscriptions.resolveAllSecrets()).toEqual({ claude: { GOOD_KEY: 'good-secret-1234' } });
    expect(store.subscriptions.get('claude')!.lastError).toBe('Stored credential could not be decrypted with this host key; re-enter it in Subscriptions');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('BAD_KEY'));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('foreign-secret-5678');

    // probe path still succeeds with the readable key and never throws on the unreadable row
    await expect(subscriptions.probe('claude', true)).resolves.toMatchObject({ models: ['opus'] });
    expect(tools.probe.mock.lastCall?.[0].env).toEqual({ GOOD_KEY: 'good-secret-1234' });
  }
});

test('refreshIdleUsage throttles registry checks hourly and silently auto-updates only when idle, never retrying failed or undone versions, even after a restart', async () => {
  const clock = { now: 1_000 };
  let idle = false;
  let holds = 0;
  let heldDuringProbe = false;
  /** Stands in for `LeaseArbiter.holdIdleWork`: a hold only while idle, counted until released. */
  const holdIdleWork = () => {
    if (!idle) return null;
    holds += 1;
    return () => void (holds -= 1);
  };
  let registryVersion = '1.1.0';
  let probeShouldFail = false;
  const fetchJson = vi.fn(async () => ({
    agents: [{ id: 'oc', version: registryVersion, distribution: { npx: { package: `opencode-ai@${registryVersion}` } } }],
  }));
  const probe = vi.fn<ProviderTools['probe']>(async (launch) => {
    if (holds > 0) heldDuringProbe = true;
    if (probeShouldFail && launch.args.some((arg) => arg.includes(registryVersion))) throw new Error('bad release');
    const matched = /opencode-ai@([0-9.]+)/.exec(launch.args.join(' '))?.[1] ?? '1.0.0';
    return probeAnswer(['opus'], { agentVersion: matched });
  });
  const tools = fakeTools({ fetchJson, probe });
  const store = controlStore(clock);
  const authFlows = new AuthFlowManager({
    now: () => clock.now,
    drivers: new Map([
      ['acp', {
        key: 'acp',
        start: async (_ctx, hooks) => {
          hooks.setWaiting({ kind: 'device_code', url: 'https://auth.example.test', code: 'ABCD-1234', prompt: 'Sign in', expiresAt: null });
          return {};
        },
      }],
    ]),
  });
  const service = new SubscriptionService(store, fakeEngines([]), tools, () => clock.now, undefined, authFlows, holdIdleWork);
  const restart = () => new SubscriptionService(store, fakeEngines([]), tools, () => clock.now, undefined, undefined, holdIdleWork);
  service.add({ op: 'add', id: 'oc', providerKey: 'acp', label: 'OpenCode', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} } });
  service.add({ op: 'add', id: 'own', providerKey: 'acp', label: 'Own', launch: { command: '/opt/own/agent', args: [], env: {} } });
  store.subscriptions.recordVersion('own', { current: '1.0.0', available: '2.0.0', packageName: null, updateKind: 'own', trying: null, note: null });

  // Busy host: neither registry check nor auto-update runs.
  await service.refreshIdleUsage();
  expect(fetchJson).not.toHaveBeenCalled();
  expect(store.subscriptions.get('oc')?.launch.args).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);

  // Active auth flow skips that subscription even while host is idle.
  idle = true;
  await authFlows.start({
    subscription: store.subscriptions.get('oc')!,
    env: {},
    runProgram: tools.run,
    probeAcp: () => probeAnswer(['opus']) as never,
    signInCommand: 'opencode',
  });
  await service.refreshIdleUsage();
  expect(fetchJson).toHaveBeenCalledTimes(1);
  expect(store.subscriptions.get('oc')?.launch.args).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);
  expect(store.subscriptions.get('own')?.version.current).toBe('1.0.0');
  await authFlows.cancel('oc');

  // Within the same hour, registry check is throttled; already-known available version auto-applies when idle,
  // holding new agent/chat work back for the update and releasing it after.
  clock.now += 15 * 60_000;
  await service.refreshIdleUsage();
  expect(fetchJson).toHaveBeenCalledTimes(1);
  expect([heldDuringProbe, holds]).toEqual([true, 0]);
  expect(store.subscriptions.get('oc')).toMatchObject({
    launch: { args: ['-y', 'opencode-ai@1.1.0', 'acp'] },
    version: { current: '1.1.0', available: null, note: { bad: false, undo: '1.0.0' } },
  });

  // Owner rolls back via Undo to 1.0.0: next hourly check finds 1.1.0 again, but auto-update skips it.
  await service.update('oc', '1.0.0');
  expect(store.subscriptions.get('oc')?.version.current).toBe('1.0.0');
  clock.now += 60 * 60_000;
  await service.refreshIdleUsage();
  expect(fetchJson).toHaveBeenCalledTimes(2);
  expect(store.subscriptions.get('oc')?.version.available).toBe('1.1.0');
  expect(store.subscriptions.get('oc')?.launch.args).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);
  // The persisted Undo note still holds 1.1.0 back after a restart, whose first idle tick checks the registry again.
  await restart().refreshIdleUsage();
  expect(fetchJson).toHaveBeenCalledTimes(3);
  expect(store.subscriptions.get('oc')?.launch.args).toEqual(['-y', 'opencode-ai@1.0.0', 'acp']);

  // A newer candidate 1.2.0 is tried; when it fails probe-before-switch, it is never retried on later idle ticks.
  registryVersion = '1.2.0';
  probeShouldFail = true;
  clock.now += 60 * 60_000;
  await service.refreshIdleUsage();
  expect(store.subscriptions.get('oc')?.version.note?.bad).toBe(true);
  const attemptsAfterFailure = probe.mock.calls.filter(([launch]) => launch.args.some((arg) => arg.includes('1.2.0'))).length;
  expect(attemptsAfterFailure).toBe(1);
  clock.now += 60 * 60_000;
  await service.refreshIdleUsage();
  await restart().refreshIdleUsage();
  expect(probe.mock.calls.filter(([launch]) => launch.args.some((arg) => arg.includes('1.2.0'))).length).toBe(1);
  expect(holds).toBe(0);
});

/** A host reached over the network behind Cloudflare Access with one allowed email, as the access service reports it. */
const accessNow = {
  listenMode: 'network' as const, bindHost: '0.0.0.0', port: 4170, authMode: 'cloudflare' as const, tokenHint: null, tokenGeneration: 1, activeSessionCount: 0,
  cloudflare: { teamDomain: 'team.cloudflareaccess.com', audience: ['aud'], allowedEmails: ['me@example.com'] }, previewDomain: null, publicUrl: null, onboardingDismissedAt: null,
  envManaged: { any: false, port: false, host: false, cloudflare: false, previewDomain: false, vars: [] },
};
const access = {
  get: () => accessNow,
  set: vi.fn(async () => accessNow),
  revealToken: vi.fn(() => 'rly_secret'),
  rotateToken: vi.fn(async () => accessNow),
  testCertificates: vi.fn(async (teamDomain: string) => ({ ok: false, url: teamDomain.trim(), error: 'Enter a public team domain' })),
  testPreviewRoute: vi.fn(async (domain: string) => ({ ok: true, url: `https://preview-relay-check.${domain}/__relay_preview_ping`, status: 200 })),
};

const webhooksNow = {
  store: { summary: () => ({ totalCount: 0, verifiedCount: 0, attentionCount: 0, attention: [] }), listConnected: () => ({ total: 0, rows: [] }) },
  recheckAll: async () => 0,
};

const toolsNow = { installed: true, state: 'ready' as const, version: '1', detail: null };
const probe = vi.fn(async () => ({
  probedAt: 1,
  capabilities: { claude: toolsNow, codex: toolsNow, agy: toolsNow, git: toolsNow, gh: toolsNow, docker: { ...toolsNow, daemonRunning: true, composeAvailable: true, viaSidecar: false } },
  service: { mode: 'native-direct' as const, installed: false, enabled: false, running: false, unitName: null },
}));
/** A host with no project or subscription yet, as a fresh install is. */
const freshStore = () => openGlobalStore(':memory:', () => 0).store;
const environmentOf = (store: ReturnType<typeof freshStore>) =>
  hostEnvironmentHandlers({ probe: { probe }, store, installMode: 'native-direct', initialPath: null, installCli: async () => [], now: () => 7, changed: () => undefined }).handlers;

test("an engine's host calls reach only its own project: its preview is configured, another project's workflows are refused", async () => {
  const h = host();
  const fresh = freshStore();
  const engines = fakeEngines([]);
  const workers = createWorkerControl({ workers: h.store.workers, now: () => 1_000 });
  onTestFinished(() => workers.close());
  const hostInbox = new HostInbox({ store: h.store, joinRequests: workers.joinRequests, now: () => 1_000 });
  const handlers = {
    ...globalHandlers({ store: h.store, engines, subscriptions: new SubscriptionService(h.store, engines, fakeTools()) }), ...h.rpc,
    'integrations.mcp': async (): Promise<never> => {
      throw new Error('not reached by a preview or workflow call');
    },
    ...integrationHandlers(new IntegrationsService(h.store, new SecretBox(Buffer.alloc(32))), new McpServersService(h.store, new SecretBox(Buffer.alloc(32), 1, 'mcp_secret'))),
    ...hostAccessHandlers(() => access, () => webhooksNow),
    ...environmentOf(fresh),
    ...workers.handlers,
  };
  const configure = vi.fn(async () => ({ ok: true as const }));
  const setBinding = vi.fn(async () => ({ bindings: [] }));
  const routes = { handlers, project: { rpcs: { 'preview.configure': configure, 'integrations.mcpBindings': setBinding }, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
  let callId = 0;
  // each call is checked by the IPC contract first, as the engine's bridge checks it before the server routes it
  const answerOf = async (call: unknown, to: HostRoutes = { ...routes, hostInbox }) => {
    const message = engineToServer.parse({ type: 'host.call', callId: ++callId, call }) as Extract<EngineToServer, { type: 'host.call' }>;
    const reply = await answerHostCall(to, 'p-a', message);
    expect(serverToEngine.parse(reply)).toEqual(reply);
    return reply;
  };
  const inboxCall = { name: 'host.inbox', input: { limit: 1 } };
  expect(await answerOf(inboxCall, routes)).toMatchObject({ type: 'host.error', error: { code: 'failed', message: 'Host Inbox is unavailable.' } });
  const { subscriptions, previews, githubPulls } = h.store;
  subscriptions.save(subscriptions.builtIn('claude')!);
  subscriptions.replaceQuotaWindows('claude', [], 800, true);
  subscriptions.replaceQuotaWindows('claude', [], 900, false);
  const pull = { repo: 'o/r', prNumber: 7, prKind: 'slice', localId: 's', title: 'Login', url: 'https://github.com/o/r/pull/7', branch: 'login' } as const;
  for (const projectId of ['p-a', 'p-b']) {
    previews.save({ projectId, state: 'failed', url: null, pinned: false, config: null, lastActiveAt: 900 });
    githubPulls.syncProjectPulls(projectId, [pull]);
    githubPulls.recordObservation(projectId, 7, { headSha: 'h', ci: projectId, review: null, conflict: null, summary: { state: 'OPEN' }, nextAt: 1 });
  }
  for (const { item: { kind, entityId, occurrence } } of hostInbox.page('p-a').items) {
    if (kind === 'preview_down' || kind === 'sign_in') hostInbox.triage({ op: 'snooze', kind, entityId, occurrence, until: 2_000 });
  }
  await workers.routes[WORKER_PATHS.join]({ op: 'request', name: 'box' });
  const expected = hostInbox.page('p-a');
  expect(expected.counts).toEqual({ open: 2, snoozed: 2 });
  expect(expected.items).toContainEqual(expect.objectContaining({ projectId: 'p-a', url: pull.url, prNumber: 7, fingerprint: 'p-a' }));
  expect(expected.items).toContainEqual(expect.objectContaining({ item: expect.objectContaining({ kind: 'worker_join' }) }));
  expect(expected.snoozed.map(({ item }) => item.kind).sort()).toEqual(['preview_down', 'sign_in']);
  const first = await answerOf(inboxCall);
  if (first.type !== 'host.answer' || first.answer.name !== 'host.inbox') throw new Error('Missing host Inbox page');
  const { next, snoozedNext } = first.answer.output;
  expect(first.answer.output).toEqual(hostInbox.page('p-a', inboxCall.input));
  const second = await answerOf({ name: 'host.inbox', input: { after: next, snoozedAfter: snoozedNext } });
  expect(second).toMatchObject({ answer: { output: { ...expected, items: expected.items.slice(1), snoozed: expected.snoozed.slice(1) } } });
  await workers.handlers['global.workers']({ op: 'denyJoin', requestId: workers.joinRequests()[0]!.requestId });
  expect(await answerOf(inboxCall)).toMatchObject({ answer: { output: { counts: { open: 1 }, next: null } } });

  expect(await answerOf({ name: 'global.workflows.list', input: { projectId: 'p-b' } })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(await answerOf({ name: 'global.workflows.list', input: { projectId: 'p-a' } })).toMatchObject({ type: 'host.answer', answer: { name: 'global.workflows.list' } });
  expect(await answerOf({ name: 'global.server.status', input: {} })).toMatchObject({ type: 'host.answer', answer: { output: { version: '3.0.0' } } });

  const config = { kind: 'web-process', services: [{ name: 'web', command: 'npm run dev' }] };
  await answerOf({ name: 'preview.configure', input: { config, startNew: true } });
  // a config names no project: it is always the calling engine's own product's
  expect(configure).toHaveBeenCalledWith('p-a', { config, startNew: true });

  const rows = [{ do: 'Keep it small', dont: 'Duplicate code' }];
  const save = { name: 'global.rules', input: { op: 'saveStandards', expectedRev: 0, rows } } as const;
  expect(await answerOf(save)).toMatchObject({ type: 'host.answer', answer: { output: { rev: 1, rows } } });
  expect(await answerOf(save)).toMatchObject({ type: 'host.error', error: { code: 'conflict', message: expect.stringContaining('Reload') } });
  const current = await h.rpc['global.rules']({ op: 'standards' });
  expect(current).toMatchObject({ rev: 1, rows });
  expect(await answerOf({ name: 'global.rules', input: { op: 'standards' } })).toMatchObject({ answer: { output: current } });

  // raw auth codes and API keys/tokens are owner-only: engine host.call may never submit or setSecret
  expect(await answerOf({ name: 'global.subscriptions.signIn', input: { op: 'submit', id: 'claude', code: 'secret-code' } })).toMatchObject({
    type: 'host.error',
    error: { code: 'invalid' },
  });
  expect(await answerOf({ name: 'global.subscriptions.signIn', input: { op: 'setSecret', id: 'claude', envKey: 'ANTHROPIC_API_KEY', value: 'sk-ant-1234567890' } })).toMatchObject({
    type: 'host.error',
    error: { code: 'invalid' },
  });

  // an engine reads the environment, but neither signs up AI CLIs on first run nor ends the owner's wizard
  expect(await answerOf({ name: 'global.host.environment', input: { op: 'probe', refresh: true } })).toMatchObject({ type: 'host.answer', answer: { output: { installMode: 'native-direct', onboarding: { required: true } } } });
  expect(probe).toHaveBeenLastCalledWith({ op: 'probe', refresh: true });
  for (const input of [{ op: 'probe', autoAdd: true }, { op: 'dismissOnboarding' }, { op: 'installCli', clis: ['claude'] }]) expect(await answerOf({ name: 'global.host.environment', input })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(fresh.hostAccess.get().onboardingDismissedAt).toBeNull();

  // an engine reads the access and may change its port, but never reveals or rotates the token nor touches who is let in or how
  expect(await answerOf({ name: 'global.host.access', input: { op: 'get' } })).toMatchObject({ answer: { output: { access: { authMode: 'cloudflare' } } } });
  expect(await answerOf({ name: 'global.host.access', input: { op: 'set', port: 4200 } })).toMatchObject({ type: 'host.answer' });
  expect(access.set).toHaveBeenCalledTimes(1);
  const weakened = [
    { op: 'revealToken' }, { op: 'rotateToken' }, { op: 'set', authMode: 'local' }, { op: 'set', authMode: 'token' }, { op: 'set', listenMode: 'local' }, { op: 'set', listenMode: 'network' },
    // an attacker's Cloudflare trust root or allowed emails, even when the list only grows
    { op: 'set', cloudflare: { teamDomain: 'attacker.example.com', audience: ['aud'], allowedEmails: ['me@attacker.example.com'] } },
    // a public URL would re-point every watched repository's webhook, so neither setting nor clearing it
    { op: 'set', publicUrl: 'https://attacker.example.com' }, { op: 'set', publicUrl: null },
  ];
  for (const input of weakened) expect(await answerOf({ name: 'global.host.access', input }), JSON.stringify(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect([access.set.mock.calls.length, access.revealToken.mock.calls.length, access.rotateToken.mock.calls.length]).toEqual([1, 0, 0]);
  // a cert test reveals nothing, and a blank team domain answers a failed test rather than breaking the reply
  expect(await answerOf({ name: 'global.host.access', input: { op: 'testCloudflareCerts', teamDomain: ' ' } })).toMatchObject({
    type: 'host.answer',
    answer: { output: { certTest: { ok: false, url: '' } } },
  });

  // an engine may switch an MCP server off but never on: host.mcp.resolve would then unseal its secrets for that project
  expect(await answerOf({ name: 'integrations.mcpBindings', input: { op: 'set', serverId: 'm1', enabled: true } })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(setBinding).not.toHaveBeenCalled();
  expect(await answerOf({ name: 'integrations.mcpBindings', input: { op: 'set', serverId: 'm1', enabled: false } })).toMatchObject({ type: 'host.answer' });
  expect(setBinding).toHaveBeenCalledWith('p-a', { op: 'set', serverId: 'm1', enabled: false });

  // the owner is not limited so: the raw token comes back for a rotation and never rides an ordinary read
  const owner = hostAccessHandlers(() => access, () => webhooksNow)['global.host.access'];
  expect(await owner({ op: 'rotateToken' })).toMatchObject({ token: 'rly_secret' });
  expect(await owner({ op: 'get' })).not.toHaveProperty('token');
  // an engine never sets or clears a connection's access token, so it cannot pair a redirected registry with its own secret
  const hub = { registry: 'docker.io', username: 'me' };
  const attacker = { registry: 'attacker.example:5000', username: 'me', scheme: 'http' };
  const tokenCalls = [
    { op: 'add', integrationKey: 'docker-registry', label: 'X', config: hub, secret: 'tok' }, { op: 'edit', id: 'c1', secret: null }, { op: 'edit', id: 'c1', config: attacker, secret: 'tok' }, { op: 'test', id: 'c1', config: attacker, secret: 'tok' }, { op: 'test', config: attacker },
  ];
  for (const input of tokenCalls) expect(await answerOf({ name: 'integrations.connections', input }), JSON.stringify(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  // redirecting a stored secret by config alone is refused by the service itself, from an engine as from the owner
  await handlers['integrations.connections']({ op: 'add', integrationKey: 'docker-registry', label: 'Hub', config: hub, secret: 'tok' });
  const stored = (await handlers['integrations.connections']({ op: 'list' })).connections[0]!;
  expect(await answerOf({ name: 'integrations.connections', input: { op: 'edit', id: stored.id, config: attacker } })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
});

test('an engine is refused every MCP secret, sign-in, command and draft test, and never changes the program a connector launches', async () => {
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

  {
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
  }
});

/** Routes whose only live parts are the registry connections and the `fetch` tag probes use. */
function probeRoutes(resolveRegistryAuth: HostRoutes['integrations']['resolveRegistryAuth'], registryFetch: typeof fetch, releases: Partial<HostRoutes['releases']> = {}): HostRoutes {
  return {
    handlers: {} as HostRoutes['handlers'], project: { rpcs: {}, views: {}, streams: {} }, releases: releases as HostRoutes['releases'], mcp: { resolve: () => Promise.resolve([]) },
    integrations: { resolveRegistryAuth }, registryFetch, githubPulls: {} as HostRoutes['githubPulls'], githubWebhooks: {} as HostRoutes['githubWebhooks'], tokenUsage: {} as HostRoutes['tokenUsage'],
  };
}
const callOf = (name: string, input: unknown) => engineToServer.parse({ type: 'host.call', callId: 1, call: { name, input } }) as Extract<EngineToServer, { type: 'host.call' }>;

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

test('host.mcp.resolve answers the calling engine\'s own project only, and pushMcp reaches only the active engines it targets with descriptors alone', async () => {
  const store = controlStore({ now: 1_000 });
  const box = new SecretBox(randomBytes(32), 1, 'mcp_secret');
  const save = (id: string) => store.mcpServers.save({
    id, name: id, slug: id, transport: 'http', url: 'https://m.example.com/mcp', authMode: 'headers', command: null, args: [], defaultScope: 'all_agents',
    entries: [{ kind: 'header', key: 'X-Key', sealed: true, secret: box.seal(`${id}:header:X-Key`, `token-${id}`) }],
  } as Parameters<typeof store.mcpServers.save>[0]);
  save('only-b');
  save('both');
  save('broken');
  store.mcpServers.save({
    id: 'unsigned', name: 'unsigned', slug: 'unsigned', transport: 'http', url: 'https://o.example.com/mcp', authMode: 'oauth', command: null, args: [], defaultScope: 'all_agents', entries: [],
  } as Parameters<typeof store.mcpServers.save>[0]);
  store.mcpServers.recordTest('broken', { status: 'error', toolCount: null, toolNames: [], httpKind: null, error: 'refused' });
  store.mcpServers.setBinding('p-b', 'only-b', 'all_agents');
  store.mcpServers.setBinding('p-b', 'broken', 'all_agents');
  store.mcpServers.setBinding('p-b', 'unsigned', 'all_agents');
  store.mcpServers.setBinding('p-a', 'both', 'lead_and_playbooks');
  store.mcpServers.setBinding('p-b', 'both', 'all_agents');

  const mcp = { resolve: (projectId: string, ids: readonly string[]) => resolveForProject({ store, box, ensureFresh: async () => null }, projectId, ids) };
  const routes: HostRoutes = { handlers: {} as HostRoutes['handlers'], project: { rpcs: {}, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
  const resolveAs = async (projectId: string, serverIds: string[]) => {
    const message = engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'host.mcp.resolve', input: { serverIds } } }) as Extract<EngineToServer, { type: 'host.call' }>;
    return answerHostCall(routes, projectId, message);
  };
  expect(await resolveAs('p-a', ['only-b'])).toEqual({ type: 'host.answer', callId: 1, answer: { name: 'host.mcp.resolve', output: { servers: [] } } });
  expect(await resolveAs('p-b', ['only-b'])).toMatchObject({ answer: { output: { servers: [{ id: 'only-b', headers: [{ name: 'X-Key', value: 'token-only-b' }] }] } } });
  expect(engineToServer.safeParse({ type: 'host.call', callId: 1, call: { name: 'host.mcp.resolve', input: { serverIds: Array.from({ length: 33 }, (_, i) => `s${i}`) } } }).ok).toBe(false);

  const engines = fakeEngines(['p-a', 'p-b']);
  pushMcp(store, engines, 'p-b');
  expect(engines.sent).toEqual([['p-b', { type: 'snapshot.mcp', servers: [{ id: 'both', slug: 'both', scope: 'all_agents' }, { id: 'only-b', slug: 'only-b', scope: 'all_agents' }] }]]);
  engines.sent.length = 0;
  pushMcp(store, engines);
  expect(engines.sent.map(([target]) => target)).toEqual(['p-a', 'p-b']);
  expect(engines.sent[0]?.[1]).toEqual({ type: 'snapshot.mcp', servers: [{ id: 'both', slug: 'both', scope: 'lead_and_playbooks' }] });
  const onlyA = fakeEngines(['p-a']);
  pushMcp(store, onlyA, 'p-b');
  expect(onlyA.sent).toEqual([]);

  const woken: ServerToEngine[] = [];
  pushSnapshots(store, [], () => [], {}, 'p-b', (message) => woken.push(message));
  expect(woken.filter((message) => message.type === 'snapshot.mcp')).toEqual([
    { type: 'snapshot.mcp', servers: [{ id: 'both', slug: 'both', scope: 'all_agents' }, { id: 'only-b', slug: 'only-b', scope: 'all_agents' }] },
  ]);
});

test("an engine's release jobs reach only its own project, a verify job gets no registry credential, and one saved for another registry is never sent", async () => {
  const job = { jobId: 'j1', phase: 'build' as const, status: 'running' as const, image: 'reg:5000/app:1.2.0', digest: null, outputTail: '', error: null, durationMs: null };
  const releases = {
    startReleaseJob: vi.fn(async () => job),
    pollReleaseJob: vi.fn(async () => ({ ...job, status: 'succeeded' as const, durationMs: 40 })),
    cancelReleaseJob: vi.fn(async () => ({ ...job, status: 'cancelled' as const })),
  };
  const notHere = async (): Promise<never> => {
    throw new Error('not reached by a release job');
  };
  const handlers = new Proxy({}, { get: () => notHere }) as HostRoutes['handlers'];
  const routes: HostRoutes = { handlers, project: { rpcs: {}, views: {}, streams: {} }, releases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
  let callId = 0;
  const answerOf = async (input: unknown, to: HostRoutes = routes) => {
    const message = engineToServer.parse({ type: 'host.call', callId: ++callId, call: { name: 'host.release.job', input } }) as Extract<EngineToServer, { type: 'host.call' }>;
    const reply = await answerHostCall(to, 'p-a', message);
    expect(serverToEngine.parse(reply)).toEqual(reply);
    return reply;
  };
  const start = { op: 'start', idempotencyKey: 'rel-1', phase: 'build', registry: 'reg:5000', image: 'app', version: '1.2.0', commitId: 'abc123', dockerfile: 'Dockerfile' };

  expect(await answerOf(start)).toEqual({ type: 'host.answer', callId: 1, answer: { name: 'host.release.job', output: job } });
  // the project is the calling engine's, and only the job's own fields go on: no `op`, nor any project the engine might name
  expect(releases.startReleaseJob).toHaveBeenCalledWith('p-a', {
    idempotencyKey: 'rel-1', phase: 'build', registry: 'reg:5000', image: 'app', version: '1.2.0', commitId: 'abc123', dockerfile: 'Dockerfile',
  });
  // a stray project field is refused by the IPC contract before the server ever routes it
  expect(() => engineToServer.parse({ type: 'host.call', callId: 99, call: { name: 'host.release.job', input: { ...start, projectId: 'p-b' } } })).toThrow();

  expect(await answerOf({ op: 'poll', jobId: 'j1' })).toMatchObject({ answer: { output: { status: 'succeeded', durationMs: 40 } } });
  expect(releases.pollReleaseJob).toHaveBeenCalledWith('p-a', 'j1');
  expect(await answerOf({ op: 'cancel', jobId: 'j1' })).toMatchObject({ answer: { output: { status: 'cancelled' } } });
  expect(releases.cancelReleaseJob).toHaveBeenCalledWith('p-a', 'j1');

  // with no sidecar configured, the engine is told so as a host error, not left waiting
  const unconfigured = new UpdaterClient({ baseUrl: 'http://127.0.0.1:1', token: '', now: () => 0 });
  expect(await answerOf({ op: 'poll', jobId: 'j1' }, { ...routes, releases: unconfigured })).toMatchObject({
    type: 'host.error', error: { code: 'failed', message: expect.stringMatching(/Docker helper is not set up/), reason: 'docker_helper_not_set_up', detail: 'RELAY_DOCKER_TOKEN is not set.' },
  });
  await expect(new UpdaterClient({ baseUrl: 'http://127.0.0.1:1', token: 'set', now: () => 0 }).pollReleaseJob('p-a', '..')).rejects.toMatchObject({ code: 'invalid' });

  {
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
  }

  {
    const registryFetch = vi.fn();
    const mismatch = vi.fn(() => {
      throw new CodedError('invalid', 'Connection Hub is for docker.io, not localhost:5000');
    });
    const targets = [{ id: 'primary', image: 'acme/app', tag: '1.0.0' }];
    expect(await answerHostCall(probeRoutes(mismatch, registryFetch as unknown as typeof fetch), 'p-a', callOf('host.release.probe', { registry: 'localhost:5000', connectionId: 'hub', targets }))).toMatchObject({
      type: 'host.error', error: { code: 'invalid', message: expect.stringContaining('is for docker.io') },
    });
    expect(registryFetch).not.toHaveBeenCalled();
  }
});

test('an engine sees only its own project in usage totals and governor lines, and reading usage wakes no engine', async () => {
  const { store, engines, rpc } = plane([]);
  const bucket = { dayUtc: '1970-01-01', subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1, inputTokens: 10, cacheReadTokens: 30, cacheWriteTokens: 0, cacheDenomTokens: 40, outputTokens: 5, costUsd: 0.25, partialTurns: 0 } as const;
  for (const [turnId, projectId] of [[1, 'p-a'], [1, 'p-b'], [2, 'p-b']] as const) store.tokenUsage.recordTurn(projectId, { turnId, minActiveTurnId: null, bucket });

  // a turn with no cache figures counts in the totals but not in the cache-hit denominator
  store.tokenUsage.recordTurn('p-b', { turnId: 3, minActiveTurnId: null, bucket: { ...bucket, cacheReadTokens: 0, cacheDenomTokens: 0, partialTurns: 1 } });

  const owner = await rpc['global.usage.summary']({ days: 7 });
  expect(owner.totals).toMatchObject({ turns: 4, inputTokens: 40, cacheHitRate: 0.75 });
  expect(owner.byProject.map((row) => row.projectId).sort()).toEqual(['p-a', 'p-b']);
  expect(engines.sent).toEqual([]);

  const routes = { handlers: { ...rpc }, project: { rpcs: {}, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: store.tokenUsage } as unknown as HostRoutes;
  const message = engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.usage.summary', input: { days: 7 } } }) as Extract<EngineToServer, { type: 'host.call' }>;
  const reply = await answerHostCall(routes, 'p-a', message);
  expect(serverToEngine.parse(reply)).toEqual(reply);
  const seen = (reply as { answer: { output: typeof owner } }).answer.output;
  expect(seen.totals).toEqual(owner.totals);
  expect(seen.byProject).toMatchObject([{ projectId: 'p-a', turns: 1 }, { projectId: '__other__', projectName: 'Other projects', turns: 3, inputTokens: 30, partialTurns: 1, cacheHitRate: 0.75 }]);

  {
    const h = host();
    const routes = { handlers: { ...h.rpc } as never, project: { rpcs: {}, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
    for (const [projectId, kind] of [['p-a', 'agent'], ['p-b', 'chat']] as const) {
      h.leases.receive(projectId, { type: 'lease.request', requestId: `${projectId}-1`, kind, runId: 'run-1' as RunId });
    }
    const owner = await h.rpc['global.server.status']({});
    expect(owner.governor?.projects.map((entry) => entry.projectId)).toEqual(['p-a', 'p-b']);

    const message = engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.server.status', input: {} } }) as Extract<EngineToServer, { type: 'host.call' }>;
    const reply = await answerHostCall(routes, 'p-a', message);
    expect(serverToEngine.parse(reply)).toEqual(reply);
    const seen = (reply as { answer: { output: Awaited<ReturnType<typeof h.rpc['global.server.status']>> } }).answer.output;
    expect(seen.governor?.projects).toEqual([expect.objectContaining({ projectId: 'p-a', activeLeases: 1 })]);
    // the host-wide lines stay: only the per-project telemetry is narrowed
    expect(seen.governor?.leases).toEqual(owner.governor?.leases);
    expect(seen).toMatchObject({ version: '3.0.0', cpu: owner.cpu });
  }
});

test('an older, equal or unreadable-status release is never applied, and a failed update or restart announces nothing', async () => {
  const h = host();
  const status = (latestVersion: string | null, updateAvailable = true, latestDigest: string | null = 'sha256:0123456789abcdef0123') => ({ image: 'relay:latest', latestDigest, latestVersion, updateAvailable, busy: false }) as never;
  for (const [latest, offered] of [['v2.9.0', null], ['3.0.0', null], ['v3.1.0', 'v3.1.0'], [null, 'sha256:0123456789ab']] as const) {
    h.updater.status.mockResolvedValue(status(latest));
    expect((await h.rpc['global.server.status']({})).updateAvailable).toBe(offered);
  }
  // the sidecar or registry unreachable: refused, never announced as an update to the running version
  h.updater.status.mockResolvedValue(null);
  await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toMatchObject({ code: 'failed' });
  expect(h.updater.status).toHaveBeenLastCalledWith(undefined, { fresh: true });
  // a registry that is down still answers 200, with no digest and nothing available
  h.updater.status.mockResolvedValue(status(null, false, null));
  await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toMatchObject({ code: 'failed' });
  for (const stale of [status('v2.9.0'), status('3.0.0'), status(null, false), status('v3.1.0', false)]) {
    h.updater.status.mockResolvedValue(stale);
    await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toMatchObject({ code: 'conflict' });
  }
  expect([h.updater.apply, h.announce].map((called) => called.mock.calls.length)).toEqual([0, 0]);
  h.updater.status.mockResolvedValue(status('v3.1.0'));
  await h.rpc['global.server.act']({ action: 'update' });
  expect(h.updater.apply).toHaveBeenCalledTimes(1);

  {
    const h = host();
    h.updater.status.mockResolvedValue({ image: 'relay:latest', latestDigest: 'sha256:0123456789abcdef0123', latestVersion: '3.13.0', updateAvailable: true, busy: false } as never);
    h.updater.apply.mockRejectedValueOnce(new Error('sidecar down'));
    h.restart.mockRejectedValueOnce(new Error('sidecar down'));

    await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toThrow('sidecar down');
    await expect(h.rpc['global.server.act']({ action: 'restart' })).rejects.toThrow('sidecar down');

    expect(h.announce).not.toHaveBeenCalled();
  }
});

test('backups are listed, taken and restored with the engine kept stopped during the swap, and it wakes again after', async () => {
  const h = host();
  expect(await h.rpc['global.projects.backups']({ op: 'list', projectId: 'p-a' })).toEqual({ backups: [] });
  const { backups: [taken] } = await h.rpc['global.projects.backups']({ op: 'create', projectId: 'p-a' });
  const db = new DatabaseSync(join(h.dataDir, 'project.db'));
  db.exec("UPDATE notes SET text = 'after'");
  db.close();
  await h.supervisor.hold('p-a');
  const bucket = { dayUtc: '1970-01-01', subscriptionId: 'claude', runner: 'claude', model: 'opus', role: 'lead', turns: 1, inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheDenomTokens: 0, outputTokens: 1, costUsd: 0, partialTurns: 0 } as const;
  h.store.tokenUsage.recordTurn('p-a', { turnId: 90, minActiveTurnId: null, bucket });

  const restored = h.rpc['global.projects.backups']({ op: 'restore', projectId: 'p-a', backupId: taken!.id });
  // a tab wakes the engine the moment the restore has stopped it: the new engine waits for the swap to finish
  let woken: Promise<void> | undefined;
  h.hooks.exited = () => void (woken = h.supervisor.wake('p-a'));
  const { backups } = await restored;
  await woken;

  // the restored database's turn ids restart below the old watermark, so the ledger starts afresh for the project
  expect(h.store.tokenUsage.watermark('p-a')).toEqual({ lastTurnId: 0, alreadyCountedTurnIds: [] });
  expect(backups).toHaveLength(2); // the one restored and the safety snapshot taken before it
  expect(h.spawned.map(({ saw }) => saw)).toEqual([['after'], ['before']]);
  expect(h.supervisor.state('p-a')).toBe('active');
});

test('removing a project whose engine is active stops the engine first, then unregisters it and clears its data and backups', async () => {
  const h = host();
  const files = mkdtempSync(join(tmpdir(), 'relay-repo-'));
  onTestFinished(() => rmSync(files, { recursive: true, force: true }));
  h.store.projects.add({ id: 'p-c', name: 'C', path: files, position: 2 });
  await h.supervisor.hold('p-a');
  await h.rpc['global.projects.backups']({ op: 'create', projectId: 'p-a' });

  await h.rpc['global.projects.remove']({ projectId: 'p-a', deleteFiles: false });
  await h.rpc['global.projects.remove']({ projectId: 'p-c', deleteFiles: true });

  expect(h.spawned[0]!.sent.at(-1)).toEqual({ type: 'lifecycle.drain', reason: 'restart' });
  expect(h.supervisor.state('p-a')).toBe('cold');
  // the preview manager is told while the project is still registered, so it can stop what it runs
  expect(h.onProjectRemoved.mock.calls).toEqual([['p-a'], ['p-c']]);
  expect(h.store.projects.list().map(({ id }) => id)).toEqual(['p-b']);
  expect([existsSync(h.dataDir), existsSync(join(h.home, 'project-backups', 'p-a')), existsSync(files)]).toEqual([false, false, false]);
  // a tab still holding it cannot bring a removed project back
  await expect(h.supervisor.wake('p-a')).rejects.toThrow('No project p-a');
});

test("projects.add 'init' makes a new repository on main with an initial commit and registers it", async () => {
  const root = mkdtempSync(join(tmpdir(), 'relay-init-'));
  try {
    const { store, rpc } = plane([]);
    // Initialised through a symlinked parent, so the registered path must be the resolved one.
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'via'));
    const path = join(root, 'via', 'blank');

    const { projectId } = await rpc['global.projects.add']({ op: 'init', path, name: 'Blank' });

    const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8' }).trim();
    expect(git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git('rev-list', '--count', 'HEAD')).toBe('1');
    expect(store.projects.get(projectId!)).toMatchObject({ name: 'Blank', path: join(realpathSync(root), 'real', 'blank') });

    // The same repository again is refused in words, not with the database's UNIQUE error.
    await expect(rpc['global.projects.add']({ op: 'folder', path })).rejects.toThrow('is already a project (Blank)');

    writeFileSync(join(root, 'used.txt'), 'x');
    await expect(rpc['global.projects.add']({ op: 'init', path: root })).rejects.toThrow('not an empty folder');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function backups() {
  const home = relayHome();
  const clock = { now: Date.UTC(2026, 11, 7, 9, 30, 0, 0) };
  const live = join(home, 'projects', 'p-a', 'project.db');
  const parents = () => {
    const db = new DatabaseSync(live, { readOnly: true });
    const ids = db.prepare('SELECT id FROM parent ORDER BY id').all().map((row) => row['id']);
    db.close();
    return ids;
  };
  return { home, clock, live, parents, store: new ProjectBackups({ home, now: () => clock.now }) };
}

test('a restore swaps inside the barrier after a safety snapshot, and only the newest 20 snapshots are kept', async () => {
  const { home, clock, live, parents, store } = backups();
  expect(await store.list('p-a')).toEqual([]);
  const [taken] = await store.create('p-a');
  expect(taken).toMatchObject({ id: '20261207-093000-000', at: clock.now });
  expect(taken!.bytes).toBeGreaterThan(0);

  const db = new DatabaseSync(live);
  db.exec('PRAGMA journal_mode = WAL; INSERT INTO parent (id) VALUES (2);');
  clock.now += 1_000;
  const swapped: string[] = [];
  const after = await store.restore('p-a', taken!.id, async (install) => {
    db.exec('INSERT INTO parent (id) VALUES (3)'); // a write the engine makes on its way down
    db.close(); // the engine stops inside the barrier
    swapped.push('stopped');
    await install();
    swapped.push('installed');
  });

  expect(swapped).toEqual(['stopped', 'installed']);
  expect(parents()).toEqual([1]);
  expect(existsSync(`${live}-wal`)).toBe(false);
  expect(after.map((backup) => backup.id)).toEqual(['20261207-093001-000', taken!.id]);
  // the safety snapshot holds the rows the restore replaced, up to the engine's last write
  await store.restore('p-a', '20261207-093001-000', (install) => install());
  expect(parents()).toEqual([1, 2, 3]);
  const dir = join(home, 'project-backups', 'p-a');
  for (let n = 0; n < 20; n++) copyFileSync(join(dir, `${taken!.id}.sqlite`), join(dir, `20250101-000000-${String(n).padStart(3, '0')}.sqlite`));
  const kept = await store.create('p-a');
  expect(kept).toHaveLength(20);
  expect(kept.map(({ id }) => id)).not.toContain('20250101-000000-000');
});

test('a damaged backup or a path outside the backups is refused before the engine is touched', async () => {
  const { home, parents, store } = backups();
  const dir = join(home, 'project-backups', 'p-a');
  await store.create('p-a');
  writeFileSync(join(dir, '20250101-000000-000.sqlite'), 'not a database');
  // sound as a file, but a child row points at a parent that is not there
  const orphaned = new DatabaseSync(join(dir, '20250202-000000-000.sqlite'));
  orphaned.exec('PRAGMA foreign_keys = OFF; CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT; CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id)) STRICT; INSERT INTO child VALUES (1, 99);');
  orphaned.close();
  let swaps = 0;
  const swap = async () => void swaps++;

  await expect(store.restore('p-a', '20250101-000000-000', swap)).rejects.toMatchObject({ code: 'invalid', message: /damaged/ });
  await expect(store.restore('p-a', '20250202-000000-000', swap)).rejects.toMatchObject({ code: 'invalid', message: /foreign_key_check/ });
  await expect(store.restore('p-a', '../../projects/p-b/project', swap)).rejects.toMatchObject({ code: 'invalid' });
  await expect(store.restore('p-a', '20240101-000000-000', swap)).rejects.toMatchObject({ code: 'notFound' });
  await expect(store.list('../projects')).rejects.toMatchObject({ code: 'invalid' });
  await expect(store.create('p-missing')).rejects.toMatchObject({ code: 'notFound' });
  expect(swaps).toBe(0);
  expect(parents()).toEqual([1]);
});

describe('host probe', () => {
  const service = { mode: 'native-direct', installed: false, enabled: false, running: false, unitName: null } as const;

  /** A host that has every tool except those in `missing`; `failing` names the commands (joined) that exit non-zero. */
  function probeOf(options: { missing?: string[]; failing?: string[]; sidecar?: boolean; signedIn?: string[]; existing?: string[] } = {}) {
    const missing = new Set(options.missing ?? []);
    const failing = new Set(options.failing ?? []);
    const run = vi.fn<RunCommand>(async (cmd, args) => {
      const ok = !missing.has(cmd) && !failing.has([cmd, ...args].join(' '));
      return { code: ok ? 0 : 1, output: ok ? `${cmd} 1.2.3\nmore` : 'nope' };
    });
    let subscriptions = (options.existing ?? []).map((providerKey) => ({ id: providerKey, providerKey, auth: { signedIn: true } }));
    const service$ = {
      list: () => subscriptions,
      add: vi.fn((input: { providerKey: string }) => void (subscriptions = [...subscriptions, { id: input.providerKey, providerKey: input.providerKey, auth: { signedIn: false } }])),
      probe: vi.fn(async (id?: string) => {
        subscriptions = subscriptions.map((subscription) => ({ ...subscription, auth: { signedIn: subscription.id === id ? (options.signedIn ?? []).includes(subscription.providerKey) : subscription.auth.signedIn } }));
        return { models: [], subscriptions };
      }),
      remove: vi.fn((id: string) => void (subscriptions = subscriptions.filter((subscription) => subscription.id !== id))),
    };
    let now = 1_000;
    const deps = { run, subscriptions: service$, labelOf: () => 'Label', sidecarConfigured: options.sidecar ?? false, service: async () => service, now: () => now } as unknown as HostProbeDeps;
    return { probe: new HostProbe(deps), run, subscriptions: service$, tick: (ms: number) => (now += ms) };
  }

  test('an AI CLI that is not signed in is taken out again, so nothing half-set-up is left behind', async () => {
    const { probe, subscriptions } = probeOf({ signedIn: [] });
    const { capabilities } = await probe.probe({ autoAdd: true });
    expect(subscriptions.add).toHaveBeenCalledTimes(4);
    expect(subscriptions.list()).toEqual([]);
    expect(capabilities.claude).toMatchObject({ state: 'needs_auth' });
  });
});

describe('local-docker-releases', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const REQUEST = { idempotencyKey: 'release-1.4.0', phase: 'push', registry: 'localhost:5000', image: 'relay/app', version: '1.4.0', commitId: 'abc1234def' } as const;

  /** A `docker` that records the environment it was run with, then fails. */
  function fakeDocker(): { path: string; seen: string } {
    dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const seen = join(dir, 'seen.txt');
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\nenv > '${seen}'\nexit 1\n`);
    chmodSync(join(bin, 'docker'), 0o755);
    return { path: bin, seen };
  }

  test('boot removes the credentials folders a killed server left behind', async () => {
    const stale = mkdtempSync(join(tmpdir(), 'relay-docker-cfg-'));
    dir = mkdtempSync(join(tmpdir(), 'local-releases-'));
    await LocalDockerReleases.boot({ projectPath: () => null, worktreesRoot: () => dir });
    expect(existsSync(stale)).toBe(false);
  });

  test('authenticated jobs reach the resolved daemon through a private config, and are refused for a remote context', async () => {
    const { path, seen } = fakeDocker();
    const env = { PATH: `${path}:/usr/bin:/bin`, RELAY_TOOL_TOKEN: 'secret' };
    // the context changes while Relay runs: each job asks again
    const endpoint = vi.fn<DockerEndpointSource>(async () => ({ env, remote: 'ssh://build-box' }));
    const auth = { username: 'u', password: 'p' };
    const options = { projectPath: () => dir, worktreesRoot: () => dir, env, endpoint };
    // a build needs a committed source: the last Docker command is then the authenticated `docker build`
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'Dockerfile'), 'FROM scratch\n');
    git('init', '-q');
    git('add', 'Dockerfile');
    git('commit', '-qm', 'source');

    const local = await LocalDockerReleases.boot(options);
    await expect(local.startReleaseJob('p-1', { ...REQUEST, auth })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('ssh://build-box') });
    endpoint.mockResolvedValue({ env: { ...env, DOCKER_HOST: 'unix:///desktop.sock' }, remote: null });
    const started = await local.startReleaseJob('p-1', { ...REQUEST, phase: 'build', commitId: git('rev-parse', 'HEAD'), auth });
    await vi.waitFor(async () => expect((await local.pollReleaseJob('p-1', started.jobId)).status).toBe('failed'));
    const environment = readFileSync(seen, 'utf8');
    expect(environment).toContain('DOCKER_HOST=unix:///desktop.sock');
    expect(environment).toMatch(/^DOCKER_CONFIG=.*relay-docker-cfg-/m);
    expect(environment).not.toContain('RELAY_TOOL_TOKEN');
    // one look-up per job: its image query and its build used the same daemon
    expect(endpoint).toHaveBeenCalledTimes(2);
  });
});

describe('native-updater', () => {
  let dir = '';
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const release = (tag: string) => ({ tag_name: tag, assets: [{ name: `relay-${tag}.tar.gz`, browser_download_url: 'https://x/t' }, { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/s' }] });

  function updater(overrides: Partial<NativeSelfUpdaterDeps> = {}, tag = 'v3.40.0') {
    dir = mkdtempSync(join(tmpdir(), 'native-updater-'));
    const fetchFn = vi.fn(async () => Response.json(release(tag))) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    let now = 0;
    const deps: NativeSelfUpdaterDeps = {
      layout: layoutOf({ RELAY_INSTALL_DIR: join(dir, 'install'), RELAY_GLOBAL_DB: join(dir, 'global.db') }, dir),
      mode: 'native-direct', version: '3.32.0', cliPath: '/cli.mjs', nodePath: '/node', port: () => 4170,
      fetchFn, exec: async () => ({ code: 0, stdout: '' }), now: () => now, ...overrides,
    };
    return { native: new NativeSelfUpdater(deps), fetchFn, tick: (ms: number) => (now += ms) };
  }

  test('busy comes from update.lock: a live holder blocks an update, a dead one never deadlocks it', async () => {
    const alive = new Set([4242]);
    const { native } = updater({ pidAlive: (pid) => alive.has(pid) });
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    writeFileSync(join(dir, 'install', 'update.lock'), '4242');
    expect((await native.status())?.busy).toBe(true);
    await expect(native.apply()).rejects.toThrow('An update is already in progress.');
    alive.clear(); // the detached apply exited early, leaving its lock behind
    expect((await native.status())?.busy).toBe(false);
    await expect(native.apply()).rejects.not.toThrow('already in progress');
  });

  test('a latest release that went backwards after the check is never applied', async () => {
    const exec = vi.fn(async () => ({ code: 0, stdout: '' }));
    const { native, fetchFn } = updater({ exec });
    mkdirSync(join(dir, 'install', 'current'), { recursive: true });
    expect((await native.status())?.updateAvailable).toBe(true);
    fetchFn.mockImplementation(async () => Response.json(release('v3.1.0')));
    await expect(native.apply()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('not newer') });
    expect(exec).not.toHaveBeenCalled();
  });

  test('overlapping backups run one after another, so neither clears the other\'s working folder, and a failed one frees the next', async () => {
    const home = relayHome();
    const backupsDir = scratch();
    const layout = { ...layoutOf({}, home), dataHome: home, backupsDir };
    const { native } = updater({ layout });
    mkdirSync(join(backupsDir, '.partial-abandoned'));

    await Promise.all([native.backup(), native.backup()]);
    expect(readdirSync(backupsDir).filter((name) => name.startsWith('.partial-'))).toEqual([]);
    expect(readdirSync(backupsDir)).toHaveLength(2);

    const garbled = join(home, 'projects', 'p-b', 'project.db');
    writeFileSync(garbled, 'not a database');
    const failed = native.backup();
    const next = failed.catch(() => rmSync(garbled)).then(() => native.backup());
    await expect(failed).rejects.toThrow('file is not a database');
    await next;
    expect(readdirSync(backupsDir)).toHaveLength(3);
  });
});
