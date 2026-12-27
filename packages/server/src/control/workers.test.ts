import { engineToServer, WORKER_PATHS, type EngineToServer, type RpcInput } from '@relay-v3/contract';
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
  const control = createWorkerControl({ workers: store.workers, load: () => load, now: () => clock.now });
  const manage = (input: RpcInput<'global.workers'>) => control.handlers['global.workers'](input);
  const redeem = (code: string) => control.routes[WORKER_PATHS.pair]({ code });
  const issue = async () => (await manage({ op: 'pair', name: 'box' })).pairing!;
  return { clock, store, load, control, manage, redeem, issue };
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
