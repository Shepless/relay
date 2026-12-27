// The server's part in not accepting a job's result twice, when the worker, the engine or the server itself goes part way
// through a job. The three real processes are killed in the engine's `remote-recovery.test.ts`.
import { WORKER_FILE_HEADERS, WORKER_PATHS, type JobId, type ServerToEngine, type WorkerCapabilities, type WorkerId } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { router } from '../http/router';
import { createWorkerFiles } from '../http/worker-files';
import { createJobRelay } from './jobs';
import { createWorkerLink } from './link';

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
