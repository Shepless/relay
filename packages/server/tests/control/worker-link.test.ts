import { WORKER_BASE_PROVISION_TOOLS, WORKER_PATHS, type WorkerCapabilities, type WorkerId, WORKER_FILE_HEADERS, type JobId, type ServerToEngine } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { localProvider } from '../../src/auth/provider';
import { guardedUpgrade } from '../../src/index';
import { createWorkerLink, workerTransportAllowed } from '../../src/worker/link';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { router } from '../../src/http/router';
import { createWorkerFiles } from '../../src/http/worker-files';
import { createJobRelay } from '../../src/worker/jobs';

const id = '11111111-1111-4111-8111-111111111111' as WorkerId;
const credential = 'long-random-credential';
const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 4, memoryMb: 8000, tools: [], browser: { ready: false }, webgl: { ready: false } };
const auth = { type: 'auth', protocol: 1, workerId: id, credential, capabilities };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A server with one paired worker, its link's timers held here so a test fires them itself. */
async function host() {
  const { conn, store } = openGlobalStore(':memory:');
  store.workers.create({ id, name: 'box', credential });
  store.workers.setStatus(id, 'online');
  const timers = new Set<{ run: () => void; ms: number }>();
  const link = createWorkerLink({
    workers: store.workers,
    schedule: (run, ms) => {
      const timer = { run, ms };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
  });
  conn.onChange(({ table, entityId }) => table === 'workers' && link.recheck(String(entityId)));
  const upgrade = guardedUpgrade(localProvider(), () => undefined, undefined, link);
  const server: Server = createServer();
  server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => conn.db.close(), () => void server.close(), () => link.close());
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${WORKER_PATHS.link}`;

  /** A worker's side of one connection: `closed` resolves with the server's close code. */
  const connect = async () => {
    const socket = new WebSocket(url);
    const received: unknown[] = [];
    socket.addEventListener('message', (event) => received.push(JSON.parse(String(event.data))));
    const closed = new Promise<number>((resolve) => socket.addEventListener('close', (event) => resolve(event.code)));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve);
      socket.addEventListener('error', reject);
    });
    const send = (frame: unknown) => socket.send(JSON.stringify(frame));
    return { send, received, closed, close: () => socket.close() };
  };
  const signedIn = async () => {
    const worker = await connect();
    worker.send(auth);
    await vi.waitFor(() => expect(worker.received).toEqual([{ type: 'auth.ok' }]));
    return worker;
  };
  const status = () => store.workers.list()[0]?.status;
  const fire = (ms: number) => [...timers].filter((timer) => timer.ms === ms).forEach((timer) => timer.run());
  return { conn, store, link, timers, connect, signedIn, status, fire, url };
}

test('each worker that signs in is announced with the release it reports', async () => {
  const { link, connect } = await host();
  const heard: unknown[] = [];
  const stop = link.onSignedIn((workerId, version) => void heard.push([workerId, version]));
  const worker = await connect();
  worker.send({ ...auth, capabilities: { ...capabilities, version: '3.90.0' } });
  await vi.waitFor(() => expect(heard).toEqual([[id, '3.90.0']]));
  stop();
});

test('a worker is let in only by signing in with its first frame, before the deadline', async () => {
  const { connect, status, fire, timers } = await host();
  expect(status()).toBe('offline'); // left over online from before this server started

  for (const [frame, code] of [
    [{ type: 'heartbeat' }, 4400],
    [{ ...auth, credential: 'wrong' }, 4401],
  ] as const) {
    const worker = await connect();
    worker.send(frame);
    expect(await worker.closed).toBe(code);
  }
  const slow = await connect();
  fire(10_000);
  expect(await slow.closed).toBe(4408);
  expect([status(), timers.size]).toEqual(['offline', 0]);
});

test('a newer connection fences the old one, and 20 seconds of silence drops the worker', async () => {
  const { signedIn, status, fire, timers, store } = await host();
  const first = await signedIn();
  // a worker that names no address is shown at the one the server sees it connect from
  expect(store.workers.list()[0]?.capabilities).toEqual({ ...capabilities, address: '127.0.0.1' });

  const second = await signedIn();
  expect(await first.closed).toBe(4409);
  expect([status(), timers.size]).toEqual(['online', 1]);

  const before = [...timers][0];
  second.send({ type: 'heartbeat' });
  await vi.waitFor(() => expect([...timers][0]).not.toBe(before));
  fire(20_000);
  expect(await second.closed).toBe(4408);
  expect([status(), timers.size]).toEqual(['offline', 0]);
});

test('a worker\'s latest reported load is kept while it is connected and cleared when it disconnects', async () => {
  const { signedIn, link, timers } = await host();
  const worker = await signedIn();
  expect(link.telemetry(id)).toBeUndefined();
  const first = { cpuPercent: 12.5, memUsedMb: 2048, memTotalMb: 8192, load1m: 0.4 };
  const second = { ...first, cpuPercent: 80 };
  worker.send({ type: 'heartbeat', telemetry: first });
  worker.send({ type: 'heartbeat', telemetry: second });
  await vi.waitFor(() => expect(link.telemetry(id)).toEqual(second));
  // an older worker's bare heartbeat does not erase it: wait until it re-arms the silence timer, so it was handled
  const before = [...timers][0];
  worker.send({ type: 'heartbeat' });
  await vi.waitFor(() => expect([...timers][0]).not.toBe(before));
  expect([...link.telemetries()]).toEqual([[id, second]]);

  worker.close();
  await vi.waitFor(() => expect(link.telemetries().size).toBe(0));
});

test('revoking disconnects a signed-in worker at once, and it never signs in again', async () => {
  const { signedIn, connect, status, store } = await host();
  const worker = await signedIn();
  store.workers.revoke(id);
  expect(await worker.closed).toBe(4401);
  expect(status()).toBe('revoked');
  const again = await connect();
  again.send(auth);
  expect(await again.closed).toBe(4401);
});

test('a re-probe stores what the worker found, its log comes back, and neither waits past its limit or the connection', async () => {
  const { signedIn, link, store, fire, timers, status } = await host();
  await expect(link.logs(id)).rejects.toMatchObject({ code: 'conflict' });
  const worker = await signedIn();
  const asked = async (type: string) =>
    vi.waitFor(() => {
      const frame = (worker.received as { type: string; requestId?: string }[]).findLast((each) => each.type === type);
      if (!frame) throw new Error(`no ${type} yet`);
      return frame;
    });

  const probing = link.reprobe(id);
  const { requestId } = await asked('reprobe');
  worker.send({ type: 'reprobed', requestId, capabilities: { ...capabilities, cpuCores: 32, address: '192.168.1.20' } });
  await probing;
  expect([store.workers.list()[0]?.capabilities?.cpuCores, store.workers.list()[0]?.capabilities?.address]).toEqual([32, '192.168.1.20']);

  const reading = link.logs(id, 20);
  const logs = await asked('logs');
  expect(logs).toMatchObject({ lines: 20 });
  worker.send({ type: 'logs_result', requestId: logs.requestId, lines: ['Connected'], truncated: true });
  expect(await reading).toEqual({ lines: ['Connected'], truncated: true });
  expect(timers.size).toBe(1); // only the silence timer is left

  const installing = link.installTool(id, 'codex');
  const install = await asked('install_tool');
  expect(install).toMatchObject({ tool: 'codex' });
  worker.send({ type: 'tool_installed', requestId: install.requestId, tool: 'codex', ok: false, error: 'npm failed', capabilities: { ...capabilities, cpuCores: 64 } });
  expect(await installing).toEqual({ ok: false, error: 'npm failed' });
  expect([store.workers.list()[0]?.capabilities?.cpuCores, status()]).toEqual([64, 'online']);
  expect(timers.size).toBe(1);

  const updating = link.update(id, '3.93.0');
  const update = await asked('update');
  expect(update).toMatchObject({ version: '3.93.0' });
  worker.send({ type: 'update_result', requestId: update.requestId, ok: false, error: 'not published yet', retryable: true });
  expect(await updating).toEqual({ ok: false, error: 'not published yet', retryable: true });

  // the admin removal stores the fresh scan, answers what the worker then has, and gives up after a minute
  const dropping = link.dropAdmin(id);
  const drop = await asked('drop_admin');
  expect(drop).toEqual({ type: 'drop_admin', requestId: drop.requestId });
  worker.send({ type: 'admin_dropped', requestId: drop.requestId, ok: true, error: null, capabilities: { ...capabilities, admin: 'none' } });
  expect(await dropping).toEqual({ ok: true, error: null, admin: 'none' });
  expect(store.workers.list()[0]?.capabilities?.admin).toBe('none');
  expect(timers.size).toBe(1);
  const slow = expect(link.dropAdmin(id)).rejects.toThrow('did not answer');
  await asked('drop_admin');
  fire(60_000);
  await slow;

  const late = expect(link.logs(id)).rejects.toThrow('did not answer');
  fire(15_000);
  await late;
  const lost = expect(link.reprobe(id)).rejects.toThrow('disconnected');
  fire(20_000);
  await lost;
  expect(timers.size).toBe(0);
});

test('a worker missing tools is provisioned once per connection unless paused, and requests share the run', async () => {
  const { signedIn, connect, link, store, conn, fire } = await host();
  // placement is told once each run ends, by then reading the worker as free
  const ended: boolean[] = [];
  link.onProvisioningEnded((workerId) => ended.push(workerId === id && !link.isProvisioning(id)));
  const able = { ...capabilities, provision: true };
  type Sent = { type: string; requestId: string; tools?: readonly string[] };
  const provisionsSent = (worker: { received: unknown[] }) => (worker.received as Sent[]).filter((frame) => frame.type === 'provision');
  /** Waits until the server has handled everything sent before it. */
  const handled = async (worker: { send(frame: unknown): void }, load1m: number) => {
    worker.send({ type: 'heartbeat', telemetry: { cpuPercent: 0, memUsedMb: 0, memTotalMb: 1, load1m } });
    await vi.waitFor(() => expect(link.telemetry(id)?.load1m).toBe(load1m));
  };

  // an older worker is never asked
  const older = await signedIn();
  expect([provisionsSent(older), link.isProvisioning(id)]).toEqual([[], false]);

  older.close();
  await vi.waitFor(() => expect(store.workers.list()[0]?.status).toBe('offline'));
  // placement reads the worker as soon as a write announces it online, so it must already read as provisioning
  const announced: boolean[] = [];
  const unhear = conn.onChange(() => {
    if (store.workers.list()[0]?.status === 'online') announced.push(link.isProvisioning(id));
  });
  const worker = await connect();
  worker.send({ ...auth, capabilities: able });
  await vi.waitFor(() => expect(provisionsSent(worker)).toHaveLength(1));
  unhear();
  expect([link.isProvisioning(id), announced]).toEqual([true, [true]]);
  const [{ requestId, tools }] = provisionsSent(worker) as [Sent];
  // unasked, only the base tools are named: an older worker given none would install every one it knows
  expect(tools).toEqual(WORKER_BASE_PROVISION_TOOLS);
  await expect(link.provision(id, ['python3'])).rejects.toMatchObject({ code: 'conflict' });
  const joined = link.provision(id, ['git']);
  const results = [{ tool: 'git', status: 'failed', error: 'no package manager' }];
  worker.send({ type: 'provision_result', requestId, ok: false, results, capabilities: { ...able, cpuCores: 16 } });
  expect(await joined).toEqual({ ok: false, results });
  expect([store.workers.list()[0]?.capabilities?.cpuCores, link.isProvisioning(id), ended]).toEqual([16, false, [true]]);
  // still missing tools, but not asked again on this connection
  await handled(worker, 1);
  expect(provisionsSent(worker)).toHaveLength(1);

  // a run that times out writes nothing, yet still ends
  const timedOut = expect(link.provision(id)).rejects.toThrow('in time');
  fire(15 * 60_000);
  await timedOut;
  expect([link.isProvisioning(id), ended]).toEqual([false, [true, true]]);

  const narrow = expect(link.provision(id, ['git'])).rejects.toThrow('disconnected');
  await expect(link.provision(id)).rejects.toMatchObject({ code: 'conflict' });

  store.workers.setPaused(id, true);
  const paused = await connect();
  paused.send({ ...auth, capabilities: able });
  await narrow;
  await handled(paused, 2);
  expect(provisionsSent(paused)).toEqual([]);
});

test('plain connections are taken from private and Tailscale addresses only; a proxy must report HTTPS', async () => {
  const privately = ['127.0.0.1', '::1', '::ffff:192.168.1.4', '10.1.2.3', '172.31.0.9', '100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::1', 'fe80::1'];
  for (const address of privately) expect(workerTransportAllowed({}, address), address).toBe(true);
  for (const address of ['8.8.8.8', '::ffff:8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1', undefined]) {
    expect(workerTransportAllowed({}, address), address).toBe(false);
    expect(workerTransportAllowed({ 'x-forwarded-proto': 'https' }, address), address).toBe(false);
  }
  expect(workerTransportAllowed({ 'x-forwarded-for': '8.8.8.8', 'x-forwarded-proto': 'https' }, '127.0.0.1')).toBe(true);
  expect(workerTransportAllowed({ forwarded: 'for=8.8.8.8;proto=https' }, '127.0.0.1')).toBe(true);
  for (const headers of [
    { 'x-forwarded-for': '8.8.8.8' }, { 'cf-connecting-ip': '8.8.8.8' }, { 'x-forwarded-proto': 'http' },
    { 'x-forwarded-proto': 'https, http' }, { forwarded: 'for=8.8.8.8;proto=http' },
  ]) expect(workerTransportAllowed(headers, '127.0.0.1'), JSON.stringify(headers)).toBe(false);

  const { url } = await host();
  const status = await new Promise((resolve, reject) => {
    const headers = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'x-forwarded-proto': 'http' };
    request(url.replace('ws:', 'http:'), { headers }).on('response', (res) => resolve(res.statusCode)).on('error', reject).end();
  });
  expect(status).toBe(403);
});

// The server's part in not accepting a job's result twice, when the worker, the engine or the server itself goes part way
// through a job. The three real processes are killed in the engine's `remote-recovery.test.ts`.
describe('faults', () => {
  const workerId = '11111111-1111-4111-8111-111111111111' as WorkerId;
  const credential = 'long-random-credential';
  const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 4, memoryMb: 8000, tools: [], browser: { ready: false }, webgl: { ready: false } };
  const job = '33333333-3333-4333-8333-333333333333' as JobId;
  const commit = 'a'.repeat(40);

  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  });

  /** The store outlives its server, as `global.db` does a restart. */
  function machine() {
    const { conn, store } = openGlobalStore(':memory:');
    store.workers.create({ id: workerId, name: 'box', credential });
    const dir = mkdtempSync(join(tmpdir(), 'relay-faults-'));
    cleanups.push(() => conn.db.close(), () => rmSync(dir, { recursive: true, force: true }));

    /** One run of the server: its link, its files and its relay, and what it told the engine. */
    return async function boot() {
      const link = createWorkerLink({ workers: store.workers });
      const files = createWorkerFiles({ workers: store.workers });
      const told: Extract<ServerToEngine, { type: 'worker.job' }>[] = [];
      const relay = createJobRelay({
        link, files, dirOf: (_project, jobId) => join(dir, jobId), placement: () => workerId, send: (_project, message) => told.push(message),
      });
      const server = createServer(router(files.routes, (_req, res) => void res.writeHead(404).end()));
      server.on('upgrade', (req, socket, head) => link.accept(req, socket, head));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const stop = (): void => {
        link.close();
        server.closeAllConnections();
        server.close();
      };
      cleanups.push(stop);
      const at = `127.0.0.1:${(server.address() as AddressInfo).port}`;

      const connect = async () => {
        const socket = new WebSocket(`ws://${at}${WORKER_PATHS.link}`);
        const received: { type: string }[] = [];
        socket.addEventListener('message', (event) => received.push(JSON.parse(String(event.data)) as { type: string }));
        const closed = new Promise<void>((resolve) => socket.addEventListener('close', () => resolve()));
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve);
          socket.addEventListener('error', reject);
        });
        const send = (frame: unknown) => socket.send(JSON.stringify(frame));
        send({ type: 'auth', protocol: 1, workerId, credential, capabilities });
        await vi.waitFor(() => expect(received).toContainEqual({ type: 'auth.ok' }));
        return {
          received, closed,
          finish: (jobId: JobId) => send({ type: 'job.done', jobId, inputCommit: commit, status: 'succeeded', resultCommit: null, exitCode: null }),
        };
      };

      /** An upload of 8 bytes; `status` is undefined when the connection is cut under it. */
      const upload = (jobId: JobId, body: string) => {
        const req = request(`http://${at}/api/worker/jobs/${jobId}/files/result.bundle`, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${credential}`, [WORKER_FILE_HEADERS.worker]: workerId,
            [WORKER_FILE_HEADERS.sha256]: createHash('sha256').update('12345678').digest('hex'), 'content-length': 8,
          },
        });
        const status = new Promise<number | undefined>((resolve) => {
          req.on('response', (res) => resolve(res.statusCode));
          req.on('error', () => resolve(undefined));
        });
        req.write(body);
        if (body.length === 8) req.end();
        return status;
      };

      const start = (jobId: JobId, leaseId: string): void => relay.receive('p', {
        type: 'worker.job', leaseId,
        frame: { type: 'job.start', jobId, runId: '22222222-2222-4222-8222-222222222222' as never, inputCommit: commit, work: { kind: 'check', checks: [], timeoutMs: 1000 } },
      });
      /** What the engine heard of a job: each `job.done` by its status, and `null` for a lost one. */
      const heard = (jobId: JobId) => told.filter((message) => message.jobId === jobId).map(({ frame }) => (frame?.type === 'job.done' ? frame.status : frame));
      const landed = (jobId: JobId) => readdirSync(join(dir, jobId));
      return { relay, connect, upload, start, heard, landed, stop };
    };
  }

  /** Frames are handled in order, so once a later job's end is heard, everything sent before it has been dealt with. */
  async function drained(server: Awaited<ReturnType<ReturnType<typeof machine>>>, worker: { finish(jobId: JobId): void }) {
    const next = randomUUID() as JobId;
    server.start(next, `lease-of-${next}`);
    worker.finish(next);
    await vi.waitFor(() => expect(server.heard(next)).toEqual(['succeeded']));
  }

  test('a worker lost mid-transfer ends its job once, keeping nothing of the upload or of a late result', async () => {
    const server = await machine()();
    const first = await server.connect();
    server.start(job, 'lease-1');
    const half = server.upload(job, '1234');
    await vi.waitFor(() => expect(server.landed(job)).toHaveLength(1));

    const second = await server.connect(); // the newer connection fences the old one, as a restarted daemon's does
    await first.closed;
    expect([undefined, 410]).toContain(await half);
    await vi.waitFor(() => expect(server.landed(job)).toEqual([]));
    second.finish(job);
    await drained(server, second);
    expect(server.heard(job)).toEqual([null]);
  });

  test('a result is heard once, and none after the engine that asked for it is gone', async () => {
    const server = await machine()();
    const worker = await server.connect();
    server.start(job, 'lease-1');
    expect(await server.upload(job, '12345678')).toBe(204);
    worker.finish(job);
    worker.finish(job);
    await drained(server, worker);
    expect(server.heard(job)).toEqual(['succeeded']);

    const orphan = '55555555-5555-4555-8555-555555555555' as JobId;
    server.start(orphan, 'lease-3');
    server.relay.leaseEnded('lease-3'); // as the supervisor does when an engine exits
    await vi.waitFor(() => expect(worker.received).toContainEqual({ type: 'job.cancel', jobId: orphan }));
    expect(await server.upload(orphan, '12345678')).toBe(404);
    worker.finish(orphan);
    await drained(server, worker);
    expect(server.heard(orphan)).toEqual([]);
  });

  test('a restarted server cuts the worker off and takes nothing of the job it was running', async () => {
    const boot = machine();
    const before = await boot();
    const old = await before.connect();
    before.start(job, 'lease-1');
    before.stop();
    await old.closed; // which is what stops the worker's job

    const after = await boot();
    const worker = await after.connect();
    expect(await after.upload(job, '12345678')).toBe(404);
    worker.finish(job);
    await drained(after, worker);
    expect(after.heard(job)).toEqual([]);
  });
});
