import { engineToServer, WORKER_PATHS, type EngineToServer, type RpcInput, type WorkerJoinAnswer, type WorkerJoinRequest } from '@relay-v3/contract';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from 'vitest';
import type { AuthProvider } from '../auth/provider';
import { router } from '../http/router';
import { guardedHandler } from '../index';
import { controlStore } from './fixture';
import { answerHostCall, type HostRoutes } from './rpcs';
import { createWorkerControl } from './workers';

function setup() {
  const clock = { now: 1_000 };
  const store = controlStore(clock);
  const load = new Map<string, number>();
  const changed = { joins: 0 };
  const control = createWorkerControl({
    workers: store.workers, load: () => load, now: () => clock.now, schedule: () => () => undefined,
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
  return { clock, store, load, control, changed, manage, redeem, issue };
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
