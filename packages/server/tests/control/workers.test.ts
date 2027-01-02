import { engineToServer, WORKER_PATHS, type EngineToServer, type RpcInput, type ServerFrame, type WorkerCapabilities, type WorkerJoinAnswer, type WorkerJoinRequest } from '@relay-v3/contract';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi, describe } from 'vitest';
import type { AuthProvider } from '../../src/auth/provider';
import { createWorkerSignIns } from '../../src/worker/auth';
import type { WorkerChannel } from '../../src/worker/link';
import { router } from '../../src/http/router';
import { guardedHandler } from '../../src/index';
import { controlStore } from './fixture';
import { answerHostCall, type HostRoutes } from '../../src/control/rpcs';
import { createLocalHost, machineNameOf } from '../../src/control/local-host';
import { createWorkerControl } from '../../src/control/workers';
import { createJoinRequests } from '../../src/control/worker-joins';

const CLAUDE_URL = 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code';
const capabilities = (signedIn: boolean): WorkerCapabilities => ({
  os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, browser: { ready: false }, webgl: { ready: false },
  tools: [{ name: 'claude', ready: true, signedIn }, { name: 'codex', ready: true, signedIn }, { name: 'agy', ready: false }],
});

/** A connected worker's end of the link: what it was asked is kept, and it says only what a test has it say. */
function fakeWorker() {
  const sent: ServerFrame[] = [];
  const listeners = new Set<Parameters<WorkerChannel['listen']>[0]>();
  const gone = new AbortController();
  const channel: WorkerChannel = {
    signal: gone.signal,
    send: (frame) => void sent.push(frame),
    listen: (hear) => (listeners.add(hear), () => void listeners.delete(hear)),
  };
  const say = (frame: Parameters<Parameters<WorkerChannel['listen']>[0]>[0]) => [...listeners].forEach((hear) => hear(frame));
  /** The id of the latest frame of `type` it was sent, once it has been. */
  const asked = (type: ServerFrame['type'], args?: string) =>
    vi.waitFor(() => {
      const frame = sent.findLast((each) => each.type === type && (args === undefined || (each.type === 'signin.run' && each.args.includes(args))));
      if (!frame || !('signInId' in frame)) throw new Error(`no ${type} yet`);
      return frame.signInId;
    });
  return { sent, listeners, channel, say, asked, disconnect: () => (gone.abort(), undefined) };
}

function setup() {
  const clock = { now: 1_000 };
  const store = controlStore(clock);
  const load = new Map<string, number>();
  const changed = { joins: 0 };
  const worker = fakeWorker();
  const signIns = createWorkerSignIns({ link: { channel: () => worker.channel } });
  const control = createWorkerControl({
    workers: store.workers, load: () => load, signIns, now: () => clock.now, schedule: () => () => undefined,
    sleep: async () => undefined,
    // a machine that pairs with the code it is given but never connects
    ssh: async (_args, { input }) => {
      if (input !== undefined) await redeem(input.trim());
      return { code: 0, output: '' };
    },
    onJoinRequests: () => void (changed.joins += 1),
  });
  const manage = (input: RpcInput<'global.workers'>) => control.handlers['global.workers'](input);
  const redeem = (code: string) => control.routes[WORKER_PATHS.pair]({ code });
  const issue = async () => (await manage({ op: 'pair', name: 'box' })).pairing!;
  return { clock, store, load, control, changed, manage, redeem, issue, worker, signIns };
}

test('a pairing code works once, for ten minutes, and no answer ever carries the credential', async () => {
  const { clock, store, manage, redeem, issue } = setup();
  const first = await issue();
  expect(first).toMatchObject({ expiresAt: 601_000, command: 'relay worker pair <server-url>' });

  const identity = await redeem(first.code);
  expect(store.workers.authenticate(identity.workerId, identity.credential)).toBe(true);
  await expect(redeem(first.code)).rejects.toMatchObject({ status: 401 });

  const late = await issue();
  clock.now = late.expiresAt;
  await expect(redeem(late.code)).rejects.toMatchObject({ status: 401 });

  const listed = await manage({ op: 'list' });
  expect(listed.workers).toEqual([expect.objectContaining({ id: identity.workerId, name: 'box', status: 'offline' })]);
  expect(listed.pairing).toBeUndefined();
  expect(JSON.stringify(listed)).not.toContain(identity.credential);

  // only so many wait at once: the oldest gives way
  const codes = [];
  for (let n = 0; n < 9; n += 1) codes.push((await issue()).code);
  await expect(redeem(codes[0]!)).rejects.toMatchObject({ status: 401 });
  await expect(redeem(codes[1]!)).resolves.toBeDefined();

  expect((await manage({ op: 'pair', serverUrl: 'https://relay.example.com/settings' })).pairing?.command).toBe('relay worker pair https://relay.example.com');
  for (const serverUrl of ['ftp://relay.example.com', 'http://a;rm', 'not an address']) {
    await expect(manage({ op: 'pair', serverUrl }), serverUrl).rejects.toMatchObject({ code: 'invalid' });
  }
});

test('an engine shares the host\'s workers, revoking ends one, and a raw sign-in code is the owner\'s alone', async () => {
  const { store, load, control, manage, redeem, issue } = setup();
  const { workerId } = await redeem((await issue()).code);
  // load is what the arbiter holds; slots come from what the worker reported (none yet, so no room is claimed)
  load.set(workerId, 1);
  expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ running: 1, slots: 0 });
  store.workers.setCapabilities(workerId, { os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, tools: [], browser: { ready: false }, webgl: { ready: false } });
  expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ slots: 4 });
  expect((await manage({ op: 'setPaused', workerId, paused: true })).workers[0]).toMatchObject({ paused: true, running: 1 });
  expect((await manage({ op: 'setPaused', workerId, paused: false })).workers[0]).toMatchObject({ paused: false });
  expect((await manage({ op: 'setLabels', workerId, labels: ['gpu'] as never })).workers[0]).toMatchObject({ labels: ['gpu'] });
  await manage({ op: 'setLabels', labels: ['solidworks'] as never });
  expect(store.workers.localLabels()).toEqual(['solidworks']);

  const routes = { handlers: control.handlers } as unknown as HostRoutes;
  const engine = (input: unknown) =>
    answerHostCall(routes, 'p-a', engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.workers', input } }) as Extract<EngineToServer, { type: 'host.call' }>);
  expect(await engine({ op: 'signInCode', workerId, tool: 'claude', code: 'abc' })).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  expect(await engine({ op: 'list' })).toMatchObject({ answer: { output: { workers: [{ id: workerId }] } } });
  // Lead's approval card issues a code through the same call
  expect(await engine({ op: 'pair' })).toMatchObject({ answer: { output: { pairing: { command: 'relay worker pair <server-url>' } } } });

  expect(await manage({ op: 'revoke', workerId })).toMatchObject({ workers: [{ status: 'revoked' }] });
  await expect(manage({ op: 'revoke', workerId })).resolves.toBeDefined();
  const unknown = await manage({ op: 'setPaused', workerId: '00000000-0000-4000-8000-000000000000' as never, paused: true }).catch((e: unknown) => e);
  expect(unknown).toMatchObject({ code: 'notFound', message: expect.not.stringMatching(/0000|No worker/) });
  await expect(manage({ op: 'setLabels', workerId, labels: [] })).rejects.toMatchObject({ code: 'conflict' });
});

test('re-probe and logs reach only an online worker that answers them, and an engine reads the log too', async () => {
  const { store } = setup();
  const asked: unknown[] = [];
  const telemetry = { cpuPercent: 12.5, memUsedMb: 2048, memTotalMb: 8192, load1m: 0.4 };
  const control = createWorkerControl({
    workers: store.workers, now: () => 5,
    link: {
      reprobe: async (id) => void asked.push(['reprobe', id]),
      logs: async (id, lines) => (asked.push(['logs', id, lines]), { lines: ['Connected'], truncated: false }),
      installTool: async (id, tool) => (asked.push(['installTool', id, tool]), { ok: false, error: 'npm failed' }),
      provision: async (id, tools) => (asked.push(['provision', id, tools]), { ok: true, results: [{ tool: 'git', status: 'installed', error: null }] }),
      dropAdmin: async (id) => (asked.push(['dropAdmin', id]), { ok: true, error: null, admin: 'other' }),
      isProvisioning: () => true,
      telemetry: () => telemetry,
      update: async (id, version) => (asked.push(['update', id, version]), { ok: true, error: null, retryable: false }),
      channel: () => null,
      onSignedIn: () => () => undefined,
    },
    version: 'v3.93.0',
  });
  const manage = control.handlers['global.workers'];
  const { code } = (await manage({ op: 'pair' })).pairing!;
  const { workerId } = await control.routes[WORKER_PATHS.pair]({ code });
  const refused = async (why: string) => {
    for (const op of ['reprobe', 'logs', 'dropAdmin'] as const) await expect(manage({ op, workerId }), op).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining(why) });
  };
  await refused('offline');
  store.workers.setStatus(workerId, 'online');
  store.workers.setCapabilities(workerId, capabilities(false));
  await refused('Update');
  store.workers.setCapabilities(workerId, { ...capabilities(false), diagnostics: true });

  expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ telemetry });
  await manage({ op: 'reprobe', workerId });
  const routes = { handlers: control.handlers } as unknown as HostRoutes;
  const call = { type: 'host.call', callId: 1, call: { name: 'global.workers', input: { op: 'logs', workerId } } };
  expect(await answerHostCall(routes, 'p-a', engineToServer.parse(call) as Extract<EngineToServer, { type: 'host.call' }>))
    .toMatchObject({ answer: { output: { logs: { workerId, lines: ['Connected'], truncated: false, fetchedAt: 5 } } } });
  const install = { op: 'installTool', workerId, tool: 'claude' } as const;
  await expect(manage(install)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Update') });
  store.workers.setCapabilities(workerId, { ...capabilities(false), diagnostics: true, toolInstall: true });
  expect((await manage(install)).installResult).toEqual({ workerId, tool: 'claude', ok: false, error: 'npm failed' });
  const provision = { op: 'provision', workerId, tools: ['git'] } as const;
  for (const older of [provision, { op: 'installTool', workerId, tool: 'agy' } as const, { op: 'installTool', workerId, tool: 'copilot' } as const]) {
    await expect(manage(older)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('Update') });
  }
  store.workers.setCapabilities(workerId, { ...capabilities(false), diagnostics: true, toolInstall: true, provision: true });
  expect(await manage(provision)).toMatchObject({
    provisionResult: { workerId, ok: true, results: [{ tool: 'git', status: 'installed' }] }, workers: [{ provisioning: true }],
  });
  const dropAdmin = { op: 'dropAdmin', workerId } as const;
  for (const admin of ['none', 'other'] as const) {
    store.workers.setCapabilities(workerId, { ...capabilities(false), diagnostics: true, admin });
    await expect(manage(dropAdmin), admin).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('no leftover') });
  }
  store.workers.setCapabilities(workerId, { ...capabilities(false), diagnostics: true, admin: 'relay_rule' });
  expect(await manage(dropAdmin)).toEqual(expect.objectContaining({ adminResult: { workerId, ok: true, error: null, admin: 'other' } }));
  const update = { op: 'update', workerId } as const;
  await expect(manage(update)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('by hand') });
  store.workers.setCapabilities(workerId, { ...capabilities(false), version: '3.92.0' });
  expect(await manage(update)).toMatchObject({ serverVersion: 'v3.93.0', updateResult: { workerId, ok: true, error: null } });
  expect(asked).toEqual([['reprobe', workerId], ['logs', workerId, 200], ['installTool', workerId, 'claude'], ['provision', workerId, ['git']], ['dropAdmin', workerId], ['update', workerId, '3.93.0']]);

  await manage({ op: 'revoke', workerId });
  await refused('revoked');
  await expect(manage(install)).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('revoked') });
});

test('an older worker is updated once idle, again while its release is unpublished or it is busy, and never after it leaves', async () => {
  const { store } = setup();
  const clock = { now: 0 };
  const timers: { run: () => void; ms: number }[] = [];
  const load = new Map<string, number>();
  const answers: { ok: boolean; retryable: boolean }[] = [{ ok: false, retryable: true }, { ok: false, retryable: true }, { ok: true, retryable: false }];
  const asked: string[] = [];
  const gone = new AbortController();
  let signedIn: (id: string, version: string | undefined) => void = () => undefined;
  const control = createWorkerControl({
    workers: store.workers, version: 'v3.93.0', load: () => load, now: () => clock.now,
    schedule: (run, ms) => {
      const timer = { run, ms };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer), 1);
    },
    link: {
      reprobe: async () => undefined, logs: async () => ({ lines: [], truncated: false }), installTool: async () => ({ ok: true, error: null }), dropAdmin: async () => ({ ok: true, error: null, admin: 'none' }), telemetry: () => undefined,
      provision: async () => ({ ok: true, results: [] }), isProvisioning: () => false,
      update: async (id, version) => (asked.push(`${id}@${version}`), { error: null, ...(answers.shift() ?? { ok: true, retryable: false }) }),
      channel: () => ({ signal: gone.signal, send: () => undefined, listen: () => () => undefined }),
      onSignedIn: (hear) => (signedIn = hear, () => undefined),
    },
  });
  const { code } = (await control.handlers['global.workers']({ op: 'pair' })).pairing!;
  const { workerId } = await control.routes[WORKER_PATHS.pair]({ code });
  const retry = (): void => {
    clock.now += 120_000;
    timers.shift()?.run();
  };

  signedIn(workerId, '3.93.0');
  signedIn(workerId, undefined);
  signedIn(workerId, '0.0.0-dev');
  expect(asked).toEqual([]); // up to date, or not a release

  load.set(workerId, 1);
  signedIn(workerId, '3.92.0');
  for (let minute = 0; minute < 30; minute += 2) retry();
  expect(asked).toEqual([]); // busy: waits, past the 20 minutes a release gets to be published
  load.clear();
  retry();
  await vi.waitFor(() => expect(timers).toHaveLength(1)); // not published yet: waits again
  retry();
  await vi.waitFor(() => expect(timers).toHaveLength(1));
  retry();
  await vi.waitFor(() => expect(asked).toHaveLength(3));
  expect(timers).toEqual([]);
  expect(new Set(asked)).toEqual(new Set([`${workerId}@3.93.0`]));

  answers.push({ ok: false, retryable: true });
  signedIn(workerId, '3.92.0');
  gone.abort();
  expect(timers).toEqual([]); // the disconnect cancelled it
  control.close();
});

test('signing a worker in runs the tool there, takes the owner\'s code and ends once the worker says it is signed in', async () => {
  const { store, control, manage, redeem, issue, worker, signIns } = setup();
  const { workerId } = await redeem((await issue()).code);
  store.workers.setCapabilities(workerId, capabilities(false));
  await expect(manage({ op: 'signIn', workerId, tool: 'agy' })).rejects.toMatchObject({ code: 'conflict' });

  const starting = manage({ op: 'signIn', workerId, tool: 'claude', methodId: 'claudeai' });
  const login = await worker.asked('signin.run', 'login');
  expect(worker.sent.at(-1)).toMatchObject({ tool: 'claude', args: ['auth', 'login', '--claudeai'] });
  worker.say({ type: 'signin.output', signInId: login, stream: 'stdout', chunk: `${CLAUDE_URL}\n` });
  expect((await starting).workers[0]?.signIns).toEqual([{ tool: 'claude', flow: expect.objectContaining({ phase: 'waiting', interaction: expect.objectContaining({ kind: 'browser_code', url: CLAUDE_URL }) }) }]);

  // Lead never carries the code
  const routes = { handlers: control.handlers } as unknown as HostRoutes;
  const call = { type: 'host.call', callId: 1, call: { name: 'global.workers', input: { op: 'signInCode', workerId, tool: 'claude', code: 'one-time' } } };
  expect(await answerHostCall(routes, 'p-a', engineToServer.parse(call) as Extract<EngineToServer, { type: 'host.call' }>)).toMatchObject({ type: 'host.error' });

  const submitted = manage({ op: 'signInCode', workerId, tool: 'claude', code: 'one-time' });
  await worker.asked('signin.input');
  expect(worker.sent.at(-1)).toEqual({ type: 'signin.input', signInId: login, chunk: 'one-time\n' });
  worker.say({ type: 'signin.exit', signInId: login, code: 0 });
  const status = await worker.asked('signin.run', 'status');
  worker.say({ type: 'signin.exit', signInId: status, code: 0 });
  const check = await worker.asked('signin.check');
  worker.say({ type: 'signin.checked', signInId: check, capabilities: capabilities(true) });
  expect((await submitted).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'succeeded' } }]);
  expect(worker.listeners.size).toBe(0);
  await signIns.close();
});

test('signing out runs the logout there and trusts the worker\'s own check, even when a headless worker\'s logout fails on its keyring', async () => {
  const { store, manage, redeem, issue, worker, signIns } = setup();
  const { workerId } = await redeem((await issue()).code);
  store.workers.setCapabilities(workerId, capabilities(true));

  const done = manage({ op: 'signOut', workerId, tool: 'agy' });
  const logout = await worker.asked('signin.run', 'logout');
  expect(worker.sent.at(-1)).toMatchObject({ tool: 'agy', args: ['logout'] });
  worker.say({ type: 'signin.output', signInId: logout, stream: 'stderr', chunk: 'Error: org.freedesktop.secrets was not provided by any .service files\n' });
  worker.say({ type: 'signin.exit', signInId: logout, code: 1 });
  worker.say({ type: 'signin.checked', signInId: await worker.asked('signin.check'), capabilities: capabilities(false) });
  await expect(done).resolves.toBeDefined();

  // still signed in afterwards: that is the failure, with the program's last line
  const stuck = manage({ op: 'signOut', workerId, tool: 'claude' });
  const again = await worker.asked('signin.run', 'auth');
  worker.say({ type: 'signin.output', signInId: again, stream: 'stderr', chunk: 'no keyring\n' });
  worker.say({ type: 'signin.exit', signInId: again, code: 1 });
  const checks = worker.sent.filter((each) => each.type === 'signin.check').length;
  await vi.waitFor(() => expect(worker.sent.filter((each) => each.type === 'signin.check')).toHaveLength(checks + 1));
  worker.say({ type: 'signin.checked', signInId: await worker.asked('signin.check'), capabilities: capabilities(true) });
  await expect(stuck).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('no keyring') });
  await signIns.close();
});

test('cancelling, timing out or losing the worker stops the program there and leaves nothing listening', async ({ onTestFinished }) => {
  const { store, manage, redeem, issue, worker, signIns } = setup();
  const { workerId } = await redeem((await issue()).code);
  store.workers.setCapabilities(workerId, capabilities(false));
  const run = async () => {
    const before = worker.sent.length;
    const answer = manage({ op: 'signIn', workerId, tool: 'codex' });
    const id = await vi.waitFor(() => {
      const frame = worker.sent.slice(before).find((each) => each.type === 'signin.run');
      if (!frame || !('signInId' in frame)) throw new Error('not started yet');
      return frame.signInId;
    });
    return { answer, id };
  };
  const start = async () => {
    const { answer, id } = await run();
    worker.say({ type: 'signin.output', signInId: id, stream: 'stdout', chunk: 'https://auth.openai.com/codex/device\n  ABCD-12345\n' });
    await answer;
    return id;
  };

  const first = await start();
  expect((await manage({ op: 'signInCancel', workerId, tool: 'codex' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'cancelled' } }]);
  expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: first });
  expect(worker.listeners.size).toBe(0);

  // before the worker has given a link, cancelling also ends the wait for one
  const linkless = await run();
  await manage({ op: 'signInCancel', workerId, tool: 'codex' });
  expect((await linkless.answer).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'cancelled' } }]);
  expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: linkless.id });

  // a worker's tool cannot be given an API key, so its failure does not suggest one
  const refused = await run();
  worker.say({ type: 'signin.output', signInId: refused.id, stream: 'stderr', chunk: 'Error: HTTP 403 Forbidden: device code login is not enabled for this workspace\n' });
  worker.say({ type: 'signin.exit', signInId: refused.id, code: 1 });
  expect((await refused.answer).workers[0]?.signIns[0]?.flow.message).toMatch(/in ChatGPT Security Settings\.$/);

  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const late = await start();
  await vi.advanceTimersByTimeAsync(900_000); // the device code's life
  vi.useRealTimers();
  expect((await manage({ op: 'list' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'failed' } }]);
  expect(worker.sent.at(-1)).toEqual({ type: 'signin.cancel', signInId: late });
  expect(worker.listeners.size).toBe(0);

  await start();
  worker.disconnect();
  await vi.waitFor(async () => expect((await manage({ op: 'list' })).workers[0]?.signIns).toMatchObject([{ flow: { phase: 'failed' } }]));
  expect(worker.listeners.size).toBe(0);
  await signIns.close();
});

test('a machine redeems its code over HTTP with no user sign-in, only over a safe transport', async () => {
  const { store, control, issue } = setup();
  const nobody: AuthProvider = { authenticate: async () => null };
  const routes = router(control.routes, (_req, res) => void res.writeHead(404).end());
  const handle = guardedHandler({ db: {} as never, auth: nobody, version: '1', serve: routes, publicAssets: { serve: routes, isPreviewHost: () => false } });
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${WORKER_PATHS.pair}`;
    const post = (code: string, headers: IncomingHttpHeaders = {}) =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers as Record<string, string>) }, body: JSON.stringify({ code }) });
    const { code } = await issue();

    expect((await post(code, { 'x-forwarded-proto': 'http' })).status).toBe(403);
    const paired = await post(code);
    expect(paired.status).toBe(200);
    const { workerId, credential } = (await paired.json()) as { workerId: never; credential: string };
    expect(store.workers.authenticate(workerId, credential)).toBe(true);
    expect((await post(code)).status).toBe(401);
  } finally {
    server.close();
  }
});

test('a machine that knocks joins only once the owner approves it, collects its identity once, and can be denied or expire', async () => {
  const { clock, store, control, changed, manage } = setup();
  const join = (input: WorkerJoinRequest) => control.routes[WORKER_PATHS.join](input);
  const knock = async (name: string) => (await join({ op: 'request', name })) as Extract<WorkerJoinAnswer, { status: 'waiting' }>;

  const { requestId, secret, checkCode } = await knock('box\u0007');
  expect(checkCode).toMatch(/^[A-Z2-9]{6}$/);
  expect((await manage({ op: 'list' })).requests).toEqual([expect.objectContaining({ requestId, name: 'box', checkCode })]);
  expect(await join({ op: 'poll', requestId, secret })).toEqual({ status: 'pending' });
  expect(store.workers.list()).toEqual([]);

  expect((await manage({ op: 'approveJoin', requestId })).requests).toEqual([]);
  expect(await join({ op: 'poll', requestId, secret: 'guessed' })).toEqual({ status: 'expired' });
  const approved = (await join({ op: 'poll', requestId, secret })) as Extract<WorkerJoinAnswer, { status: 'approved' }>;
  expect(store.workers.authenticate(approved.workerId, approved.credential)).toBe(true);
  expect(await join({ op: 'poll', requestId, secret })).toEqual({ status: 'expired' });

  const unwanted = await knock('other');
  await manage({ op: 'denyJoin', requestId: unwanted.requestId });
  expect(await join({ op: 'poll', requestId: unwanted.requestId, secret: unwanted.secret })).toEqual({ status: 'denied' });
  const stale = await knock('late');
  clock.now = stale.expiresAt;
  await expect(manage({ op: 'approveJoin', requestId: stale.requestId })).rejects.toMatchObject({ code: 'conflict' });

  // a flood is refused rather than pushing out what already waits
  for (let n = 0; n < 8; n += 1) await knock(`m${n}`);
  await expect(join({ op: 'request' })).rejects.toMatchObject({ status: 429 });
  // denying makes room even when the machines have gone and never collect the answer
  for (const { requestId: id } of (await manage({ op: 'list' })).requests) await manage({ op: 'denyJoin', requestId: id });
  const genuine = await knock('genuine');
  await manage({ op: 'approveJoin', requestId: genuine.requestId });
  expect(await join({ op: 'poll', requestId: genuine.requestId, secret: genuine.secret })).toMatchObject({ status: 'approved' });
  expect(changed.joins).toBeGreaterThan(0);
  expect(store.workers.list()).toHaveLength(2);
});

test('an SSH setup runs in the background and reports each step', async () => {
  const { manage } = setup();
  await expect(manage({ op: 'sshSetup', host: '-bad', serverUrl: 'https://relay.example.com' })).rejects.toMatchObject({ code: 'invalid' });
  await expect(manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'http://localhost:4000' })).rejects.toMatchObject({ code: 'invalid' });
  const started = await manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'https://relay.example.com' });
  expect(started.setups).toMatchObject([{ host: 'me@box', status: 'running' }]);
  await expect(manage({ op: 'sshSetup', host: 'me@box', serverUrl: 'https://relay.example.com' })).rejects.toMatchObject({ code: 'conflict' });
  // it ends at the last step, and the worker it had paired is revoked so a retry leaves only one
  await expect.poll(async () => (await manage({ op: 'list' })).setups[0]?.status, { interval: 1 }).toBe('failed');
  expect((await manage({ op: 'list' })).setups[0]!.steps.map((step) => step.status)).toEqual(['done', 'done', 'done', 'done', 'failed']);
  expect((await manage({ op: 'list' })).workers).toMatchObject([{ name: 'box', status: 'revoked' }]);
});

test('the main host is named by its hostname, unless that is blank or a container ID', () => {
  expect(['studio', ' ', '3f9a1c0b7d2e'].map(machineNameOf)).toEqual(['studio', 'Main host', 'Main host']);
});

test('the main host is listed with live load and capabilities, installs one at a time, and the newest AI tool versions are reported', async () => {
  const { store } = setup();
  const toolsDir = await mkdtemp(join(tmpdir(), 'relay-tools-'));
  onTestFinished(() => rm(toolsDir, { recursive: true, force: true }));
  const found = { ...capabilities(true), tools: [...capabilities(true).tools, { name: 'git', ready: true }] };
  const probe = vi.fn(async () => found);
  const installs: string[][] = [];
  let finish = (): void => undefined;
  const run = vi.fn(async (command: string, args: readonly string[]) => {
    installs.push([command, ...args]);
    await new Promise<void>((done) => (finish = done));
    return { code: 0, output: '' };
  });
  const telemetry = { cpuPercent: 3, memUsedMb: 1024, memTotalMb: 8192, load1m: 0.2 };
  const localHost = createLocalHost({ toolsDir, run, telemetry: () => telemetry, load: () => ({ running: 1, slots: 4 }), probe, platform: 'linux', uid: 0 });
  const control = createWorkerControl({
    workers: store.workers, localHost, version: '3.93.0', sshPublicKey: async () => 'ssh-ed25519 AAAA relay',
    hostStats: () => ({ uptimeMs: 7, activeEngines: 1, totalEngines: 2, disk: { freeBytes: 10, totalBytes: 20 } }),
    cliVersions: () => [{ tool: 'claude', version: '2.1.353' }, { tool: 'codex', version: '0.179.0' }],
  });
  const manage = control.handlers['global.workers'];

  const first = await manage({ op: 'list' });
  expect(first.availableVersions).toEqual([{ tool: 'claude', version: '2.1.353' }, { tool: 'codex', version: '0.179.0' }]);
  expect(first.localHost).toMatchObject({ name: machineNameOf(), running: 1, slots: 4, telemetry, capabilities: null, provisioning: false, uptimeMs: 7, activeEngines: 1, totalEngines: 2, disk: { freeBytes: 10, totalBytes: 20 } });
  expect(first.sshPublicKey).toBe('ssh-ed25519 AAAA relay');
  await manage({ op: 'reprobeLocal' });
  expect((await manage({ op: 'list' })).localHost?.capabilities).toEqual(found);

  // a named AI tool is installed again (an upgrade) even though it was found, a ready git is skipped; a second request waits for none
  const running = manage({ op: 'provisionLocal', tools: ['git', 'claude'] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  expect((await manage({ op: 'list' })).localHost?.provisioning).toBe(true);
  await expect(manage({ op: 'provisionLocal', tools: ['codex'] })).rejects.toMatchObject({ code: 'conflict' });
  const upgraded = { ...found, cpuCores: 12 };
  probe.mockResolvedValue(upgraded);
  finish();
  await running;
  expect(installs[0]).toEqual(expect.arrayContaining(['npm', '@anthropic-ai/claude-code@latest']));
  expect(installs).toHaveLength(1);
  // the install ends with a fresh look at the machine
  expect((await manage({ op: 'list' })).localHost).toMatchObject({ provisioning: false, capabilities: upgraded });

  // an install that ran cleanly but left the tool missing from the fresh probe is not reported as done
  const unusable = manage({ op: 'provisionLocal', tools: ['copilot'] });
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  finish();
  await expect(unusable).rejects.toMatchObject({ message: expect.stringContaining('Couldn’t install GitHub Copilot'), payload: { detail: 'copilot: installed but not usable' } });
});

test('the Workers answer names each machine\'s running jobs, the main host\'s lowered limit, overruled checks and left-signed-out tools', async () => {
  const { store } = setup();
  const toolsDir = await mkdtemp(join(tmpdir(), 'relay-tools-'));
  onTestFinished(() => rm(toolsDir, { recursive: true, force: true }));
  const localHost = createLocalHost({
    toolsDir, run: async () => ({ code: 0, output: '' }), telemetry: () => ({ cpuPercent: 97, memUsedMb: 1, memTotalMb: 8, load1m: 5 }),
    load: () => ({ running: 1, slots: 2 }), probe: async () => capabilities(true), platform: 'linux', uid: 0,
  });
  const clock = { now: 1_000 };
  const remote = '11111111-1111-4111-8111-111111111111';
  store.workers.create({ id: remote as never, name: 'box', credential: 'secret' });
  const jobs = vi.fn(async () => [
    { projectId: 'p-a', title: 'Fix login', step: 'build', startedAt: 500, workerId: null },
    { projectId: 'p-b', title: 'Add chart', step: 'checks', startedAt: 700, workerId: remote },
    { projectId: 'p-gone', title: 'Old', step: 'build', startedAt: 1, workerId: 'someone-else' },
  ]);
  const overruled = vi.fn(async () => new Map([[remote, { slices: 3, lastSeenAt: 900 }]]));
  const control = createWorkerControl({
    workers: store.workers, localHost, now: () => clock.now,
    fleet: { jobs, overruled, projectName: (id) => ({ 'p-a': 'Alpha', 'p-b': 'Beta' })[id] ?? id },
    localLimit: () => ({ baseSlots: 8, throttleReason: 'cpu' }),
  });
  const manage = control.handlers['global.workers'];

  const listed = await manage({ op: 'list' });
  expect(listed.localHost).toMatchObject({ slots: 2, baseSlots: 8, throttleReason: 'cpu', liveJobs: [{ projectName: 'Alpha', title: 'Fix login', step: 'build', startedAt: 500 }] });
  expect(listed.workers[0]).toMatchObject({ liveJobs: [{ projectName: 'Beta', title: 'Add chart', step: 'checks', startedAt: 700 }], reliability: { overruledSlices: 3 } });
  // the next poll within a few seconds does not ask the engines again
  await manage({ op: 'list' });
  expect(jobs).toHaveBeenCalledTimes(1);

  // leave-signed-out choices are kept per machine, this computer's or a worker's
  await manage({ op: 'setIgnoredTools', workerId: remote as never, tools: ['agy'] });
  await manage({ op: 'setIgnoredTools', tools: ['codex'] });
  const after = await manage({ op: 'list' });
  expect(after.workers[0]?.ignoredTools).toEqual(['agy']);
  expect(after.localHost?.ignoredTools).toEqual(['codex']);
});

test('a worker\'s saved tools are named by their project, and caches from before markers named it take the same key\'s owner on this computer', async () => {
  const { store } = setup();
  const toolsDir = await mkdtemp(join(tmpdir(), 'relay-tools-'));
  onTestFinished(() => rm(toolsDir, { recursive: true, force: true }));
  const env = (key: string, extra: object = {}) => ({ key, sizeBytes: 10, updatedAt: 1, ...extra });
  const here = { ...capabilities(true), cachedEnvs: [env('old-key', { projectId: 'p-a', projectName: 'Alpha' })] };
  const localHost = createLocalHost({ toolsDir, run: async () => ({ code: 0, output: '' }), telemetry: () => ({ cpuPercent: 1, memUsedMb: 1, memTotalMb: 8, load1m: 0 }), load: () => ({ running: 0, slots: 1 }), probe: async () => here, platform: 'linux', uid: 0 });
  const remote = '11111111-1111-4111-8111-111111111111';
  store.workers.create({ id: remote as never, name: 'box', credential: 'secret' });
  store.workers.setCapabilities(remote as never, { ...capabilities(true), cachedEnvs: [env('old-key'), env('marked', { projectId: 'p-b' }), env('unknown')] });
  const control = createWorkerControl({ workers: store.workers, localHost, fleet: { jobs: async () => [], overruled: async () => new Map(), projectName: (id) => ({ 'p-b': 'Beta' })[id] ?? id } });
  const manage = control.handlers['global.workers'];
  await manage({ op: 'reprobeLocal' });
  const [worker] = (await manage({ op: 'list' })).workers;
  expect(worker?.capabilities?.cachedEnvs).toEqual([
    env('old-key', { projectId: 'p-a', projectName: 'Alpha' }),
    env('marked', { projectId: 'p-b', projectName: 'Beta' }),
    env('unknown'),
  ]);
});

describe('worker-joins', () => {
  function joins() {
    const time = 1_000;
    const timers = new Map<number, () => void>();
    let next = 0;
    const duringSchedule = vi.fn<() => void>();
    const admit = vi.fn((name: string) => ({ workerId: `w-${name}` as never, credential: 'c' }));
    const requests = createJoinRequests({
      admit,
      now: () => time,
      schedule: (run) => {
        const id = next++;
        timers.set(id, run);
        duringSchedule();
        return () => void timers.delete(id);
      },
      onChange: () => {},
    });
    const knock = (name?: string) => {
      const answer = requests.answer({ op: 'request', ...(name === undefined ? {} : { name }) });
      if (answer.status !== 'waiting') throw new Error('expected a waiting request');
      return answer;
    };
    return { requests, timers, admit, knock, duringSchedule };
  }

  test('a repeat knock from the same machine replaces its earlier one, even when the queue is full', () => {
    const { requests, timers, knock } = joins();
    const first = knock('  Studio\u0007 ');
    const again = knock('Studio');
    expect(requests.waiting().map((each) => each.requestId)).toEqual([again.requestId]);
    expect(timers.size).toBe(1);
    expect(requests.answer({ op: 'poll', requestId: again.requestId, secret: first.secret })).toEqual({ status: 'expired' });
    expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toEqual({ status: 'expired' });
    for (let i = 0; i < 7; i++) knock(`box-${i}`);
    expect(requests.waiting()).toHaveLength(8);
    const replaced = knock('Studio');
    expect(requests.waiting()).toHaveLength(8);
    expect(requests.answer({ op: 'poll', requestId: replaced.requestId, secret: replaced.secret })).toEqual({ status: 'pending' });
  });

  test('different machines wait independently, and an unnamed one is called Remote worker', () => {
    const { requests, knock } = joins();
    knock('Studio');
    knock('Laptop');
    knock();
    knock('\u0007 ');
    expect(requests.waiting().map((each) => each.name)).toEqual(['Studio', 'Laptop', 'Remote worker']);
  });

  test('approving a machine leaves none of its requests waiting; the approved one stays collectable once while it knocks again', () => {
    const { requests, timers, admit, knock, duringSchedule } = joins();
    const laptop = knock('Laptop');
    // Re-enter before the outer request is stored so approval must handle two waiting requests.
    duringSchedule.mockImplementationOnce(() => { knock(' Studio '); });
    const first = knock('Studio');
    expect(requests.waiting().map((each) => each.name)).toEqual(['Laptop', 'Studio', 'Studio']);
    requests.decide(first.requestId, 'approved');
    expect(timers.size).toBe(2);
    expect(requests.waiting().map((each) => each.requestId)).toEqual([laptop.requestId]);
    const again = knock('Studio');
    requests.decide(again.requestId, 'approved');
    expect(requests.waiting().map((each) => each.requestId)).toEqual([laptop.requestId]);
    expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toMatchObject({ status: 'approved' });
    expect(requests.answer({ op: 'poll', requestId: first.requestId, secret: first.secret })).toEqual({ status: 'expired' });
    expect(admit).toHaveBeenCalledTimes(1);
  });
});
