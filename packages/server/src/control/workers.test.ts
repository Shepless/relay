import {
  engineToServer, WORKER_PATHS, type EngineToServer, type RpcInput, type ServerFrame, type WorkerCapabilities, type WorkerJoinAnswer, type WorkerJoinRequest,
} from '@relay-v3/contract';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, vi } from 'vitest';
import type { AuthProvider } from '../auth/provider';
import { createWorkerSignIns } from '../worker/auth';
import type { WorkerChannel } from '../worker/link';
import { router } from '../http/router';
import { guardedHandler } from '../index';
import { controlStore } from './fixture';
import { answerHostCall, type HostRoutes } from './rpcs';
import { createWorkerControl } from './workers';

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

test('routing and authorization change one project, revoking ends both, and an engine reaches only its own project', async () => {
  const { store, load, control, manage, redeem, issue } = setup();
  const { workerId } = await redeem((await issue()).code);
  // load is what the arbiter holds; slots come from what the worker reported (none yet, so no room is claimed)
  load.set(workerId, 1);
  expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ running: 1, slots: 0 });
  store.workers.setCapabilities(workerId, { os: 'linux', arch: 'x64', cpuCores: 8, memoryMb: 16_384, tools: [], browser: { ready: false }, webgl: { ready: false } });
  expect((await manage({ op: 'list' })).workers[0]).toMatchObject({ slots: 2 });

  await manage({ op: 'authorize', workerId, projectId: 'p-a', allowed: true });
  await manage({ op: 'authorize', workerId, projectId: 'p-b', allowed: true });
  expect(await manage({ op: 'setProjectRouting', projectId: 'p-a', mode: 'prefer_remote', needs: ['git'] })).toMatchObject({
    workers: [{ projectIds: ['p-a', 'p-b'] }],
    projects: [{ projectId: 'p-a', mode: 'prefer_remote', needs: ['git'] }, { projectId: 'p-b', mode: 'local', needs: [] }],
  });
  await expect(manage({ op: 'authorize', workerId, projectId: 'nope', allowed: true })).rejects.toMatchObject({ code: 'notFound' });

  const routes = { handlers: control.handlers } as unknown as HostRoutes;
  const engine = (input: unknown) =>
    answerHostCall(routes, 'p-a', engineToServer.parse({ type: 'host.call', callId: 1, call: { name: 'global.workers', input } }) as Extract<EngineToServer, { type: 'host.call' }>);
  for (const input of [{ op: 'authorize', workerId, projectId: 'p-b', allowed: false }, { op: 'setProjectRouting', projectId: 'p-b', mode: 'remote_only', needs: [] }]) {
    expect(await engine(input)).toMatchObject({ type: 'host.error', error: { code: 'invalid' } });
  }
  const seen = await engine({ op: 'list' });
  expect(seen).toMatchObject({ answer: { output: { workers: [{ projectIds: ['p-a'] }], projects: [{ projectId: 'p-a' }] } } });
  expect(JSON.stringify(seen)).not.toContain('p-b');
  // Lead's approval card issues a code through the same call
  expect(await engine({ op: 'pair' })).toMatchObject({ answer: { output: { pairing: { command: 'relay worker pair <server-url>' } } } });

  expect(await manage({ op: 'revoke', workerId })).toMatchObject({ workers: [{ status: 'revoked', projectIds: [] }] });
  expect(store.workers.routing('p-a')).toEqual({ mode: 'prefer_remote', needs: ['git'] });
  await expect(manage({ op: 'authorize', workerId, projectId: 'p-a', allowed: true })).rejects.toMatchObject({ code: 'conflict' });
  await expect(manage({ op: 'revoke', workerId })).resolves.toBeDefined();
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
      telemetry: () => telemetry,
    },
  });
  const manage = control.handlers['global.workers'];
  const { code } = (await manage({ op: 'pair' })).pairing!;
  const { workerId } = await control.routes[WORKER_PATHS.pair]({ code });
  const refused = async (why: string) => {
    for (const op of ['reprobe', 'logs'] as const) await expect(manage({ op, workerId }), op).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining(why) });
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
  expect(asked).toEqual([['reprobe', workerId], ['logs', workerId, 200]]);

  await manage({ op: 'revoke', workerId });
  await refused('revoked');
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

test('cancelling, timing out or losing the worker stops the program there and leaves nothing listening', async () => {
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
