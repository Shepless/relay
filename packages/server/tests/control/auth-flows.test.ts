import { viewPatch, type Subscription, type ViewPatch } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { Multiplexer } from '../../src/ws/multiplexer';
import { systemViews, viewOfTable } from '../../src/ws/system-views';
import { AuthFlowManager, killAuthProcess, redactAuthOutput, type AuthDriver, type AuthDriverContext, type AuthProcess } from '../../src/control/auth-flows';
import { fakeEngines, fakeTools, probeAnswer } from './fixture';
import { globalHandlers } from '../../src/control/rpcs';
import { SecretBox } from '../../src/control/secret-box';
import { SubscriptionService } from '../../src/control/subscriptions';

/** Controllable fake detached process for deterministic process-group kill and stdin tests. */
function fakeProcess(options: { readonly ignoreTerm?: boolean } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  let resolveExit!: (exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null }) => void;
  const exited = new Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>((resolve) => {
    resolveExit = resolve;
  });
  let settled = false;
  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return;
    settled = true;
    resolveExit({ code, signal });
  };
  const proc: AuthProcess = {
    pid: 42_000,
    stdin,
    stdout,
    stderr,
    exited,
    kill: (signal = 'SIGTERM') => {
      signals.push(signal);
      if (signal === 'SIGKILL' || !options.ignoreTerm) finish(null, signal);
    },
  };
  return { proc, stdin, signals, finish };
}

/** A waiting browser_code driver that records submitted codes and process teardown. */
function waitingDriver(onSpawn: (sub: AuthDriverContext['subscription']) => ReturnType<typeof fakeProcess>, key = 'claude'): AuthDriver {
  return {
    key,
    async start(ctx, hooks) {
      const child = onSpawn(ctx.subscription);
      hooks.setWaiting(
        { kind: 'browser_code', url: 'https://claude.ai/oauth', prompt: 'Open and paste code', inputLabel: 'Code', secretInput: true },
        'Waiting for code',
      );
      return {
        process: child.proc,
        submit: (code) => {
          child.stdin.write(`${code}\n`);
          if (code === 'good-code') hooks.succeed('Verified!');
          else hooks.fail(`Bad code with leaked sk-ant-secret1234567890`);
          child.finish(0, null);
        },
      };
    },
  };
}

test('single-flight replacement cancels and kills prior flow, and global 4-flow cap refuses a 5th concurrent flow', async () => {
  const spawned: { id: string; signals: NodeJS.Signals[] }[] = [];
  const driver = waitingDriver((sub) => {
    const child = fakeProcess();
    spawned.push({ id: sub.id, signals: child.signals });
    return child;
  });
  const manager = new AuthFlowManager({ drivers: new Map([['claude', driver]]), now: () => 1_000, maxConcurrentFlows: 4 });
  const makeCtx = (id: string) => ({
    subscription: { id, label: id, providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'auth_required', lastError: null, lastProbedAt: null, auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] }, capabilities: { loadSession: false, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false }, options: [], models: [], version: { current: null, available: null, packageName: null, updateKind: 'own' as const, trying: null, note: null }, quotaWindows: [] } satisfies Subscription,
    methodId: 'claudeai',
    env: {},
    runProgram: vi.fn(async () => ({ code: 0, stdout: '' })),
    probeAcp: vi.fn(async () => probeAnswer(['opus'])),
    signInCommand: null,
  });

  // Start flow on c1, then replace it: the first process receives SIGTERM before the second starts.
  const first = await manager.start(makeCtx('c1'));
  expect(first).toMatchObject({ status: 'waiting', flow: { phase: 'waiting', interaction: { kind: 'browser_code' } } });
  const replaced = await manager.start(makeCtx('c1'));
  expect(replaced.status).toBe('waiting');
  expect(spawned[0]!.signals).toEqual(['SIGTERM']);
  expect(spawned[1]!.signals).toEqual([]);

  // Fill remaining 3 global slots (c2, c3, c4), then 5th distinct subscription (c5) is rejected with conflict.
  for (const id of ['c2', 'c3', 'c4']) expect((await manager.start(makeCtx(id))).status).toBe('waiting');
  await expect(manager.start(makeCtx('c5'))).rejects.toMatchObject({ code: 'conflict' });

  // Submitting a code strips CR/LF, verifies, and frees a slot; bad inputs are rejected.
  await expect(manager.submit('c1', '   \r\n  ')).rejects.toMatchObject({ code: 'invalid' });
  await expect(manager.submit('c1', 'bad\0null')).rejects.toMatchObject({ code: 'invalid' });
  expect(await manager.submit('c1', '  good-code\r\n')).toMatchObject({ status: 'signed_in', flow: { phase: 'succeeded', message: 'Verified!' } });
  expect((await manager.start(makeCtx('c5'))).status).toBe('waiting');

  // Redaction strips ANSI and masks tokens in failure messages.
  const failed = await manager.submit('c2', 'wrong-code');
  expect(failed.status).toBe('failed');
  expect(failed.message).toContain('[REDACTED]');
  expect(failed.message).not.toContain('sk-ant-secret1234567890');
  expect(redactAuthOutput('\x1b[31mBearer super-secret-tok AIzaSy1234567890\x1b[0m')).toBe('[REDACTED] [REDACTED]');

  // close() cancels all remaining active flows and kills their processes.
  await manager.close();
  expect(spawned.filter((entry) => entry.signals.includes('SIGTERM')).length).toBeGreaterThanOrEqual(4);
  expect(manager.get('c3')).toBeNull();
});

test('TTL timeout fails an expired flow and escalates SIGTERM to SIGKILL when a process ignores SIGTERM', async () => {
  const child = fakeProcess({ ignoreTerm: true });
  const driver = waitingDriver(() => child);
  const manager = new AuthFlowManager({
    drivers: new Map([['claude', driver]]),
    now: () => 1_000,
    codeFlowTtlMs: 30,
    killGraceMs: 20,
    terminalRetainMs: 500,
  });
  const sub: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'auth_required', lastError: null, lastProbedAt: null,
    auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] },
    capabilities: { loadSession: false, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false },
    options: [], models: [], version: { current: null, available: null, packageName: null, updateKind: 'own', trying: null, note: null }, quotaWindows: [],
  };
  await manager.start({ subscription: sub, env: {}, runProgram: vi.fn(async () => ({ code: 0, stdout: '' })), probeAcp: vi.fn(async () => probeAnswer(['opus'])), signInCommand: null });

  await vi.waitFor(() => expect(manager.get('claude')?.phase).toBe('failed'));
  await vi.waitFor(() => expect(child.signals).toEqual(['SIGTERM', 'SIGKILL']));
  await manager.close();

  // Direct killAuthProcess escalation proof
  const stubborn = fakeProcess({ ignoreTerm: true });
  await killAuthProcess(stubborn.proc, 10);
  expect(stubborn.signals).toEqual(['SIGTERM', 'SIGKILL']);
});

test('setSecret, clearSecret and logout persist/clear SecretBox, invoke driver hooks, push snapshot.secrets, and live-overlay authFlow on subscriptions view', async () => {
  const { store, conn } = openGlobalStore(':memory:', () => 1_000);
  const engines = fakeEngines(['p-a']);
  const tools = fakeTools({ probe: vi.fn(async () => probeAnswer(['gpt-5'])) });
  const box = new SecretBox(Buffer.alloc(32, 9), 1, 'subscription_secret');
  const hooksCalled: string[] = [];
  let notifySubscriptions = (): void => undefined;
  const spawnedChildren: ReturnType<typeof fakeProcess>[] = [];
  const codexDriver: AuthDriver = {
    key: 'codex',
    async start(_ctx, hooks) {
      const proc = fakeProcess();
      spawnedChildren.push(proc);
      hooks.setWaiting({ kind: 'device_code', url: 'https://auth.openai.com/codex/device', code: 'ABCD-1234', prompt: 'Enter code', expiresAt: 20_000 }, 'Waiting for device code');
      return { process: proc.proc };
    },
    async onSecretSet(_ctx, envKey) {
      hooksCalled.push(`set:${envKey}`);
    },
    async onSecretCleared(_ctx, envKey) {
      hooksCalled.push(`clear:${envKey}`);
    },
    async logout() {
      hooksCalled.push('logout');
    },
  };

  const authFlows = new AuthFlowManager({ drivers: new Map([['codex', codexDriver]]), now: () => 1_000, onChange: () => notifySubscriptions() });
  const subscriptions = new SubscriptionService(store, engines, tools, () => 1_000, box, authFlows);
  const rpc = globalHandlers({ store, engines, subscriptions });

  const mux = new Multiplexer({
    global: rpc,
    readView: systemViews(store, () => 'active', () => subscriptions.list()),
    project: { rpcs: {}, views: {}, streams: {} },
    engines: { hold: async () => () => undefined, send: () => true },
  });
  notifySubscriptions = () => mux.changed('subscriptions');
  conn.onChange(({ table }) => {
    const view = viewOfTable(table);
    if (view) mux.changed(view);
  });

  const patches: ViewPatch[] = [];
  mux.connect({ isLocal: true, send: (text) => void patches.push(viewPatch.parse(JSON.parse(text))), close: () => undefined })
    .message(JSON.stringify({ type: 'view.sub', subId: 's', view: { name: 'subscriptions' } }));
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

  await rpc['global.subscriptions.change']({ op: 'add', id: 'codex', providerKey: 'codex', label: 'Codex' });
  await settle();
  engines.sent.length = 0;

  // Starting a flow pushes a live subscriptions view patch overlaying authFlow without mutating global.db
  const started = await rpc['global.subscriptions.signIn']({ op: 'start', id: 'codex' });
  await settle();
  expect(started).toMatchObject({ status: 'waiting', flow: { phase: 'waiting', interaction: { kind: 'device_code', code: 'ABCD-1234' } } });
  const latestSub = () => {
    const patch = patches.at(-1);
    return patch?.view.name === 'subscriptions' ? patch.view.value.subscriptions.find((s) => s.id === 'codex') : undefined;
  };
  expect(latestSub()?.auth.authFlow).toMatchObject({ phase: 'waiting', interaction: { kind: 'device_code', code: 'ABCD-1234' } });

  // setSecret seals key, cancels the active interactive flow, calls driver hook, pushes snapshot.secrets, probes, and rejects blocked env keys
  await expect(rpc['global.subscriptions.signIn']({ op: 'setSecret', id: 'codex', envKey: 'LD_PRELOAD', value: 'x.so' })).rejects.toMatchObject({ code: 'invalid' });
  const saved = await rpc['global.subscriptions.signIn']({ op: 'setSecret', id: 'codex', envKey: 'OPENAI_API_KEY', value: 'sk-openai-1234567890' });
  await settle();
  expect(saved.status).toBe('signed_in');
  expect(spawnedChildren[0]!.signals).toEqual(['SIGTERM']);
  expect(latestSub()?.auth.authFlow?.phase).toBe('cancelled');
  expect(hooksCalled).toEqual(['set:OPENAI_API_KEY']);
  expect(engines.sent[0]).toEqual(['p-a', { type: 'snapshot.secrets', secrets: { codex: { OPENAI_API_KEY: 'sk-openai-1234567890' } } }]);
  expect(latestSub()?.auth.secretHints).toEqual([{ envKey: 'OPENAI_API_KEY', hint: '••••7890', updatedAt: 1_000 }]);

  // clearSecret removes key, calls driver hook, pushes empty snapshot.secrets, and probes
  engines.sent.length = 0;
  tools.probe.mockResolvedValueOnce({ ...probeAnswer([]), signedIn: false });
  const cleared = await rpc['global.subscriptions.signIn']({ op: 'clearSecret', id: 'codex', envKey: 'OPENAI_API_KEY' });
  expect(cleared.status).toBe('signed_out');
  expect(hooksCalled).toEqual(['set:OPENAI_API_KEY', 'clear:OPENAI_API_KEY']);
  expect(engines.sent[0]).toEqual(['p-a', { type: 'snapshot.secrets', secrets: {} }]);

  // logout cancels an active flow, calls driver logout, clears all secrets and stored account, marks auth_required, and pushes snapshot.secrets
  const current = store.subscriptions.get('codex')!;
  store.subscriptions.recordProbe('codex', {
    status: 'ready',
    lastError: null,
    auth: { ...current.auth, signedIn: true, account: { label: 'Owner', email: 'owner@example.com', plan: 'Pro' } },
    capabilities: current.capabilities,
    options: current.options,
    versionCurrent: null,
  });
  store.subscriptions.setSecret('codex', 'OPENAI_API_KEY', box.seal('codex:OPENAI_API_KEY', 'sk-openai-9999999999'));
  await rpc['global.subscriptions.signIn']({ op: 'start', id: 'codex' });
  engines.sent.length = 0;
  const loggedOut = await rpc['global.subscriptions.signIn']({ op: 'logout', id: 'codex' });
  await settle();
  expect(loggedOut.status).toBe('signed_out');
  expect(hooksCalled).toEqual(['set:OPENAI_API_KEY', 'clear:OPENAI_API_KEY', 'logout']);
  expect(spawnedChildren[1]!.signals).toEqual(['SIGTERM']);
  expect(store.subscriptions.get('codex')).toMatchObject({ status: 'auth_required', auth: { signedIn: false, account: null, secretHints: [] } });
  expect(engines.sent[0]).toEqual(['p-a', { type: 'snapshot.secrets', secrets: {} }]);

  await subscriptions.close();
});

test('failed stdin writes and driver hooks.fail tear down live detached processes without crashing or leaking', async () => {
  // 1. Real detached process closes stdin early (EPIPE): submit() fails fast without unhandled error and tears down process.
  let realProc: AuthProcess | null = null;
  const epipeDriver: AuthDriver = {
    key: 'claude',
    async start(ctx, hooks) {
      const proc = ctx.spawnAuth(process.execPath, ['-e', 'process.exit(0)'], {});
      realProc = proc;
      await proc.exited;
      hooks.setWaiting({ kind: 'browser_code', url: 'https://claude.ai/oauth', prompt: 'Paste code', inputLabel: 'Code', secretInput: true });
      return { process: proc };
    },
  };
  const manager = new AuthFlowManager({ drivers: new Map([['claude', epipeDriver]]), now: () => 1_000, verifyTimeoutMs: 10_000 });
  const sub: Subscription = {
    id: 'claude', label: 'Claude', providerKey: 'claude', launch: { command: 'claude', args: [], env: {} }, status: 'auth_required', lastError: null, lastProbedAt: null,
    auth: { signedIn: false, account: null, signInCommand: null, authMethods: [] },
    capabilities: { loadSession: false, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false },
    options: [], models: [], version: { current: null, available: null, packageName: null, updateKind: 'own', trying: null, note: null }, quotaWindows: [],
  };
  const baseCtx = { subscription: sub, env: {}, runProgram: vi.fn(async () => ({ code: 0, stdout: '' })), probeAcp: vi.fn(async () => probeAnswer(['opus'])), signInCommand: null };
  await manager.start(baseCtx);
  const submitResult = await manager.submit('claude', 'late-code');
  expect(submitResult.status).toBe('failed');
  expect(submitResult.message).toContain('Submitting code failed:');
  expect(realProc).not.toBeNull();

  // 2. Async stdin write error tears down a still-running child process inside submit()'s catch block.
  const brokenChild = fakeProcess();
  brokenChild.stdin.end();
  const brokenCancel = vi.fn();
  const brokenDriver: AuthDriver = {
    key: 'claude',
    async start(_ctx, hooks) {
      hooks.setWaiting({ kind: 'browser_code', url: 'https://claude.ai/oauth', prompt: 'Paste code', inputLabel: 'Code', secretInput: true });
      return { process: brokenChild.proc, cancel: brokenCancel };
    },
  };
  const manager2 = new AuthFlowManager({ drivers: new Map([['claude', brokenDriver]]), now: () => 1_000, verifyTimeoutMs: 10_000 });
  await manager2.start(baseCtx);
  const brokenResult = await manager2.submit('claude', 'code-after-end');
  expect(brokenResult.status).toBe('failed');
  expect(brokenChild.signals).toEqual(['SIGTERM']);
  expect(brokenCancel).toHaveBeenCalledTimes(1);

  // 3. Driver calling hooks.fail() while process is still alive immediately tears down process and invokes cancel once.
  const leakedChild = fakeProcess();
  const leakedCancel = vi.fn();
  let triggerFail!: (msg: string) => void;
  const failDriver: AuthDriver = {
    key: 'claude',
    async start(_ctx, hooks) {
      triggerFail = hooks.fail;
      hooks.setWaiting({ kind: 'browser_code', url: 'https://claude.ai/oauth', prompt: 'Paste code', inputLabel: 'Code', secretInput: true });
      return { process: leakedChild.proc, cancel: leakedCancel };
    },
  };
  const manager3 = new AuthFlowManager({ drivers: new Map([['claude', failDriver]]), now: () => 1_000 });
  await manager3.start(baseCtx);
  triggerFail('Disallowed OAuth URL');
  await vi.waitFor(() => expect(leakedChild.signals).toEqual(['SIGTERM']));
  expect(leakedCancel).toHaveBeenCalledTimes(1);

  await Promise.all([manager.close(), manager2.close(), manager3.close()]);
  expect(leakedCancel).toHaveBeenCalledTimes(1);
});
