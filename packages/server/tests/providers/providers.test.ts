import { BUILT_IN_ADAPTER_PACKAGES, DEFAULT_VERSION, EMPTY_CAPABILITIES, quotaWindowsFor, type LaunchConfig, type Subscription } from '@relay-v3/contract';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { SecretBox } from '../../src/control/secret-box';
import { SubscriptionService } from '../../src/control/subscriptions';
import { controlStore, fakeEngines, fakeTools, probeAnswer } from '../control/fixture';
import { probeAcp } from '../../src/providers/acp-probe';
import { rpcRequest } from '../../src/providers/rpc';
import { sanitizeEnv } from '../../src/providers/launch';
import { ProviderRegistry } from '../../src/providers/registry';
import { HttpStatusError } from '../../src/providers/types';
import {
  parseAntigravityAccount,
  parseAntigravityUsage,
  parseClaudeAccount,
  parseClaudeUsage,
  parseCodexAccount,
  parseCodexAppServerRateLimits,
  parseCopilotAccount,
  parseCopilotUserUsage,
} from '../../src/providers/usage-parsers';

// Counts the bytes read through any file handle, so a test can prove how much of a session file was read.
const bytesRead = vi.hoisted(() => ({ total: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: async (...args: Parameters<typeof original.open>) => {
      const handle = await original.open(...args);
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>;
      (handle as unknown as { read: typeof read }).read = async (...readArgs) => {
        const result = await read(...readArgs);
        bytesRead.total += result.bytesRead;
        return result;
      };
      return handle;
    },
  };
});

// A fake ACP tool: writes what it was started with to its first argument, then answers as its second says: `ok`,
// `auth` (session/new needs sign-in) or `hang` (never answers). Stray log lines and its own requests come first.
const FAKE_ACP = `
const [report, mode, ...rest] = process.argv.slice(2);
require('node:fs').writeFileSync(report, JSON.stringify({ cwd: process.cwd(), rest, fake: process.env.RELAY_FAKE ?? null, nodeOptions: process.env.NODE_OPTIONS ?? null }));
const say = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let buffered = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  buffered += chunk;
  for (let end; (end = buffered.indexOf('\\n')) !== -1; buffered = buffered.slice(end + 1)) {
    const { id, method } = JSON.parse(buffered.slice(0, end));
    if (mode === 'hang' || method === undefined) continue;
    process.stdout.write('starting up\\nnull\\n');
    say({ id: 99, method: 'fs/read_text_file', params: { path: '/etc/passwd' } });
    if (method === 'initialize') say({ id, result: {
      protocolVersion: 1, agentInfo: { name: 'fake', version: '1.2.3' },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
      authMethods: [{ id: 'login', name: 'Log in' }],
    } });
    else if (mode === 'auth') say({ id, error: { code: -32000, message: 'Authentication required' } });
    else say({ id, result: { sessionId: 's', ...(mode === 'tier' ? { _meta: { antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } } } : {}), configOptions: [{ id: 'model', category: 'model', name: 'Model', currentValue: 'a', options: [{ value: 'a', name: 'Model A' }, { value: 'b' }] }] } });
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), 'relay-acp-fake-'));
const script = join(dir, 'fake-acp.cjs');
writeFileSync(script, FAKE_ACP);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function fakeLaunch(mode: string, ...rest: string[]): { launch: LaunchConfig; report: () => { cwd: string; rest: string[]; fake: string | null; nodeOptions: string | null } } {
  const file = join(dir, `report-${Math.random()}`);
  return {
    launch: { command: process.execPath, args: [script, file, mode, ...rest], env: { RELAY_FAKE: 'yes' } },
    report: () => JSON.parse(readFileSync(file, 'utf8')) as ReturnType<ReturnType<typeof fakeLaunch>['report']>,
  };
}

test('a probe starts any ACP tool without a shell in an empty folder it removes, and reads its capabilities, auth methods, options and version', async () => {
  const { launch, report } = fakeLaunch('ok', '$(touch pwned); echo');
  const before = process.env['NODE_OPTIONS'];
  process.env['NODE_OPTIONS'] = '--no-warnings';
  try {
    const probe = await probeAcp(launch);
    expect(probe).toEqual({
      signedIn: true,
      authMethods: [{ id: 'login', name: 'Log in', description: null }],
      capabilities: { ...EMPTY_CAPABILITIES, loadSession: true, images: true },
      options: [{ id: 'model', category: 'model', label: 'Model', current: 'a', values: [{ id: 'a', label: 'Model A' }, { id: 'b', label: 'b' }] }],
      agentVersion: '1.2.3',
      planTier: null,
      transcript: null,
    });
  } finally {
    if (before === undefined) delete process.env['NODE_OPTIONS'];
    else process.env['NODE_OPTIONS'] = before;
  }
  const started = report();
  // the argument reached the tool as written: no shell read it
  expect(started.rest).toEqual(['$(touch pwned); echo']);
  expect([started.fake, started.nodeOptions]).toEqual(['yes', null]);
  expect(existsSync(started.cwd)).toBe(false);
  await expect(probeAcp({ ...launch, env: { LD_PRELOAD: '/tmp/x.so' } })).rejects.toThrow('LD_PRELOAD');
});

test('a tool that needs sign-in probes as signed out with its methods; one that never answers is stopped at the timeout and its folder removed', async () => {
  const auth = await probeAcp(fakeLaunch('auth').launch);
  expect(auth).toMatchObject({ signedIn: false, authMethods: [{ id: 'login' }], options: [], agentVersion: '1.2.3', planTier: null });

  const tiered = await probeAcp(fakeLaunch('tier').launch);
  expect(tiered).toMatchObject({ signedIn: true, planTier: 'Ultra' });

  const { launch, report } = fakeLaunch('hang');
  await expect(probeAcp(launch, { timeoutMs: 300 })).rejects.toThrow('no ACP answer within 300 ms');
  expect(existsSync(report().cwd)).toBe(false);
  await expect(probeAcp({ command: join(dir, 'no-such-tool'), args: [], env: {} })).rejects.toThrow('ENOENT');
});

// A fake JSON-RPC tool: writes its pid and cwd to its first argument, then answers `initialize` and the request as its
// second says: `ok` (log noise and a notification first), `error`, `hang` (never answers the request) or `exit`.
const FAKE_RPC = `
const [report, mode] = process.argv.slice(2);
require('node:fs').writeFileSync(report, JSON.stringify({ pid: process.pid, cwd: process.cwd(), codexHome: process.env.CODEX_HOME ?? null }));
const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
let buffered = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  buffered += chunk;
  for (let end; (end = buffered.indexOf('\\n')) !== -1; buffered = buffered.slice(end + 1)) {
    const { id, method } = JSON.parse(buffered.slice(0, end));
    if (method === 'initialize') {
      process.stdout.write('WARNING: starting up\\n');
      say({ method: 'configWarning', params: {} });
      say({ id, result: {} });
    } else if (mode === 'exit' && id !== undefined) process.exit(3);
    else if (mode === 'error' && id !== undefined) say({ id, error: { code: -32600, message: 'authentication required' } });
    else if (mode === 'ok' && id !== undefined) say({ id, result: { method } });
  }
});
`;
const rpcScript = join(dir, 'fake-rpc.cjs');
writeFileSync(rpcScript, FAKE_RPC);

function fakeRpc(mode: string): { call: (timeoutMs?: number) => Promise<unknown>; report: () => { pid: number; cwd: string; codexHome: string | null } } {
  const file = join(dir, `rpc-report-${Math.random()}`);
  return {
    call: (timeoutMs = 5_000) => rpcRequest(process.execPath, [rpcScript, file, mode], 'account/rateLimits/read', timeoutMs, { CODEX_HOME: '/codex-home' }),
    report: () => JSON.parse(readFileSync(file, 'utf8')) as ReturnType<ReturnType<typeof fakeRpc>['report']>,
  };
}

test('an RPC request returns the answer after the handshake, past log lines and notifications, with the env it was given and its folder removed', async () => {
  const tool = fakeRpc('ok');
  await expect(tool.call()).resolves.toEqual({ method: 'account/rateLimits/read' });
  expect(tool.report()).toMatchObject({ codexHome: '/codex-home' });
  expect(existsSync(tool.report().cwd)).toBe(false);
});

test('an RPC request rejects on a JSON-RPC error, an early exit, a missing program and a timeout, and leaves no process or folder behind', async () => {
  await expect(fakeRpc('error').call()).rejects.toThrow('authentication required');
  await expect(fakeRpc('exit').call()).rejects.toThrow('exited (3)');
  await expect(rpcRequest(join(dir, 'no-such-tool'), [], 'm', 1_000)).rejects.toThrow('exited');

  const hung = fakeRpc('hang');
  await expect(hung.call(300)).rejects.toThrow('no account/rateLimits/read answer within 300 ms');
  const { pid, cwd } = hung.report();
  expect(existsSync(cwd)).toBe(false);
  expect(() => process.kill(pid, 0)).toThrow();
});

const subscription = (providerKey: string, launch: LaunchConfig): Subscription => ({
  id: providerKey, label: providerKey, providerKey, launch, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [], models: [],
  version: DEFAULT_VERSION, quotaWindows: [],
});

test('the registry serves the built-in plugins, reading usage with no model call, and the generic acp plugin for any other tool', async () => {
  const home = join(dir, 'home');
  const day = join(home, '.codex', 'sessions', '2026', '12', '07');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-1.jsonl'), `${JSON.stringify({ timestamp: '2026-12-07T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 12.5, window_minutes: 300, resets_in_seconds: 60 } } } })}\n`);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const program of Object.keys(BUILT_IN_ADAPTER_PACKAGES)) writeFileSync(join(bin, program), '', { mode: 0o755 });
  const transcript = 'Current session\n███▌ 7% used\nResets 3pm (Europe/London)\n\nCurrent week (Opus)\n 100% used\n';
  const tools = fakeTools({ homeDir: home, pathEnv: bin });
  tools.probe.mockResolvedValue(probeAnswer([], { transcript }));
  const registry = new ProviderRegistry(tools);
  const npx = (pkg: string): LaunchConfig => ({ command: 'npx', args: ['-y', pkg, '--flag'], env: {} });

  expect(['claude', 'agy', 'codex', 'opencode'].map((key) => registry.get(key).key)).toEqual(['claude', 'agy', 'codex', 'acp']);
  // an unpinned adapter runs from PATH when installed; a pinned one runs the version chosen
  for (const [provider, program] of [['claude', 'claude-agent-acp'], ['codex', 'codex-acp']] as const) {
    const plugin = registry.get(provider);
    const pkg = BUILT_IN_ADAPTER_PACKAGES[program];
    expect(plugin.resolveLaunch(subscription(provider, npx(pkg)))).toEqual({ command: program, args: ['--flag'], env: {} });
    expect(plugin.resolveLaunch(subscription(provider, npx(`${pkg}@1.0.0`))).command).toBe('npx');
  }

  await expect(registry.get('claude').readUsage(subscription('claude', npx(BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp'])))).resolves.toEqual({
    supported: true, signedIn: true, windows: [
      { id: 'current-session', label: 'Current session', scope: null, usedPercent: 7, resetsAt: expect.any(Number), status: 'Resets 3pm (Europe/London)' },
      { id: 'current-week-opus', label: 'Current week (Opus)', scope: 'Opus', usedPercent: 100, resetsAt: null, status: null },
    ],
  });
  expect(tools.probe).toHaveBeenCalledWith(expect.objectContaining({ command: 'claude-agent-acp' }), { prompt: '/usage' });
  await expect(registry.get('codex').readUsage(subscription('codex', npx(BUILT_IN_ADAPTER_PACKAGES['codex-acp'])))).resolves.toEqual({
    supported: true, signedIn: true, windows: [{ id: 'primary', label: '5-hour limit', scope: null, usedPercent: 12.5, resetsAt: Date.parse('2026-12-07T10:01:00Z'), status: null }],
  });
  const custom = subscription('opencode', { command: 'opencode', args: ['acp'], env: {} });
  await expect(registry.get('opencode').readUsage(custom)).resolves.toEqual({ supported: false, windows: [] });
  expect(registry.get('opencode').signInCommand(custom)).toBe('opencode');
  expect(registry.get('opencode').cliUpdateCommand).toBeUndefined();
});

test('Claude Code /usage is read in each shape it prints, with scope, percent used and the next reset as a moment', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const transcript = [
    '**Current session** — **12%** · Resets 3pm (Europe/London)',
    '**Weekly · all models** — **71%** · Resets Dec 11, 5:00 PM UTC',
    '**Weekly · Fable** — **84%** · Resets Jan 2, 9:30 AM GMT+7',
    'Current week (all models): 63% used · resets Nov 20 at 4:59pm (Europe/London)',
    '',
    'Current week (Opus)',
    '███▌ 100% used',
    'Resets Dec 8, 1am (America/New_York)',
  ].join('\n');
  expect(parseClaudeUsage(transcript, now)).toEqual([
    { id: 'current-session', label: 'Current session', scope: null, usedPercent: 12, resetsAt: Date.parse('2026-12-07T15:00:00Z'), status: 'Resets 3pm (Europe/London)' },
    { id: 'weekly-all-models', label: 'Weekly · all models', scope: null, usedPercent: 71, resetsAt: Date.parse('2026-12-11T17:00:00Z'), status: 'Resets Dec 11, 5:00 PM UTC' },
    // a date that looks past is next year's
    { id: 'weekly-fable', label: 'Weekly · Fable', scope: 'Fable', usedPercent: 84, resetsAt: Date.parse('2027-01-02T02:30:00Z'), status: 'Resets Jan 2, 9:30 AM GMT+7' },
    { id: 'current-week-all-models', label: 'Current week (all models)', scope: null, usedPercent: 63, resetsAt: Date.parse('2027-11-20T16:59:00Z'), status: 'resets Nov 20 at 4:59pm (Europe/London)' },
    { id: 'current-week-opus', label: 'Current week (Opus)', scope: 'Opus', usedPercent: 100, resetsAt: Date.parse('2026-12-08T06:00:00Z'), status: 'Resets Dec 8, 1am (America/New_York)' },
  ]);
});

const AGY_USAGE = [
  'Model Group       Limit                       Remaining   Resets',
  'Gemini Models     Weekly Limit Remaining      95%         2026-12-11 17:00 UTC',
  'Gemini Models\tFive Hour Limit Remaining\t40.5%\t1970-01-01 00:00 UTC',
  'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-12-11 17:00 UTC',
].join('\n');

test('Antigravity /usage rows, tab- or space-aligned, give what is used from what remains, an unset reset as none, and only Gemini rows', () => {
  expect(parseAntigravityUsage(AGY_USAGE)).toEqual([
    { id: 'gemini-weekly-limit', label: 'Gemini · Weekly limit', scope: 'Gemini', usedPercent: 5, resetsAt: Date.parse('2026-12-11T17:00:00Z'), status: null },
    { id: 'gemini-5-hour-limit', label: 'Gemini · 5-hour limit', scope: 'Gemini', usedPercent: 59.5, resetsAt: null, status: null },
  ]);
});

test('Antigravity counts only Gemini windows, never Claude, GPT or all-model ones; every other provider counts all it reports', () => {
  const scopes = ['Gemini', 'gemini 3 pro', 'Claude & GPT', 'Claude', 'GPT', 'Gemini & GPT', null].map((scope) => ({ scope }));
  expect(quotaWindowsFor('agy', scopes)).toEqual([{ scope: 'Gemini' }, { scope: 'gemini 3 pro' }]);
  expect(quotaWindowsFor('claude', scopes)).toEqual(scopes);
});

test('a tool edited into Antigravity loses its Claude windows, and a full Claude window never stops its usage being read', async () => {
  const tools = fakeTools({ run: vi.fn(async () => ({ code: 0, stdout: AGY_USAGE })) });
  const store = controlStore({ now: 1_000 });
  const service = new SubscriptionService(store, fakeEngines([]), tools, () => 1_000);
  const full = (id: string, scope: string) => ({ id, label: id, scope, usedPercent: 100, resetsAt: 1_000 + 86_400_000, status: null });
  service.add({ op: 'add', id: 'oc', providerKey: 'acp', label: 'OpenCode', launch: { command: 'agy', args: ['acp'], env: {} } });
  store.subscriptions.replaceQuotaWindows('oc', [full('claude', 'Claude & GPT'), full('gemini', 'Gemini')], 1_000);

  service.edit({ op: 'edit', id: 'oc', providerKey: 'agy' });
  expect(store.subscriptions.get('oc')!.quotaWindows).toMatchObject([{ id: 'gemini' }]);
  // its one counted window is full: the read is skipped
  await service.refreshUsage('oc');
  expect(tools.run).not.toHaveBeenCalled();

  // only a full Claude window: Antigravity is not exhausted, so its usage is read, and only the Gemini rows stored
  store.subscriptions.replaceQuotaWindows('oc', [], 1_000);
  store.subscriptions.upsertQuotaWindow('oc', full('claude', 'Claude & GPT'), 1_000);
  await service.refreshUsage('oc');
  expect(tools.run).toHaveBeenCalledWith('agy', ['-p', '/usage'], expect.any(Number), {});
  expect(tools.run).toHaveBeenCalledWith('agy', ['login', '--status'], expect.any(Number), {});
  expect(store.subscriptions.get('oc')!.quotaWindows.map((window) => window.scope)).toEqual(['Gemini', 'Gemini']);
});

test('agyPlugin and codexPlugin pass merged env on readUsage, return signedIn: false on auth loss, and transition subscription status to auth_required', async () => {
  const home = join(dir, 'home-auth-loss');
  const day = join(home, '.codex', 'sessions', '2026', '12', '08');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-1.jsonl'), `${JSON.stringify({ timestamp: '2026-12-08T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_in_seconds: 60 } } } })}\n`);

  const run = vi.fn(async (command: string) => {
    if (command === 'agy') return { code: 1, stdout: '', stderr: 'Error: not logged in; login required' };
    return { code: 1, stdout: 'Not logged in', stderr: '' };
  });
  const tools = fakeTools({ homeDir: home, run });
  const registry = new ProviderRegistry(tools);

  // Direct plugin calls pass merged env and return signedIn: false without throwing
  const mergedEnv = { BASE: '1', GEMINI_API_KEY: 'secret-key' };
  await expect(registry.get('agy').readUsage(subscription('agy', { command: 'agy', args: ['acp'], env: { BASE: '1' } }), mergedEnv)).resolves.toEqual({
    supported: true, signedIn: false, windows: [],
  });
  expect(run).toHaveBeenLastCalledWith('agy', ['-p', '/usage'], expect.any(Number), mergedEnv);

  const codexEnv = { CODEX_HOME: join(home, '.codex'), OPENAI_API_KEY: 'sk-test' };
  await expect(registry.get('codex').readUsage(subscription('codex', { command: 'codex-acp', args: [], env: {} }), codexEnv)).resolves.toEqual({
    supported: true, signedIn: false, windows: [],
  });
  expect(run).toHaveBeenLastCalledWith('codex', ['login', 'status'], 10_000, codexEnv);

  // Non-auth agy failure still throws; ENOENT on codex CLI falls back to session file
  run.mockResolvedValueOnce({ code: 2, stdout: '', stderr: 'unexpected crash' });
  await expect(registry.get('agy').readUsage(subscription('agy', { command: 'agy', args: ['acp'], env: {} }))).rejects.toThrow('exit 2');
  const enoent = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  run.mockRejectedValueOnce(enoent);
  await expect(registry.get('codex').readUsage(subscription('codex', { command: 'codex-acp', args: [], env: {} }))).resolves.toEqual({
    supported: true, windows: [{ id: 'primary', label: '5-hour limit', scope: null, usedPercent: 25, resetsAt: Date.parse('2026-12-08T10:01:00Z'), status: null }],
  });

  // Through SubscriptionService.refreshUsage, SecretBox env is merged and both subscriptions flip to auth_required
  const store = controlStore({ now: 1_000 });
  const box = new SecretBox(Buffer.alloc(32, 3), 1, 'subscription_secret');
  const service = new SubscriptionService(store, fakeEngines([]), tools, () => 1_000, box);
  service.add({ op: 'add', id: 'agy', providerKey: 'agy', label: 'Antigravity', launch: { command: 'agy', args: ['acp'], env: { BASE: '1' } } });
  service.add({ op: 'add', id: 'codex', providerKey: 'codex', label: 'Codex', launch: { command: 'codex-acp', args: [], env: { BASE: '2' } } });
  await service.probe();
  store.subscriptions.setSecret('agy', 'GEMINI_API_KEY', box.seal('agy:GEMINI_API_KEY', 'AIza-secret-1234'));
  store.subscriptions.setSecret('codex', 'OPENAI_API_KEY', box.seal('codex:OPENAI_API_KEY', 'sk-openai-5678'));
  run.mockClear();

  await service.refreshUsage();
  expect(run).toHaveBeenCalledWith('agy', ['-p', '/usage'], expect.any(Number), { BASE: '1', GEMINI_API_KEY: 'AIza-secret-1234' });
  expect(run).toHaveBeenCalledWith('codex', ['login', 'status'], 10_000, { BASE: '2', OPENAI_API_KEY: 'sk-openai-5678' });
  expect(store.subscriptions.get('agy')).toMatchObject({ status: 'auth_required', auth: { signedIn: false } });
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'auth_required', auth: { signedIn: false } });
});

test('sanitizeEnv strips loader overrides and the sidecar token under any name or case, whoever set them, and keeps the rest', () => {
  const base = { PATH: '/usr/bin', LD_PRELOAD: 'x.so', relay_docker_token: 't1', DOCKER_TOKEN: 't2', Relay_Updater_Token: 't3' };
  const env = sanitizeEnv(base, { UPDATER_TOKEN: 't4', OPENAI_API_KEY: 'k' });
  expect(env).toEqual({ PATH: '/usr/bin', OPENAI_API_KEY: 'k' });
  expect(base.DOCKER_TOKEN).toBe('t2');
});

/** A `quota_snapshots` entry as GitHub's `copilot_internal/user` sends it. */
const snapshot = (id: string, fields: Record<string, unknown>) => ({
  [id]: { overage_count: 0, overage_permitted: false, quota_id: id, quota_reset_at: 0, timestamp_utc: '2026-12-15T18:44:36.502Z', ...fields },
});

// Captured from a Copilot Free account (identifiers redacted)
const FREE_USER = {
  access_type_sku: 'free_limited_copilot', copilot_plan: 'individual', chat_enabled: true, cli_enabled: true,
  enterprise_list: [], organization_login_list: [], organization_list: [], can_upgrade_plan: true,
  quota_snapshots: {
    ...snapshot('chat', { percent_remaining: 100.0, quota_remaining: 200.0, unlimited: false, has_quota: true, token_based_billing: true, credits_used: 0, remaining: 200, entitlement: 200 }),
    ...snapshot('completions', { percent_remaining: 100.0, quota_remaining: 2000.0, unlimited: false, has_quota: true, token_based_billing: true, credits_used: 0, remaining: 2000, entitlement: 2000 }),
    ...snapshot('premium_interactions', { percent_remaining: 0.0, quota_remaining: 0.0, unlimited: false, has_quota: false, token_based_billing: true, credits_used: 0, remaining: 0, entitlement: 0 }),
  },
  token_based_billing: true, quota_reset_date: '2027-01-01', quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
};

// A Business seat with no per-user budget: GitHub gives `credits_used` and no denominator
const BUSINESS_USER = {
  access_type_sku: 'copilot_for_business_seat_quota', copilot_plan: 'business', organization_login_list: ['acme'], can_upgrade_plan: false,
  quota_snapshots: snapshot('premium_interactions', { percent_remaining: 100, unlimited: true, has_quota: true, token_based_billing: true, credits_used: 70_429, overage_entitlement: 0, entitlement: 0, quota_remaining: 0 }),
  token_based_billing: true, quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
};

const RESET = Date.parse('2027-01-01T00:00:00Z');
const withSnapshot = (user: Record<string, unknown>, fields: Record<string, unknown>) => ({ ...user, quota_snapshots: snapshot('premium_interactions', fields) });

test('Copilot Business pooled seat shows the credits used with no limit, and Free shows its chat allowance', () => {
  expect(parseCopilotUserUsage(BUSINESS_USER)).toEqual([
    { id: 'premium-interactions', label: 'AI Credits', scope: null, usedPercent: 0, resetsAt: RESET, status: null, usedValue: 70_429, limitValue: null, unit: 'credits', unlimited: true, note: 'Business (acme) · No monthly limit set by your organization' },
  ]);
  expect(parseCopilotUserUsage({ ...FREE_USER, quota_snapshots: { ...FREE_USER.quota_snapshots, chat: { ...FREE_USER.quota_snapshots.chat, quota_remaining: 199.8, remaining: 199.8 } } })).toMatchObject([
    { id: 'chat', label: 'AI Credits', unit: 'credits', usedValue: expect.closeTo(0.2, 5), limitValue: 200, unlimited: false, note: 'Free' },
  ]);
  expect(parseCopilotUserUsage({ login: 'x' })).toEqual([]);
});

test('Copilot capped seats count entitlement minus remaining, skip a zero entitlement and note overage and a disabled MCP policy', () => {
  const pro = { copilot_plan: 'individual_pro', token_based_billing: true, quota_reset_date_utc: '2027-01-01T00:00:00.000Z' };
  expect(parseCopilotUserUsage(withSnapshot(pro, { unlimited: false, has_quota: true, entitlement: 20_000, remaining: 10_835, quota_remaining: 10_835, overage_permitted: true }))).toMatchObject([
    { usedValue: 9_165, limitValue: 20_000, usedPercent: expect.closeTo(45.825, 5), unit: 'credits', unlimited: false, resetsAt: RESET, note: 'Pro+ · Additional paid usage allowed' },
  ]);
  expect(parseCopilotUserUsage(withSnapshot({ ...pro, copilot_plan: 'enterprise', is_mcp_enabled: false }, { unlimited: false, entitlement: 0, remaining: 0 }))).toEqual([]);
  expect(parseCopilotUserUsage(withSnapshot({ ...pro, copilot_plan: 'individual_max' }, { unlimited: false, entitlement: 100, quota_remaining: 0 }))).toMatchObject([{ usedPercent: 100, note: 'Max' }]);
  expect(parseCopilotUserUsage(withSnapshot({ ...pro, copilot_plan: 'individual_edu', is_mcp_enabled: false }, { unlimited: false, entitlement: 10, quota_remaining: 5 }))).toMatchObject([{ note: 'EDU · MCP disabled by your organization' }]);
});

test('an exhausted Copilot org pool blocks the seat instead of reading as unlimited', () => {
  const exhausted = withSnapshot(BUSINESS_USER, { unlimited: true, has_quota: false, token_based_billing: true, entitlement: 0, quota_remaining: 0 });
  expect(parseCopilotUserUsage(exhausted)).toEqual([
    { id: 'premium-interactions', label: 'AI Credits', scope: null, usedPercent: 100, resetsAt: RESET, status: 'exhausted', usedValue: 0, limitValue: null, unit: 'credits', unlimited: false, note: 'Your organization has used up its Copilot credits · Business (acme)' },
  ]);
});

test('Copilot legacy billing counts premium requests', () => {
  const legacy = { copilot_plan: 'individual', token_based_billing: false, quota_reset_date: '2027-01-01' };
  expect(parseCopilotUserUsage(withSnapshot(legacy, { unlimited: false, has_quota: true, entitlement: 300, remaining: 120, quota_remaining: 120 }))).toMatchObject([
    { label: 'Premium requests', unit: 'requests', usedValue: 180, limitValue: 300, usedPercent: 60, resetsAt: RESET, note: 'Pro' },
  ]);
});

test('the copilot plugin prefers the installed CLI, reads usage with the gh token, and serves an acp subscription that launches Copilot', async () => {
  const bin = join(dir, 'copilot-bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'copilot'), '', { mode: 0o755 });
  const fetchJson = vi.fn(async (): Promise<unknown> => (BUSINESS_USER));
  const tools = fakeTools({ pathEnv: bin, fetchJson });
  tools.run.mockResolvedValue({ code: 0, stdout: 'gho_token\n' });
  const registry = new ProviderRegistry(tools);
  const npx: LaunchConfig = { command: 'npx', args: ['-y', '@github/copilot', '--acp'], env: {} };
  const copilot = subscription('copilot', npx);

  expect(registry.presets((key) => (key === 'copilot' ? { id: key, label: 'GitHub Copilot', providerKey: key, launch: npx } : undefined)).map(({ id }) => id)).toEqual(['copilot']);
  expect(registry.get('copilot').resolveLaunch(copilot)).toEqual({ command: 'copilot', args: ['--acp'], env: {} });
  const generic = subscription('acp', { command: 'copilot', args: ['--acp'], env: {} });
  expect(registry.serving(generic).key).toBe('copilot');
  expect(registry.serving(subscription('acp', npx)).key).toBe('copilot');
  expect(registry.serving(subscription('acp', { command: 'opencode', args: [], env: {} })).key).toBe('acp');

  await expect(registry.serving(copilot).readUsage(copilot)).resolves.toMatchObject({
    supported: true,
    signedIn: true,
    windows: [{ unlimited: true, usedValue: 70_429, unit: 'credits' }],
    account: { label: null, email: null, plan: 'Business' },
  });
  expect(fetchJson).toHaveBeenCalledWith('https://api.github.com/copilot_internal/user', expect.any(Number), expect.objectContaining({ authorization: 'Bearer gho_token', 'x-github-api-version': '2025-04-01' }));
  // a token in the environment is used without asking gh
  tools.run.mockClear();
  await registry.get('copilot').readUsage(copilot, { GH_TOKEN: 'env_token' });
  expect(tools.run).not.toHaveBeenCalled();

  fetchJson.mockRejectedValueOnce(new HttpStatusError('u', 401));
  await expect(registry.get('copilot').readUsage(copilot)).resolves.toEqual({ supported: true, signedIn: false, windows: [] });

  // GitHub's endpoint down or no gh at all: the quota is unknown, never guessed from a CLI transcript
  fetchJson.mockRejectedValueOnce(new HttpStatusError('u', 500));
  await expect(registry.get('copilot').readUsage(copilot)).resolves.toEqual({ supported: false, windows: [] });
  tools.run.mockRejectedValueOnce(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
  await expect(registry.get('copilot').readUsage(copilot)).resolves.toEqual({ supported: false, windows: [] });
  expect(tools.probe).not.toHaveBeenCalled();
});

// Verbatim `codex app-server` 0.178.0 `account/rateLimits/read` answer for a signed-in subscription that has used nothing
// (only the account id, credit balance and reset-credit grants are left out).
const APP_SERVER_ZERO_USE = {
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex', limitName: null, normalModelSlug: null,
    primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1798103860 }, secondary: null,
    credits: { hasCredits: true, unlimited: false, balance: '62500.0000000000' }, individualLimit: null, spendControlReached: false,
    planType: 'prolite', rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex', limitName: null, normalModelSlug: null,
      primary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1798103860 }, secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '62500.0000000000' }, individualLimit: null, spendControlReached: false,
      planType: 'prolite', rateLimitReachedType: null,
    },
  },
  rateLimitUpsell: null,
};

test('codex app-server rate limits read as windows: zero use kept, seconds or ms resets, a secondary window, and a named bucket scoped to its name', () => {
  expect(parseCodexAppServerRateLimits(APP_SERVER_ZERO_USE)).toEqual([
    { id: 'primary', label: '7-day limit', scope: null, usedPercent: 0, resetsAt: 1798103860_000, status: null },
  ]);

  // an answer with only the single `rateLimits` bucket, a 5-hour primary and a weekly secondary, the first reset in ms
  expect(parseCodexAppServerRateLimits({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1798103860_000 }, secondary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1798603860 } },
  })).toEqual([
    { id: 'primary', label: '5-hour limit', scope: null, usedPercent: 40, resetsAt: 1798103860_000, status: null },
    { id: 'secondary', label: '7-day limit', scope: null, usedPercent: 7, resetsAt: 1798603860_000, status: null },
  ]);

  const named = {
    rateLimitsByLimitId: {
      codex: APP_SERVER_ZERO_USE.rateLimitsByLimitId.codex,
      codex_bengalfox: { limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798103860 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 1798603860 } },
      codex_other: { limitId: 'codex_other', limitName: null, primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: null }, secondary: null },
    },
  };
  expect(parseCodexAppServerRateLimits(named).map(({ id, label, scope, usedPercent }) => ({ id, label, scope, usedPercent }))).toEqual([
    { id: 'primary', label: '7-day limit', scope: null, usedPercent: 0 },
    { id: 'gpt-5-3-codex-spark-primary', label: 'GPT-5.3-Codex-Spark · 5-hour limit', scope: 'GPT-5.3-Codex-Spark', usedPercent: 12 },
    { id: 'gpt-5-3-codex-spark-secondary', label: 'GPT-5.3-Codex-Spark · 7-day limit', scope: 'GPT-5.3-Codex-Spark', usedPercent: 3 },
    { id: 'codex-other-primary', label: 'codex_other · 5-hour limit', scope: 'codex_other', usedPercent: 1 },
  ]);
  expect(parseCodexAppServerRateLimits({ rateLimits: null })).toEqual([]);
  expect(parseCodexAppServerRateLimits('nope')).toEqual([]);
});

test('codex usage is read live from app-server with the effective env after the login check, and falls back to the session files when it cannot answer', async () => {
  const home = join(dir, 'home-live');
  const day = join(home, '.codex', 'sessions', '2026', '12', '09');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-1.jsonl'), `${JSON.stringify({ timestamp: '2026-12-09T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_in_seconds: 60 } } } })}\n`);
  const tools = fakeTools({ homeDir: home });
  const codex = new ProviderRegistry(tools).get('codex');
  const sub = subscription('codex', { command: 'codex-acp', args: [], env: { BASE: '1' } });
  const fromSessions = { supported: true, windows: [{ id: 'primary', label: '5-hour limit', scope: null, usedPercent: 25, resetsAt: Date.parse('2026-12-09T10:01:00Z'), status: null }] };

  tools.rpc.mockResolvedValueOnce(APP_SERVER_ZERO_USE);
  await expect(codex.readUsage(sub)).resolves.toEqual({
    supported: true,
    signedIn: true,
    windows: [{ id: 'primary', label: '7-day limit', scope: null, usedPercent: 0, resetsAt: 1798103860_000, status: null }],
    account: { label: null, email: null, plan: 'Pro' },
  });
  expect(tools.rpc).toHaveBeenLastCalledWith('codex', ['app-server'], 'account/rateLimits/read', 10_000, { BASE: '1' });

  // an API-key-only account's error, a hang, a missing codex and an answer without windows all fall back, never to signedIn: false
  tools.rpc.mockRejectedValueOnce(new Error('codex account authentication required to read rate limits'));
  await expect(codex.readUsage(sub)).resolves.toEqual({ ...fromSessions, signedIn: true });
  tools.rpc.mockRejectedValueOnce(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
  tools.run.mockRejectedValueOnce(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }));
  await expect(codex.readUsage(sub)).resolves.toEqual(fromSessions);
  tools.rpc.mockResolvedValueOnce({ rateLimits: null });
  await expect(codex.readUsage(sub)).resolves.toEqual({ ...fromSessions, signedIn: true });

  // a lost sign-in is told by the login check, before app-server is asked
  tools.rpc.mockClear();
  tools.run.mockResolvedValueOnce({ code: 1, stdout: 'Not logged in' });
  await expect(codex.readUsage(sub)).resolves.toEqual({ supported: true, signedIn: false, windows: [] });
  expect(tools.rpc).not.toHaveBeenCalled();
});

test('codex session fallback reads at most the last 1 MiB, finding an event inside it and leaving usage untouched for one beyond it', async () => {
  const event = (used: number): string => `${JSON.stringify({ timestamp: '2026-12-10T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_in_seconds: 60 } } } })}\n`;
  const filler = `${JSON.stringify({ timestamp: '2026-12-10T10:00:00Z', type: 'response_item', payload: { text: 'x'.repeat(900) } })}\n`;
  const fill = (bytes: number): string => filler.repeat(Math.ceil(bytes / filler.length));
  const home = join(dir, 'home-cap');
  const day = join(home, '.codex', 'sessions', '2026', '12', '10');
  mkdirSync(day, { recursive: true });
  const session = join(day, 'rollout-1.jsonl');
  const codex = new ProviderRegistry(fakeTools({ homeDir: home })).get('codex');
  const sub = subscription('codex', { command: 'codex-acp', args: [], env: {} });
  const usedPercent = async (): Promise<number | undefined> => (await codex.readUsage(sub)).windows[0]?.usedPercent;
  const MIB = 1024 * 1024;

  // an event ~600 KB from the end: past the 64 KiB first read, so earlier non-overlapping bytes are read
  writeFileSync(session, fill(100 * 1024) + event(42) + fill(600 * 1024));
  bytesRead.total = 0;
  await expect(usedPercent()).resolves.toBe(42);
  expect(bytesRead.total).toBeLessThanOrEqual(MIB);

  // an event cut in two by the 64 KiB read boundary is joined back and parsed
  writeFileSync(session, fill(100 * 1024) + event(43) + `${'z'.repeat(64 * 1024 - 80)}\n`);
  await expect(usedPercent()).resolves.toBe(43);

  // the same event more than 1 MiB from the end is out of reach: nothing is read beyond the cap and no usage is reported
  writeFileSync(session, fill(100 * 1024) + event(42) + fill(MIB + 64 * 1024));
  bytesRead.total = 0;
  await expect(codex.readUsage(sub)).resolves.toEqual({ supported: false, windows: [] });
  expect(bytesRead.total).toBe(MIB);
});

const jwtWith = (payload: Record<string, unknown>): string =>
  `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

test('account/plan parsers normalize tiers across Claude, Codex, Antigravity, and Copilot and fall back gracefully', () => {
  // `claude auth status --json` and `~/.claude.json` `oauthAccount` as captured from Claude Code (identities replaced)
  const status = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'a@example.test', orgId: 'org-1', orgName: 'Acme', subscriptionType: 'max', planTier: 'max_20x' };
  expect(parseClaudeAccount(status)).toEqual({ label: 'Acme', email: 'a@example.test', plan: 'Max 20x' });
  expect(parseClaudeAccount({ loggedIn: true, email: 'a@example.test', subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' }))
    .toEqual({ label: null, email: 'a@example.test', plan: 'Max 5x' });
  const oauthAccount = {
    billingType: 'stripe_subscription', displayName: 'Bea', emailAddress: 'b@example.test', organizationName: null, organizationRateLimitTier: 'default_claude_max_20x',
    organizationRole: 'admin', organizationType: 'claude_max', planDisplayName: 'Ultra', seatTier: null, userRateLimitTier: null, workspaceRole: null,
  };
  expect(parseClaudeAccount(null, { oauthAccount })).toEqual({ label: 'Bea', email: 'b@example.test', plan: 'Max 20x' });
  // Same-account enrichment promotes plain `max` to `Max 20x`; a different account's oauthAccount does not leak across
  expect(parseClaudeAccount({ loggedIn: true, email: 'b@example.test', subscriptionType: 'max' }, { oauthAccount }))
    .toEqual({ label: 'Bea', email: 'b@example.test', plan: 'Max 20x' });
  expect(parseClaudeAccount({ loggedIn: true, email: 'other@example.test', subscriptionType: 'max' }, { oauthAccount }))
    .toEqual({ label: null, email: 'other@example.test', plan: 'Max' });
  expect(parseClaudeAccount({ loggedIn: false }, null, { ANTHROPIC_API_KEY: 'sk-ant-1' }))
    .toEqual({ label: null, email: null, plan: 'API' });
  expect(parseClaudeAccount({ loggedIn: false })).toBeNull();

  const authJson = { tokens: { id_token: jwtWith({ email: 'c@example.test', name: 'Cod', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }) } };
  expect(parseCodexAccount(null, null, authJson)).toEqual({ label: 'Cod', email: 'c@example.test', plan: 'Plus' });
  expect(parseCodexAccount(APP_SERVER_ZERO_USE, { account: { email: 'live@example.test', planType: 'team' } }, authJson))
    .toEqual({ label: 'Cod', email: 'live@example.test', plan: 'Pro' });
  expect(parseCodexAccount(null, null, { tokens: { id_token: 'not-a-jwt' } }, { OPENAI_API_KEY: 'sk-1' }))
    .toEqual({ label: null, email: null, plan: 'API' });
  expect(parseCodexAccount(null, { account: { type: 'apiKey' } })).toEqual({ label: null, email: null, plan: 'API' });
  expect(parseCodexAccount(null, null, { auth_mode: 'apikey' })).toEqual({ label: null, email: null, plan: 'API' });

  expect(parseAntigravityAccount()).toBeNull();
  expect(parseAntigravityAccount({ GEMINI_API_KEY: 'AIza-1' })).toEqual({ label: null, email: null, plan: 'API' });
  expect(parseAntigravityAccount({}, 'Signed in as owner@example.test.\n', { label: null, email: null, plan: 'Ultra' }))
    .toEqual({ label: null, email: 'owner@example.test', plan: 'Ultra' });
  expect(parseAntigravityAccount({}, 'Not signed in', { label: null, email: 'old@example.test', plan: 'Pro' }))
    .toEqual({ label: null, email: 'old@example.test', plan: 'Pro' });

  expect(parseCopilotAccount({ ...FREE_USER, login: 'octocat' })).toEqual({ label: 'octocat', email: null, plan: 'Free' });
  expect(parseCopilotAccount({})).toBeNull();
});

test('claudePlugin and codexPlugin wire account metadata without failing usage reads when unavailable', async () => {
  const home = join(dir, 'home-acct');
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'cl@example.test', organizationType: 'claude_pro' } }));
  writeFileSync(join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-file' }));

  const tools = fakeTools({ homeDir: home });
  tools.probe.mockResolvedValue(probeAnswer([], { transcript: '**Current session** — **10%** · Resets 3pm (Europe/London)' }));
  tools.run.mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'status unsupported' });
  const registry = new ProviderRegistry(tools);

  await expect(registry.get('claude').readUsage(subscription('claude', { command: 'claude-agent-acp', args: [], env: {} }))).resolves.toMatchObject({
    supported: true, signedIn: true, account: { label: null, email: 'cl@example.test', plan: 'Pro' },
  });

  // Codex with API key and no windows still returns account so the service can persist plan: 'API'.
  await expect(registry.get('codex').readUsage(subscription('codex', { command: 'codex-acp', args: [], env: {} }))).resolves.toEqual({
    supported: false, windows: [], account: { label: null, email: null, plan: 'API' },
  });

  // Antigravity reads `login --status` email while preserving the probed plan tier, and survives unsupported `login --status`.
  const agySub: Subscription = {
    ...subscription('agy', { command: 'agy', args: ['acp'], env: {} }),
    auth: { signedIn: true, account: { label: null, email: null, plan: 'Ultra' }, signInCommand: null, authMethods: [] },
  };
  tools.run.mockResolvedValueOnce({ code: 0, stdout: AGY_USAGE }).mockResolvedValueOnce({ code: 0, stdout: 'Signed in as owner@example.test\n' });
  await expect(registry.get('agy').readUsage(agySub)).resolves.toMatchObject({
    supported: true, signedIn: true, account: { label: null, email: 'owner@example.test', plan: 'Ultra' },
  });
  tools.run.mockResolvedValueOnce({ code: 0, stdout: AGY_USAGE }).mockRejectedValueOnce(new Error('unknown flag --status'));
  await expect(registry.get('agy').readUsage(agySub)).resolves.toMatchObject({
    supported: true, signedIn: true, account: { label: null, email: null, plan: 'Ultra' },
  });
});
