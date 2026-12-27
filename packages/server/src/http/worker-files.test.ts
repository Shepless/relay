import { WORKER_FILE_HEADERS, type JobId, type WorkerId } from '@relay-v3/contract';
import { openGlobalStore } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { guardedHandler } from '../index';
import { scratch } from './fixture';
import { router } from './router';
import { createWorkerFiles, WORKER_FILE_PATH } from './worker-files';

const worker = '11111111-1111-4111-8111-111111111111' as WorkerId;
const other = '22222222-2222-4222-8222-222222222222' as WorkerId;
const job = '33333333-3333-4333-8333-333333333333' as JobId;
const sha = (body: string): string => createHash('sha256').update(body).digest('hex');

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** The routes behind the real front door, with a user sign-in that lets nobody in. */
async function host() {
  const { conn, store } = openGlobalStore(':memory:');
  for (const id of [worker, other]) store.workers.create({ id, name: id, credential: `secret-${id}` });
  const files = createWorkerFiles({ workers: store.workers, limits: { file: 16, job: 24 } });
  conn.onChange(({ table, entityId }) => table === 'workers' && files.recheck(String(entityId)));
  const routes = router(files.routes, (_req, res) => void res.writeHead(404).end());
  const handle = guardedHandler({
    db: conn.db,
    auth: { authenticate: async () => null },
    version: '3.0.0',
    serve: routes,
    publicAssets: { serve: routes, isPreviewHost: () => false },
  });
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => conn.db.close(), () => void server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = join(scratch(), 'job');
  files.open({ jobId: job, workerId: worker, dir });

  const headers = (as: WorkerId = worker) => ({ authorization: `Bearer secret-${as}`, [WORKER_FILE_HEADERS.worker]: as });
  const url = (name: string) => `${origin}/api/worker/jobs/${job}/files/${name}`;
  const put = async (name: string, body: string, hash = sha(body)) =>
    (await fetch(url(name), { method: 'PUT', headers: { ...headers(), [WORKER_FILE_HEADERS.sha256]: hash }, body })).status;
  const get = (name: string, as?: WorkerId) => fetch(url(name), { headers: headers(as) });
  return { files, store, dir, url, headers, put, get };
}
type Host = Awaited<ReturnType<typeof host>>;

test('a job’s worker streams files in and out, within the size limits and only when they match their hash', async () => {
  const { dir, put, get } = await host();
  expect(await put('out.bundle', 'bundle bytes')).toBe(204);
  const got = await get('out.bundle');
  expect([got.status, got.headers.get(WORKER_FILE_HEADERS.sha256), await got.text()]).toEqual([200, sha('bundle bytes'), 'bundle bytes']);

  expect(await put('bad', 'bytes', sha('others'))).toBe(422);
  expect(await put('big', 'x'.repeat(17))).toBe(413);
  expect(await put('second', 'x'.repeat(13))).toBe(413); // 12 of the job's 24 are taken
  expect(await put('out.bundle', 'bundle bytes')).toBe(204); // sent again, it takes its room once
  expect(await put('second', 'x'.repeat(12))).toBe(204);
  expect(readdirSync(dir).sort()).toEqual(['out.bundle', 'second']);
});

test('only the job’s worker gets in, and nothing reaches outside the job’s folder', async () => {
  const { store, dir, url, headers, get } = await host();
  writeFileSync(join(dir, 'a'), 'a');
  writeFileSync(join(dir, '..', 'secret'), 'secret');
  symlinkSync(join(dir, '..', 'secret'), join(dir, 'link'));

  expect((await fetch(url('a'))).status).toBe(401);
  expect((await get('a', other)).status).toBe(404);
  expect((await get('link')).status).toBe(404);
  // names outside the exact shape never skip user sign-in, however a URL parser would rewrite them
  for (const name of ['..%2Fsecret', '%2e%2e/%2e%2e/a', '.hidden', 'sub/a']) expect((await get(name)).status, name).toBe(401);
  expect(WORKER_FILE_PATH.test(`/api/worker/jobs/${job}/files/../../../uploads`)).toBe(false);
  const proxied = await fetch(url('a'), { headers: { ...headers(), 'x-forwarded-proto': 'http' } });
  expect(proxied.status).toBe(403);
  store.workers.revoke(worker);
  expect((await get('a')).status).toBe(401);
});

test.each([
  ['ending a job', 404, ({ files }: Host) => files.end(job)],
  ['revoking its worker', 401, ({ store }: Host) => void store.workers.revoke(worker)],
])('%s cuts an upload under way, keeps nothing of it and refuses every later request', async (_name, refusal, stop) => {
  const opened = await host();
  const { dir, url, headers, get } = opened;
  writeFileSync(join(dir, 'a'), 'a');
  const upload = request(url('late'), { method: 'PUT', headers: { ...headers(), [WORKER_FILE_HEADERS.sha256]: sha('12345678'), 'content-length': 8 } });
  const cut = new Promise<number | undefined>((resolve) => {
    upload.on('response', (res) => resolve(res.statusCode));
    upload.on('error', () => resolve(undefined));
  });
  upload.write('1234');
  await vi.waitFor(() => expect(readdirSync(dir)).toHaveLength(2));
  stop(opened);
  expect([undefined, 410]).toContain(await cut);
  await vi.waitFor(() => expect(readdirSync(dir)).toEqual(['a']));
  expect(existsSync(join(dir, 'late'))).toBe(false);
  expect((await get('a')).status).toBe(refusal);
});
