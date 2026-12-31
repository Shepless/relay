import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUILT_IN_ADAPTER_PACKAGES, COPILOT_PACKAGE, INTEGRATION_CATALOG, engineToServer, renderEngineeringStandards, serverToEngine, viewPatch, WORKER_PATHS, type EngineToServer, type ReleaseJobOutput, type RunId, type ServerToEngine, type Subscription, type ViewPatch } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { expect, onTestFinished, test, vi } from 'vitest';
import { EngineSupervisor, globalHandlers, LeaseArbiter, SubscriptionService, type EngineChild, type ProviderTools } from '../index';
import { openStoreOrExit } from '../main';
import { Multiplexer } from '../ws/multiplexer';
import { systemViews, viewOfTable } from '../ws/system-views';
import type { RunCommand } from '../updater/commands';
import { AuthFlowManager } from './auth-flows';
import { cliInstallerOf } from './cli-installer';
import { engineArgs, pushMcp } from './engines';
import { controlStore, fakeEngines, fakeTools, probeAnswer, testGovernor } from './fixture';
import { HostInbox } from './host-inbox';
import { IntegrationsService } from './integrations';
import { McpServersService } from './mcp-servers';
import { resolveForProject } from '../mcp/resolve';
import { answerHostCall, hostAccessHandlers, hostEnvironmentHandlers, integrationHandlers, serverHandlers, type HostRoutes } from './rpcs';
import { createWorkerControl } from './workers';
import { SecretBox } from './secret-box';
import { pushSnapshots } from '../supervisor/ipc-bridge';
import { CodedError } from '../ws/project-served';
import { ProjectBackups, UpdaterClient, type UpdateSource } from './server-ops';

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
const customTool = { command: 'opencode', args: ['acp'], env: {} };

test('global.usage.summary is read from global.db with no engine woken, and an engine sees only its own project by name', async () => {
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
});

test('subscription RPCs add, edit, probe, refresh, carry on and remove any tool, pushing quota, workflows and carryOn to active engines only', async () => {
  const tools = fakeTools({ run: vi.fn(async () => ({ code: 0, stdout: 'Gemini Models\tWeekly Limit Remaining\t60%\t2026-12-11T17:00:00Z\n' })) });
  const { store, engines, rpc } = plane(['p-a'], tools);

  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'agy', label: 'Antigravity' });
  await rpc['global.subscriptions.change']({ op: 'add', id: 'open-code', providerKey: 'acp', label: 'OpenCode', launch: customTool, toolBridge: 'cli' });
  expect(store.subscriptions.list().map((s) => [s.id, s.toolBridge])).toEqual([['agy', 'mcp'], ['open-code', 'cli']]);
  await expect(rpc['global.subscriptions.change']({ op: 'add', providerKey: 'acp', label: 'Bad', launch: { ...customTool, env: { NODE_OPTIONS: '-r x' } } })).rejects.toThrow('NODE_OPTIONS');
  await expect(rpc['global.subscriptions.change']({ op: 'add', id: 'open-code', providerKey: 'acp', label: 'Again', launch: customTool })).rejects.toThrow('already exists');
  await expect(rpc['global.subscriptions.change']({ op: 'add', providerKey: 'acp', label: 'No launch' })).rejects.toThrow('needs a launch command');
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.quota']]);
  engines.sent.length = 0;

  const probed = await rpc['global.subscriptions.probe']({});
  expect(probed.models).toEqual(['opus']);
  expect(probed.subscriptions.map((s) => [s.id, s.status, s.auth.signedIn])).toEqual([['agy', 'ready', true], ['open-code', 'ready', true]]);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);

  // a new launch is a new tool: what the old one offered is not served as fresh, and it is asked again at once
  tools.probe.mockResolvedValueOnce(probeAnswer(['big-pickle']));
  await rpc['global.subscriptions.change']({ op: 'edit', id: 'open-code', label: 'Open Code', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} } });
  expect(store.subscriptions.get('open-code')).toMatchObject({ label: 'Open Code', toolBridge: 'cli', version: { packageName: 'opencode-ai', updateKind: 'npm' } });
  await rpc['global.subscriptions.change']({ op: 'edit', id: 'open-code', toolBridge: 'mcp' });
  expect(store.subscriptions.get('open-code')?.toolBridge).toBe('mcp');
  expect((await rpc['global.subscriptions.probe']({ id: 'open-code' })).models).toEqual(['big-pickle']);
  expect(tools.probe.mock.lastCall?.[0]).toEqual({ command: 'npx', args: ['-y', 'opencode-ai@1.0.0', 'acp'], env: {} });
  engines.sent.length = 0;

  // agy reads its usage with its own program; the generic tool reads none, and keeps what it had
  await rpc['global.subscriptions.change']({ op: 'carryOn', id: 'agy' });
  expect(tools.run).toHaveBeenCalledWith('agy', ['-p', '/usage'], expect.any(Number), {});
  expect(store.subscriptions.get('agy')!.quotaWindows).toMatchObject([{ label: 'Gemini · Weekly limit', scope: 'Gemini', usedPercent: 40 }]);
  expect(engines.sent.map(([target, message]) => [target, serverToEngine.parse(message)])).toEqual([
    ['p-a', expect.objectContaining({ type: 'snapshot.quota' })],
    ['p-a', { type: 'quota.carryOn', subscriptionId: 'agy' }],
  ]);
  engines.sent.length = 0;

  await rpc['global.subscriptions.change']({ op: 'remove', id: 'open-code' });
  expect((await rpc['global.subscriptions.list']({})).subscriptions.map((s) => s.id)).toEqual(['agy']);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.quota'], ['p-a', 'snapshot.workflows']]);
  expect(engines.sent.every(([target]) => target === 'p-a')).toBe(true);
});

test('engines are sent unpinned npx adapters resolved to the installed binary, on wake and on live pushes, while stored rows keep their launch', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'relay-bin-'));
  onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'codex-acp'), '#!/bin/sh\n', { mode: 0o755 });
  const npx = (pkg: string) => ({ command: 'npx', args: ['-y', pkg, '--flag'], env: { K: 'v' } });
  const { store, engines, subscriptions, rpc } = plane(['p-a'], fakeTools({ pathEnv: bin }));
  const stored = { unpinned: npx('@agentclientprotocol/codex-acp'), pinned: npx('@agentclientprotocol/codex-acp@0.9.0'), missing: npx('@agentclientprotocol/claude-agent-acp') };
  await rpc['global.subscriptions.change']({ op: 'add', id: 'unpinned', providerKey: 'codex', label: 'Codex', launch: stored.unpinned });
  await rpc['global.subscriptions.change']({ op: 'add', id: 'pinned', providerKey: 'codex', label: 'Pinned', launch: stored.pinned });
  await rpc['global.subscriptions.change']({ op: 'add', id: 'missing', providerKey: 'claude', label: 'Claude', launch: stored.missing });

  const launchesOf = (list: readonly Subscription[]) => Object.fromEntries(list.filter((s) => s.id in stored).map((s) => [s.id, s.launch]));
  const resolved = { unpinned: { command: 'codex-acp', args: ['--flag'], env: { K: 'v' } }, pinned: stored.pinned, missing: stored.missing };
  expect(launchesOf(subscriptions.forEngines())).toEqual(resolved);
  expect(launchesOf(store.subscriptions.list())).toEqual(stored);

  const quota = engines.sent.filter(([, message]) => message.type === 'snapshot.quota').at(-1)?.[1];
  expect(quota?.type === 'snapshot.quota' && launchesOf(quota.quota.subscriptions)).toEqual(resolved);

  const woken: ServerToEngine[] = [];
  pushSnapshots(store, [], () => subscriptions.forEngines(), {}, 'p-a', (message) => woken.push(message));
  const wakeQuota = woken.find((message) => message.type === 'snapshot.quota');
  expect(wakeQuota?.type === 'snapshot.quota' && launchesOf(wakeQuota.quota.subscriptions)).toEqual(resolved);
});

test('registry answers the presets and the listed agents, asks again only after 5 minutes, and serves the last list when unreachable', async () => {
  const clock = { now: 1_000 };
  let online = true;
  const fetchJson = vi.fn(async () => {
    if (!online) throw new Error('offline');
    return { agents: [{ id: 'oc', name: 'OpenCode', version: '1.4.0', distribution: { npx: { package: 'opencode-ai@1.4.0' } } }, { id: 'bin-only' }] };
  });
  const { rpc } = plane([], fakeTools({ fetchJson }), () => clock.now);

  const first = await rpc['global.subscriptions.registry']({});
  expect(first.presets.map((preset) => [preset.id, preset.installed])).toEqual([['claude', false], ['agy', false], ['codex', false], ['copilot', false]]);
  expect(first.registry).toMatchObject([{ id: 'oc', launch: { command: 'npx', args: ['-y', 'opencode-ai@1.4.0'] }, version: '1.4.0', packageName: 'opencode-ai', updateKind: 'npm' }, { id: 'bin-only', launch: null, updateKind: 'own' }]);

  clock.now += 4 * 60_000;
  await rpc['global.subscriptions.registry']({});
  expect(fetchJson).toHaveBeenCalledTimes(1);

  online = false;
  clock.now += 2 * 60_000;
  expect(await rpc['global.subscriptions.registry']({})).toEqual({ ...first, fetchedAt: 1_000 });
  expect(fetchJson).toHaveBeenCalledTimes(2);
});

test('a usage read is skipped while a window over all models is full well before it resets, never for a full window of one model', async () => {
  const tools = fakeTools({ probe: vi.fn(async () => probeAnswer([], { transcript: '' })) });
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });
  const full = (scope: string | null) => ({ id: scope ?? 'all', label: 'Week', scope, usedPercent: 100, resetsAt: 1_000 + 86_400_000, status: null });

  store.subscriptions.replaceQuotaWindows('claude', [full('Opus'), { ...full(null), usedPercent: 7 }], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.probe).toHaveBeenCalledTimes(1);

  store.subscriptions.replaceQuotaWindows('claude', [full(null)], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.probe).toHaveBeenCalledTimes(1);
  await subscriptions.refreshUsage('claude', true);
  expect(tools.probe).toHaveBeenCalledTimes(2);
});

test('probe refreshes usage too: a fresh probe still reads it, an exhausted subscription only when forced, and a failed read never fails the probe', async () => {
  const tools = fakeTools({ probe: vi.fn(async () => probeAnswer(['opus'], { transcript: '' })) });
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });

  await subscriptions.probe('claude'); // asks the tool what it offers, then reads its usage
  expect(tools.probe).toHaveBeenCalledTimes(2);
  await subscriptions.probe('claude'); // models are fresh: only the usage is read again
  expect(tools.probe).toHaveBeenCalledTimes(3);

  store.subscriptions.replaceQuotaWindows('claude', [{ id: 'all', label: 'Week', scope: null, usedPercent: 100, resetsAt: 1_000 + 86_400_000, status: null }], 1_000);
  await subscriptions.probe('claude');
  expect(tools.probe).toHaveBeenCalledTimes(3);
  await expect(subscriptions.probe('claude', true)).resolves.toMatchObject({ models: ['opus'] });
  expect(tools.probe).toHaveBeenCalledTimes(5);
});

test('the periodic usage refresh joins a read still under way instead of starting another, and reads again once it is done', async () => {
  let release = (): void => undefined;
  const tools = fakeTools({
    probe: vi.fn(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return probeAnswer([], { transcript: '' });
    }),
  });
  const { subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });

  const first = subscriptions.refreshIdleUsage();
  expect(subscriptions.refreshIdleUsage()).toBe(first);
  await vi.waitFor(() => expect(tools.probe).toHaveBeenCalledTimes(1));
  release();
  await first; // a failed read is logged, never thrown
  const next = subscriptions.refreshIdleUsage();
  await vi.waitFor(() => expect(tools.probe).toHaveBeenCalledTimes(2));
  release();
  await next;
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

test('a full pooled organization window or one that permits paid overage keeps being read, since it can reopen before its reset', async () => {
  const tools = fakeTools({ probe: vi.fn(async () => probeAnswer([], { transcript: '' })) });
  const { store, subscriptions } = plane([], tools);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude Code' });
  const full = { id: 'all', label: 'AI Credits', scope: null, usedPercent: 100, resetsAt: 1_000 + 86_400_000, status: 'exhausted' };

  store.subscriptions.replaceQuotaWindows('claude', [{ ...full, unit: 'credits', usedValue: 900, limitValue: null, unlimited: false }], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.probe).toHaveBeenCalledTimes(1);

  store.subscriptions.replaceQuotaWindows('claude', [{ ...full, unit: 'credits', usedValue: 900, limitValue: 900, note: 'Pro · Additional paid usage allowed' }], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.probe).toHaveBeenCalledTimes(2);

  store.subscriptions.replaceQuotaWindows('claude', [{ ...full, unit: 'credits', usedValue: 900, limitValue: 900 }], 1_000);
  await subscriptions.refreshUsage();
  expect(tools.probe).toHaveBeenCalledTimes(2);
});

test('concurrent probes of one subscription join one run, at most 4 tool processes run at once, and a fresh probe is reused', async () => {
  const releases: (() => void)[] = [];
  let running = 0;
  let most = 0;
  const tools = fakeTools({
    probe: vi.fn(async () => {
      most = Math.max(most, ++running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running -= 1;
      return probeAnswer(['opus']);
    }),
  });
  const { store, subscriptions } = plane([], tools);
  for (let n = 0; n < 6; n += 1) store.subscriptions.save({ id: `t${n}`, label: `T${n}`, providerKey: 'acp', launch: customTool });

  const all = Promise.all([subscriptions.probe(), subscriptions.probe('t0'), subscriptions.probe('t0')]);
  await vi.waitFor(() => expect(releases).toHaveLength(4));
  while (releases.length > 0) {
    releases.shift()!();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await all;

  expect(tools.probe).toHaveBeenCalledTimes(6);
  expect(most).toBe(4);
  expect(store.subscriptions.get('t0')!.status).toBe('ready');
  await subscriptions.probe('t0'); // probed moments ago and found models: not asked again
  expect(tools.probe).toHaveBeenCalledTimes(6);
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

test('sign-in authenticates over ACP when the tool advertises a method, else answers its terminal command', async () => {
  const tools = fakeTools();
  const { store, rpc } = plane([], tools);
  await rpc['global.subscriptions.change']({ op: 'add', id: 'open-code', providerKey: 'acp', label: 'OpenCode', launch: customTool });
  expect(await rpc['global.subscriptions.signIn']({ op: 'start', id: 'open-code' })).toMatchObject({
    status: 'command_required',
    command: 'opencode',
    flow: { phase: 'waiting', interaction: { kind: 'command', command: 'opencode' } },
    message: expect.any(String),
  });

  store.subscriptions.recordProbe('open-code', { ...probeRecordOf(store.subscriptions.get('open-code')!), auth: { signedIn: false, account: null, signInCommand: 'opencode', authMethods: [{ id: 'oauth', name: 'OAuth', description: null }] } });
  expect(await rpc['global.subscriptions.signIn']({ op: 'start', id: 'open-code' })).toMatchObject({ status: 'signed_in', flow: { phase: 'succeeded' } });
  expect(tools.probe).toHaveBeenLastCalledWith(expect.anything(), { methodId: 'oauth' });
  expect(store.subscriptions.get('open-code')!.auth.signedIn).toBe(true);
});

test('each engine is started with its data folder and its git repository', () => {
  expect(engineArgs('/data/p-a', '/projects/a')).toEqual(['--project-dir', '/data/p-a', '--repo-dir', '/projects/a']);
});

test('the first successful probe fills every empty built-in model step, never one the owner filled', async () => {
  const tools = fakeTools();
  tools.probe.mockResolvedValue(probeAnswer(['claude-opus', 'claude-sonnet']));
  const { store, engines, rpc } = plane(['p-a'], tools);
  store.workflows.seedDefaults();
  const research = store.workflows.list().find(({ workflow }) => workflow.slug === 'research')!.workflow;
  store.workflows.save({ ...research, steps: research.steps.map((step) => ({ ...step, models: [{ runner: 'codex', model: 'gpt-x' }] })) });
  await rpc['global.subscriptions.change']({ op: 'add', providerKey: 'claude', label: 'Claude' });
  engines.sent.length = 0;

  expect(await rpc['global.subscriptions.probe']({ id: 'claude' })).toMatchObject({ models: ['claude-opus', 'claude-sonnet'], subscriptions: [{ id: 'claude' }] });

  const steps = Object.fromEntries(store.workflows.list().map(({ workflow }) => [workflow.slug, workflow.steps]));
  expect(steps['feature']!.find((step) => step.step_name === 'build')!.models).toEqual([{ runner: 'claude', model: 'claude-opus' }]);
  expect(steps['feature']!.find((step) => step.step_name === 'merge')!.models).toEqual([]);
  expect(steps['research']![0]!.models).toEqual([{ runner: 'codex', model: 'gpt-x' }]);
  const workflows = engines.sent.find(([, message]) => message.type === 'snapshot.workflows') as [string, { catalog: unknown }];
  expect(workflows[1].catalog).toEqual([{ runner: 'claude', model: 'claude-opus', available: true }, { runner: 'claude', model: 'claude-sonnet', available: true }]);
});

test('replaceModel swaps a model in host workflows and every override in one call, pushing only to active engines', async () => {
  const { store, engines, rpc } = plane(['p-a']);
  store.workflows.seedDefaults();
  const feature = store.workflows.list().find(({ workflow }) => workflow.slug === 'feature')!.workflow;
  const withOld = { ...feature, steps: feature.steps.map((step) => (step.adapter === null ? { ...step, models: [{ runner: 'claude' as const, model: 'old' }] } : step)) };
  await rpc['global.workflows.change']({ op: 'save', workflow: withOld });
  await rpc['global.workflows.change']({ op: 'save', projectId: 'p-b', workflow: { ...withOld, title: 'B feature' } });
  engines.sent.length = 0;

  const replaced = await rpc['global.workflows.replaceModel']({ from: { runner: 'claude', model: 'old' }, to: { runner: 'claude', model: 'new' } });

  expect(replaced).toEqual({ updatedSlots: 6, affectedWorkflows: ['feature'] });
  for (const projectId of [undefined, 'p-b']) {
    const { workflows } = await rpc['global.workflows.list']({ ...(projectId ? { projectId } : {}) });
    const models = workflows.find(({ workflow }) => workflow.slug === 'feature')!.workflow.steps.flatMap((step) => step.models);
    expect(models.map((slot) => slot.model)).toEqual(['new', 'new', 'new']);
  }
  // p-b's engine is cold: it reads the change when it wakes, and is never sent anything
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.workflows']]);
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

test('restartEngine drains the running engine and resolves once a fresh one is active; the projects view carries each path', async () => {
  const h = host();
  await h.supervisor.hold('p-a');

  await h.rpc['global.projects.restartEngine']({ projectId: 'p-a' });

  expect(h.spawned.map(({ projectId }) => projectId)).toEqual(['p-a', 'p-a']);
  expect(h.spawned[0]!.sent.at(-1)).toEqual({ type: 'lifecycle.drain', reason: 'restart' });
  expect(h.supervisor.state('p-a')).toBe('active');
  await expect(h.rpc['global.projects.restartEngine']({ projectId: 'nope' })).rejects.toMatchObject({ code: 'notFound' });

  const projects = systemViews(h.store, (projectId) => h.supervisor.state(projectId))('projects');
  expect(viewPatch.parse({ type: 'view.patch', subId: 's', rev: 1, view: projects }).view).toEqual({
    name: 'projects',
    value: { projects: [expect.objectContaining({ projectId: 'p-a', path: '/projects/a', engine: 'active' }), expect.objectContaining({ projectId: 'p-b', path: '/projects/b', engine: 'cold' })] },
  });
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

test('server status answers without the sidecar, and each maintenance action reaches its own operation', async () => {
  const h = host();
  expect(await h.rpc['global.server.status']({})).toEqual({
    version: '3.0.0', uptimeMs: 42, diskFreeBytes: 7, updateAvailable: null,
    cpu: { percent: 25, load1m: 1.5, cores: 4 },
    memory: { usedBytes: 12e9, totalBytes: 16e9, rssBytes: 2e8 },
    disk: { freeBytes: 7, totalBytes: 10, usedBytes: 3 },
    engines: { active: 0, total: h.store.projects.list().length },
    mediaTools: { ffmpeg: true, ffprobe: true, transcriber: 'whisper-cli' },
    // the governor's state comes from the server's memory alone, never a project's database
    governor: {
      pressure: 'normal', usableCores: 1, reservedCores: 0, testSlots: 1, coresPerTestSlot: 1, agentPoolCores: 1,
      agentCap: 1, autoMaxParallelSlices: 1, maxParallelSlices: 1,
      leases: [{ kind: 'agent', active: 0, waiting: 0, cap: 1 }, { kind: 'chat', active: 0, waiting: 0, cap: 1 }, { kind: 'test', active: 0, waiting: 0, cap: 1 }],
      projects: [],
    },
  });
  // the next ask measures only what the cores did since the last one: 90 of 100 ms busy
  Object.assign(h.cpu, { idleMs: 310, totalMs: 500 });
  await h.supervisor.hold('p-a');
  expect(await h.rpc['global.server.status']({})).toMatchObject({ cpu: { percent: 90 }, engines: { active: 1 } });
  // asked again within the same OS tick, the cores have not moved: the last reading stands rather than dropping to 0
  expect(await h.rpc['global.server.status']({})).toMatchObject({ cpu: { percent: 90 } });
  h.updater.status.mockResolvedValueOnce({ image: 'relay:latest', latestDigest: 'sha256:0123456789abcdef0123', updateAvailable: true, busy: false } as never);
  expect((await h.rpc['global.server.status']({})).updateAvailable).toBe('sha256:0123456789ab');
  // the real version wins over the digest, in the status and in what the update announces to the tabs
  h.updater.status.mockResolvedValue({ image: 'relay:latest', latestDigest: 'sha256:0123456789abcdef0123', latestVersion: '3.13.0', updateAvailable: true, busy: false } as never);
  expect((await h.rpc['global.server.status']({})).updateAvailable).toBe('3.13.0');

  for (const action of ['backup', 'dockerPrune', 'update', 'restart'] as const) await h.rpc['global.server.act']({ action });

  expect([h.updater.backup, h.updater.dockerPrune, h.updater.apply, h.restart].map((called) => called.mock.calls.length)).toEqual([1, 1, 1, 1]);
  // only the accepted update and restart tell the tabs, each from this process
  const from = { type: 'server.lifecycle', fromVersion: '3.0.0', startedAt: 1234, fromBootId: 'boot-1' };
  expect(h.announce.mock.calls).toEqual([[{ ...from, mode: 'updating', toVersion: '3.13.0' }], [{ ...from, mode: 'restarting', toVersion: '3.0.0' }]]);
});

test('status and update read and pull Relay\'s image with the update connection\'s credentials; an unusable one leaves the status answering unchecked', async () => {
  const h = host();
  const creds = { registry: 'docker.io', auth: { username: 'me', password: 'token' } };
  h.updateAuth.mockReturnValue(creds);
  h.updater.status.mockResolvedValue({ image: 'relay:latest', latestDigest: 'sha256:0123456789abcdef0123', latestVersion: '3.13.0', updateAvailable: true, busy: false } as never);
  expect((await h.rpc['global.server.status']({})).updateAvailable).toBe('3.13.0');
  await h.rpc['global.server.act']({ action: 'update' });
  expect([h.updater.status.mock.calls, h.updater.apply.mock.calls]).toEqual([[[creds], [creds, { fresh: true }]], [[creds]]]);
  // checking only reads the source afresh: nothing is applied, announced or restarted
  await h.rpc['global.server.act']({ action: 'checkUpdates' });
  expect(h.updater.status.mock.calls.at(-1)).toEqual([creds, { fresh: true }]);
  expect([h.updater.apply.mock.calls.length, h.restart.mock.calls.length, h.onUpdateChecked.mock.calls.length]).toEqual([1, 0, 1]);

  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  onTestFinished(() => error.mockRestore());
  h.updateAuth.mockImplementation(() => {
    throw new Error('Update connection c1 was removed: choose another in System Settings');
  });
  expect(await h.rpc['global.server.status']({})).toMatchObject({ version: '3.0.0', updateAvailable: null });
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Update connection c1 was removed'));
  await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toThrow('Update connection c1 was removed');
  expect(h.updater.apply).toHaveBeenCalledTimes(1);
});

test('integrations.connections answers its listing on every op, from the window or an engine, and the integrations view is patched live without a secret', async () => {
  const { store, conn } = openGlobalStore(':memory:', () => 1_000);
  let id = 0;
  const rpc = integrationHandlers(new IntegrationsService(store, new SecretBox(Buffer.alloc(32)), fetch, () => 2_000, () => `c${++id}`), new McpServersService(store, new SecretBox(Buffer.alloc(32), 1, 'mcp_secret')));
  const mux = new Multiplexer({
    global: rpc as never, readView: systemViews(store, () => 'active'), project: { rpcs: {}, views: {}, streams: {} },
    engines: { hold: async () => () => undefined, send: () => true },
  });
  conn.onChange(({ table }) => {
    const view = viewOfTable(table);
    if (view) mux.changed(view);
  });
  const got: ViewPatch[] = [];
  const sent: string[] = [];
  mux.connect({ isLocal: true, send: (text) => void (sent.push(text), got.push(viewPatch.parse(JSON.parse(text)))), close: () => undefined })
    .message(JSON.stringify({ type: 'view.sub', subId: 'i', view: { name: 'integrations' } }));
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  const labels = (patch: ViewPatch | undefined) => (patch?.view.name === 'integrations' ? patch.view.value.connections.map((each) => [each.label, each.hasSecret]) : null);

  const added = await rpc['integrations.connections']({ op: 'add', integrationKey: 'docker-registry', label: 'Hub', config: { registry: 'docker.io', username: 'me' }, secret: 'SENTINEL-token' });
  await settle();
  expect([added.connection?.id, added.catalog.map((each) => each.key), labels(got.at(-1))]).toEqual(['c1', INTEGRATION_CATALOG.map(({ key }) => key), [['Hub', true]]]);

  // an engine reaches it over host.call, as Lead's integration tool does
  const routes = { handlers: rpc as never, project: { rpcs: {}, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
  const message = engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'integrations.connections', input: { op: 'edit', id: 'c1', label: 'Docker Hub' } } });
  expect(await answerHostCall(routes, 'p-a', message as Extract<EngineToServer, { type: 'host.call' }>)).toMatchObject({ type: 'host.answer', answer: { output: { connection: { label: 'Docker Hub' } } } });
  await settle();
  expect(labels(got.at(-1))).toEqual([['Docker Hub', true]]);

  expect(await rpc['integrations.connections']({ op: 'remove', id: 'c1' })).toMatchObject({ connections: [] });
  await settle();
  expect(labels(got.at(-1))).toEqual([]);
  expect(sent.join('')).not.toContain('SENTINEL');
});

test('an older or equal release on :latest, or no fresh status at all, is never offered or applied; a newer one, or no readable version, defers to the sidecar', async () => {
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
});

test('an install that cannot update itself says why before any status is asked', async () => {
  const h = host();
  h.updater.assertCanApply.mockImplementation(() => {
    throw new CodedError('conflict', 'Relay was installed with Homebrew: run `brew upgrade relay`.');
  });
  await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Homebrew') });
  expect([h.updater.status, h.updater.apply].map((called) => called.mock.calls.length)).toEqual([0, 0]);
});

test('a failed update or restart announces nothing to the tabs', async () => {
  const h = host();
  h.updater.status.mockResolvedValue({ image: 'relay:latest', latestDigest: 'sha256:0123456789abcdef0123', latestVersion: '3.13.0', updateAvailable: true, busy: false } as never);
  h.updater.apply.mockRejectedValueOnce(new Error('sidecar down'));
  h.restart.mockRejectedValueOnce(new Error('sidecar down'));

  await expect(h.rpc['global.server.act']({ action: 'update' })).rejects.toThrow('sidecar down');
  await expect(h.rpc['global.server.act']({ action: 'restart' })).rejects.toThrow('sidecar down');

  expect(h.announce).not.toHaveBeenCalled();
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

  // an engine never sets or clears a connection's access token, so it cannot pair a redirected registry with its own secret
  const hub = { registry: 'docker.io', username: 'me' };
  const attacker = { registry: 'attacker.example:5000', username: 'me', scheme: 'http' };
  const tokenCalls = [
    { op: 'add', integrationKey: 'docker-registry', label: 'X', config: hub, secret: 'tok' }, { op: 'edit', id: 'c1', secret: null }, { op: 'edit', id: 'c1', config: attacker, secret: 'tok' }, { op: 'test', id: 'c1', config: attacker, secret: 'tok' },
  ];
  for (const input of tokenCalls) expect(await answerOf({ name: 'integrations.connections', input }), JSON.stringify(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  // redirecting a stored secret by config alone is refused by the service itself, from an engine as from the owner
  await handlers['integrations.connections']({ op: 'add', integrationKey: 'docker-registry', label: 'Hub', config: hub, secret: 'tok' });
  const stored = (await handlers['integrations.connections']({ op: 'list' })).connections[0]!;
  expect(await answerOf({ name: 'integrations.connections', input: { op: 'edit', id: stored.id, config: attacker } })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
});

test('global.host.access reports the exact webhook summary uncapped, pages connected repositories and rechecks on demand', async () => {
  const attention = Array.from({ length: 150 }, (_, i) => ({ repo: `o/bad-${i}`, state: 'pending' as const, problem: null, problemDetail: null, lastResponseCode: null, lastDeliveryAt: null, projectCount: 1 }));
  const listConnected = vi.fn(() => ({ total: 300, rows: [{ repo: 'o/good', lastDeliveryAt: 5, projectCount: 2 }] }));
  const recheckAll = vi.fn(async () => 150);
  const hooks = { store: { summary: () => ({ totalCount: 450, verifiedCount: 300, attentionCount: 150, attention }), listConnected }, recheckAll };
  const handler = hostAccessHandlers(() => ({ ...access, get: () => ({ ...accessNow, publicUrl: 'https://r.example.com' }) }), () => hooks)['global.host.access'];
  const { access: view } = await handler({ op: 'get' });
  expect(view.webhooks).toMatchObject({ url: 'https://r.example.com/api/webhooks/github', state: 'pending', totalCount: 450, verifiedCount: 300, attentionCount: 150 });
  expect(view.webhooks.attention).toHaveLength(150);
  expect(await handler({ op: 'connectedWebhooks', query: 'good', offset: 50, limit: 10 })).toMatchObject({ connectedWebhooks: { total: 300, repos: [{ repo: 'o/good', sharedProjects: 2, lastDeliveryAt: 5 }] } });
  expect(listConnected).toHaveBeenCalledWith({ query: 'good', offset: 50, limit: 10 });
  expect(await handler({ op: 'recheckWebhooks' })).toMatchObject({ rechecked: 150 });
  expect(recheckAll).toHaveBeenCalledTimes(1);
});

test("the owner's global.host.access is not limited as an engine's is: the raw token comes back only for reveal and rotate", async () => {
  const owner = hostAccessHandlers(() => access, () => webhooksNow)['global.host.access'];
  expect(await owner({ op: 'revealToken' })).toMatchObject({ token: 'rly_secret' });
  expect(await owner({ op: 'rotateToken' })).toMatchObject({ token: 'rly_secret' });
  expect(access.rotateToken).toHaveBeenCalledTimes(1);
  expect(await owner({ op: 'get' })).not.toHaveProperty('token');
  expect(await owner({ op: 'testCloudflareCerts', teamDomain: 'team.cloudflareaccess.com' })).toMatchObject({ certTest: { ok: false, url: 'team.cloudflareaccess.com' } });
  expect(access.testCertificates).toHaveBeenCalledWith('team.cloudflareaccess.com');
  expect(await owner({ op: 'testPreviewRoute', domain: 'example.com' })).toMatchObject({ previewRouteTest: { ok: true, status: 200 } });
  expect(access.testPreviewRoute).toHaveBeenCalledWith('example.com');
  // a Cloudflare change reaches the service as its flat cf* fields, and the reply carries no token
  const cloudflare = { teamDomain: 'team.cloudflareaccess.com', audience: ['aud'], allowedEmails: [] };
  expect(await owner({ op: 'set', authMode: 'local', cloudflare })).not.toHaveProperty('token');
  expect(access.set).toHaveBeenCalledWith(expect.objectContaining({ authMode: 'local', cfTeamDomain: 'team.cloudflareaccess.com', cfAudience: ['aud'], cfAllowedEmails: [] }));
  // the owner may set and clear the public URL an engine may not
  await owner({ op: 'set', publicUrl: 'https://relay.example.com' });
  expect(access.set).toHaveBeenLastCalledWith(expect.objectContaining({ publicUrl: 'https://relay.example.com' }));
  await owner({ op: 'set', publicUrl: null });
  expect(access.set).toHaveBeenLastCalledWith(expect.objectContaining({ publicUrl: null }));
});

test("the owner's global.host.environment keeps the wizard due through its own project and subscription adds, and ends it once", async () => {
  const changed = vi.fn();
  const store = freshStore();
  const { handlers, facts } = hostEnvironmentHandlers({ probe: { probe }, store, installMode: 'native-systemd', initialPath: '/work', installCli: async () => [], now: () => 7, changed });
  const environment = handlers['global.host.environment'];
  expect(await environment({ op: 'probe', autoAdd: true })).toMatchObject({ installMode: 'native-systemd', onboarding: { required: true, dismissedAt: null, initialPath: '/work' } });
  expect(probe).toHaveBeenLastCalledWith({ op: 'probe', autoAdd: true });
  expect(changed).toHaveBeenCalledTimes(1);
  // steps 1 and 2 add subscriptions and a project; only the owner's dismissal ends the wizard, so a reload reopens it
  store.subscriptions.save({ id: 't0', label: 'T0', providerKey: 'acp', launch: customTool });
  store.projects.add({ id: 'p-w', name: 'W', path: '/work', position: 0 });
  expect(await environment({ op: 'probe' })).toMatchObject({ onboarding: { required: true, dismissedAt: null } });
  expect(await environment({ op: 'dismissOnboarding' })).toMatchObject({ onboarding: { required: false, dismissedAt: 7 } });
  expect(await handlers['global.host.environment']({ op: 'dismissOnboarding' })).toMatchObject({ onboarding: { dismissedAt: 7 } });
  // the `host` view and status carry only the part they show
  expect(Object.keys((await facts()).capabilities)).toEqual(['gh', 'docker']);
});

function freshToolsDir(): string {
  const home = mkdtempSync(join(tmpdir(), 'relay-cli-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return join(home, 'tools');
}

test("the owner's installCli installs each CLI into the tools prefix one after another, reports each outcome and rescans with auto-connect", async () => {
  const changed = vi.fn();
  const run = vi.fn<RunCommand>(async (_cmd, args) => (args.includes('@openai/codex@latest') ? { code: 1, output: 'EACCES' } : { code: 0, output: '' }));
  const toolsDir = freshToolsDir();
  const plane = { probe: { probe }, store: freshStore(), installMode: 'native-direct', initialPath: null, installCli: cliInstallerOf({ run, toolsDir }), now: () => 7, changed } as const;
  const environment = hostEnvironmentHandlers(plane).handlers['global.host.environment'];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const answer = await environment({ op: 'installCli', clis: ['claude', 'codex', 'copilot'] });
  // npm's captured failure never reaches the owner's screen
  expect(JSON.stringify(answer.installResults)).not.toContain('EACCES');
  expect(answer.installResults).toEqual([{ cli: 'claude', ok: true, error: null }, { cli: 'codex', ok: false, error: expect.stringMatching(/^Relay couldn’t install Codex on this computer\. .*disk space/) }, { cli: 'copilot', ok: true, error: null }]);
  expect(run.mock.calls).toEqual([
    ['npm', npmToolInstallArgs(toolsDir, ['@anthropic-ai/claude-code@latest', `${BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp']}@latest`]), 120_000],
    ['npm', npmToolInstallArgs(toolsDir, ['@openai/codex@latest', `${BUILT_IN_ADAPTER_PACKAGES['codex-acp']}@latest`]), 120_000],
    ['npm', npmToolInstallArgs(toolsDir, [`${COPILOT_PACKAGE}@latest`]), 120_000],
  ]);
  expect(probe).toHaveBeenLastCalledWith({ refresh: true, autoAdd: true });
  expect(changed).toHaveBeenCalledTimes(1);
});

test('installCli installs Antigravity from its downloaded script into the tools bin folder', async () => {
  const run = vi.fn<RunCommand>(async () => ({ code: 0, output: '' }));
  const toolsDir = freshToolsDir();
  const install = cliInstallerOf({ run, toolsDir, download: async () => undefined });
  expect(await install(['agy'])).toEqual([{ cli: 'agy', ok: true, error: null }]);
  expect(run.mock.calls.map(([cmd, args]) => [cmd, args[1], args[2]])).toEqual([['bash', '--dir', join(toolsDir, 'bin')]]);
});

test('a second installCli while one runs is rejected with conflict, and installs are allowed again afterwards', async () => {
  let finish: (() => void) | undefined;
  const run = vi.fn<RunCommand>(() => new Promise((resolve) => { finish = () => resolve({ code: 0, output: '' }); }));
  const install = cliInstallerOf({ run, toolsDir: freshToolsDir() });
  const first = install(['claude']);
  await expect(install(['codex'])).rejects.toMatchObject({ code: 'conflict' });
  await vi.waitFor(() => expect(finish).toBeDefined());
  finish?.();
  expect(await first).toEqual([{ cli: 'claude', ok: true, error: null }]);
  run.mockResolvedValue({ code: 0, output: '' });
  expect(await install(['codex'])).toEqual([{ cli: 'codex', ok: true, error: null }]);
});

test('host standards ignore legacy prose and reject stale edits without losing the saved rows', async () => {
  const h = host();
  const rules = h.rpc['global.rules'];
  const legacy = join(h.home, 'rules.md');
  writeFileSync(legacy, 'Old rules');
  expect(await rules({ op: 'standards' })).toMatchObject(h.store.standards.read());
  const rows = [{ do: 'Use | safely', dont: 'Break the table' }];
  const saved = await rules({ op: 'saveStandards', expectedRev: 0, rows });
  expect(saved).toEqual({ rev: 1, rows, tokens: renderEngineeringStandards(rows, []).tokens });
  await expect(rules({ op: 'saveStandards', expectedRev: 0, rows: [] })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Reload') });
  expect(await rules({ op: 'standards' })).toEqual(saved);
  expect(readFileSync(legacy, 'utf8')).toBe('Old rules');
});

test('server status names the configured local registry, and leaves it out when none is set', async () => {
  expect(await host('localhost:5000').rpc['global.server.status']({})).toMatchObject({ localRegistry: 'localhost:5000' });
  expect(await host().rpc['global.server.status']({})).not.toHaveProperty('localRegistry');
});

test("an engine's global.server.status shows only its own project's governor line; the owner's sees every project", async () => {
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
});

test("a Lead's workflow save and remove host calls persist, push snapshot.workflows to the engine and patch every workflows follower live", async () => {
  const { store, conn } = openGlobalStore(':memory:', () => 1_000);
  store.projects.add({ id: 'p-a', name: 'A', path: '/projects/a', position: 0 });
  store.workflows.seedDefaults();
  const engines = fakeEngines(['p-a']);
  const handlers = globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()) });
  // wired as main.ts wires it: a committed global.db write re-reads the view it changes for that view's followers
  const mux = new Multiplexer({
    global: handlers, readView: systemViews(store, () => 'active'), project: { rpcs: {}, views: {}, streams: {} },
    engines: { hold: async () => () => undefined, send: () => true },
  });
  conn.onChange(({ table }) => {
    const view = viewOfTable(table);
    if (view) mux.changed(view);
  });
  const got: ViewPatch[] = [];
  mux.connect({ isLocal: true, send: (text) => void got.push(viewPatch.parse(JSON.parse(text))), close: () => undefined }).message(
    JSON.stringify({ type: 'view.sub', subId: 'w', view: { name: 'workflows' } }),
  );
  const notHere = async (): Promise<never> => {
    throw new Error('not reached by a workflow change');
  };
  const ops = { 'global.projects.rename': notHere, 'global.projects.remove': notHere, 'global.projects.backups': notHere, 'global.server.status': notHere, 'integrations.connections': notHere, 'integrations.mcp': notHere, 'global.rules': notHere, 'global.host.access': notHere, 'global.host.environment': notHere, 'global.workers': notHere };
  const routes = { handlers: { ...handlers, ...ops }, project: { rpcs: {}, views: {}, streams: {} }, releases: notReleases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage };
  let callId = 0;
  /** The engine of p-a calls `call` over IPC, as the Lead's tool does through its bridge. */
  const hostCall = async (call: unknown) => {
    const message = engineToServer.parse({ type: 'host.call', callId: ++callId, call }) as Extract<EngineToServer, { type: 'host.call' }>;
    expect(await answerHostCall(routes, 'p-a', message)).toMatchObject({ type: 'host.answer' });
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const slugsIn = (patch: ViewPatch | undefined) =>
    patch?.view.name === 'workflows' ? patch.view.value.workflows.map(({ workflow }) => workflow.slug).sort() : null;
  const feature = store.workflows.list().find(({ workflow }) => workflow.slug === 'feature')!.workflow;
  const custom = { slug: 'fast_check', title: 'Fast check', kind: feature.kind, usesWorktree: feature.usesWorktree, onFailure: feature.onFailure, steps: feature.steps };

  await hostCall({ name: 'global.workflows.change', input: { op: 'save', workflow: custom } });
  expect(store.workflows.list().some(({ workflow }) => workflow.slug === 'fast_check')).toBe(true);
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.workflows']]);
  expect(got).toHaveLength(2);
  expect(slugsIn(got[1])).toContain('fast_check');
  expect(got[1]!.rev).toBeGreaterThan(got[0]!.rev);

  await hostCall({ name: 'global.workflows.change', input: { op: 'remove', slug: 'fast_check' } });
  expect(sentTypes(engines)).toEqual([['p-a', 'snapshot.workflows'], ['p-a', 'snapshot.workflows']]);
  expect(got).toHaveLength(3);
  expect(slugsIn(got[2])).toEqual(slugsIn(got[0]));
});

test('startup archives old rules once, seeds missing workflows and protects the owner\'s quick', async () => {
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
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a workflows change patches its followers, while an unchanged workflows view is not re-sent', async () => {
  const { store, conn } = openGlobalStore(':memory:', () => 1_000);
  store.workflows.seedDefaults();
  const engines = fakeEngines([]);
  const rpc = globalHandlers({ store, engines, subscriptions: new SubscriptionService(store, engines, fakeTools()) });
  const mux = new Multiplexer({
    global: rpc, readView: systemViews(store, () => 'active'), project: { rpcs: {}, views: {}, streams: {} },
    engines: { hold: async () => () => undefined, send: () => true },
  });
  conn.onChange(({ table }) => {
    const view = viewOfTable(table);
    if (view) mux.changed(view);
  });
  const got: ViewPatch[] = [];
  const socket = mux.connect({ isLocal: true, send: (text) => void got.push(viewPatch.parse(JSON.parse(text))), close: () => undefined });
  socket.message(JSON.stringify({ type: 'view.sub', subId: 'workflows', view: { name: 'workflows' } }));
  const revs = () => got.map((patch) => patch.rev);
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  mux.changed('workflows');
  await settle();
  expect(revs()).toEqual([0]);
  const feature = store.workflows.list().find(({ workflow }) => workflow.slug === 'feature')!.workflow;
  await rpc['global.workflows.change']({ op: 'save', workflow: { ...feature, title: 'A feature' } });
  await settle();
  expect(revs()).toEqual([0, 1]);
});

test("an engine's host.release.job reaches the updater for its own project only, field by field, and says plainly when no updater is configured", async () => {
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
});

test('a succeeded push job fires onReleasePushed once; build jobs and push jobs still running or failed do not', async () => {
  const job = { jobId: 'j1', phase: 'push' as const, status: 'running' as const, image: 'reg:5000/app:1.2.0', digest: null, outputTail: '', error: null, durationMs: null };
  const poll = vi.fn(async () => job as ReleaseJobOutput);
  const releases = { startReleaseJob: vi.fn(), pollReleaseJob: poll, cancelReleaseJob: vi.fn() } as unknown as HostRoutes['releases'];
  const onReleasePushed = vi.fn();
  const routes: HostRoutes = {
    handlers: {} as HostRoutes['handlers'], project: { rpcs: {}, views: {}, streams: {} }, releases, integrations: noIntegrations, mcp: noMcp, githubPulls: noPulls, githubWebhooks: noWebhooks, tokenUsage: noUsage, onReleasePushed,
  };
  let callId = 0;
  const pollWith = async (output: Partial<ReleaseJobOutput>) => {
    poll.mockResolvedValueOnce({ ...job, ...output });
    const message = engineToServer.parse({ type: 'host.call', callId: ++callId, call: { name: 'host.release.job', input: { op: 'poll', jobId: 'j1' } } }) as Extract<EngineToServer, { type: 'host.call' }>;
    expect(await answerHostCall(routes, 'p-a', message)).toMatchObject({ type: 'host.answer' });
  };

  await pollWith({ status: 'running' });
  await pollWith({ status: 'failed' });
  await pollWith({ phase: 'build', status: 'succeeded' });
  expect(onReleasePushed).not.toHaveBeenCalled();

  await pollWith({ status: 'succeeded' });
  expect(onReleasePushed).toHaveBeenCalledTimes(1);
});

test('a saved governor setting persists and re-partitions the live governor at once; other settings leave it alone', async () => {
  const { store, engines, subscriptions } = plane(['p-a']);
  const { governor } = testGovernor(20, {});
  const leases = new LeaseArbiter(store, { governor, ttlMs: 60_000, send: () => undefined, now: () => 1_000 });
  const reconfigure = vi.spyOn(leases, 'reconfigure');
  const rpc = globalHandlers({ store, engines, subscriptions, governor: leases });

  await rpc['global.settings.set']({ changes: { governorTestSlots: 3, governorCoresPerTest: 4 } });
  expect(leases.status()).toMatchObject({ reservedCores: 2, testSlots: 3, coresPerTestSlot: 4, agentPoolCores: 6 });
  await rpc['global.settings.set']({ changes: { notify: false } });
  await rpc['global.settings.set']({ changes: { governorCoresPerTest: null } });
  expect(reconfigure).toHaveBeenCalledTimes(2);
  expect((await rpc['global.settings.get']({})).settings).toMatchObject({ governorReservedCores: null, governorTestSlots: 3, governorCoresPerTest: null });
  // three 6-core slots take every work core: the agent pool falls back to sharing them
  expect(leases.status()).toMatchObject({ testSlots: 3, coresPerTestSlot: 6, agentPoolCores: 18 });

  // the effective parallel limit rides each config push, clamped to the agent cap, and a reset returns to Auto
  const send = vi.spyOn(engines, 'send');
  await rpc['global.settings.set']({ changes: { governorMaxParallelSlices: 50 } });
  await rpc['global.settings.set']({ changes: { governorMaxParallelSlices: null } });
  expect(send.mock.calls.map(([, message]) => message.type === 'snapshot.config' && message.maxParallelSlices)).toEqual([10, 5]);
});

test('SubscriptionService injects opened SecretBox env into probes, auth, usage and updates while list and snapshot.quota expose only masked hints', async () => {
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
});

test('unreadable SecretBox ciphertext degrades gracefully during wake and probe without throwing or leaking secrets', async () => {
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

test('usage reads persist account metadata (even when windows are unsupported) and logout clears account_json', async () => {
  const clock = { now: 1_000 };
  const tools = fakeTools({
    rpc: vi.fn(async () => {
      throw new Error('rate limits unavailable');
    }),
    run: vi.fn(async () => ({ code: 0, stdout: '' })),
  });
  const store = controlStore(clock);
  const service = new SubscriptionService(store, fakeEngines([]), tools, () => clock.now);
  service.add({ op: 'add', id: 'codex', providerKey: 'codex', label: 'Codex', launch: { command: 'codex-acp', args: [], env: { OPENAI_API_KEY: 'sk-test' } } });
  const existing = { id: 'primary', label: '5-hour limit', scope: null, usedPercent: 12, resetsAt: clock.now + 3_600_000, status: null };
  store.subscriptions.replaceQuotaWindows('codex', [existing], clock.now, true);

  await service.refreshUsage('codex', true);
  expect(store.subscriptions.get('codex')).toMatchObject({
    auth: { signedIn: true, account: { label: null, email: null, plan: 'API' } },
    quotaWindows: [{ id: 'primary', usedPercent: 12 }],
  });

  await service.signIn({ op: 'logout', id: 'codex' });
  expect(store.subscriptions.get('codex')?.auth.account).toBeNull();
});

test('a probe clears an update failure only when it reports a different installed version', () => {
  const { store, subscriptions } = plane([]);
  subscriptions.add({ op: 'add', providerKey: 'claude', label: 'Claude' });
  const tool = store.subscriptions.get('claude')!;
  const failure = { bad: true, text: 'Update failed', undo: null };
  store.subscriptions.recordVersion(tool.id, { ...tool.version, current: '1.0.0', note: failure });
  const probe = (versionCurrent: string | null) => {
    store.subscriptions.recordProbe(tool.id, { ...probeRecordOf(tool), versionCurrent });
    return store.subscriptions.get(tool.id)!.version;
  };
  expect(probe(null)).toMatchObject({ current: '1.0.0', note: failure });
  expect(probe('1.0.0').note).toEqual(failure);
  expect(probe('1.1.0')).toMatchObject({ current: '1.1.0', note: null });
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
