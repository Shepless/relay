import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, onTestFinished, test, describe } from 'vitest';
import { Updater } from '../../src/updater/apply';
import { fakeClock, relayHome, scriptedDocker, scriptedSpawn, testConfig, TOKEN } from '../updater/fixture';
import { listenApi } from '../../src/updater/http';
import { Previews } from '../../src/updater/previews';
import { ReleaseJobs } from '../../src/updater/release-jobs';
import { backupRelay, drillBackup } from '../../src/updater/backup';
import { MediaToolProbe, ProjectBackups, UpdaterClient } from '../../src/control/server-ops';
import { tmpdir } from 'node:os';
import { backupHostRules } from '../../src/control/standards-backup';

let server: Server | undefined;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

/**
 * The real sidecar API on a free port over a scripted Docker, counting how often it asks the registry. Each
 * `compose stop` waits for `stopping`, so a job can be held running.
 */
async function sidecar(stopping: Promise<void> = Promise.resolve()) {
  const docker = scriptedDocker((args) => (args[0] === 'inspect' ? 'sha256:old' : ''));
  const registry = { asked: 0, from: [] as string[] };
  const updater = new Updater({
    config: testConfig(relayHome()),
    run: async (cmd, args, ms) => {
      if (args.includes('stop')) await stopping;
      return docker.run(cmd, args, ms);
    },
    clock: fakeClock(),
    healthy: async () => true,
    latestDigest: async (from) => (registry.asked++, registry.from.push(from), 'sha256:new'),
    latestVersion: async () => '3.13.0',
  });
  const previews = new Previews({ run: docker.run, projectPath: () => '/work/p-a', worktreesRoot: () => '/relay/worktrees', host: '127.0.0.1' });
  server = await listenApi({ token: TOKEN, updater, previews, run: docker.run, projectPath: () => '/work/p-a', releases: new ReleaseJobs({ run: docker.run, spawn: scriptedSpawn().spawn, projectPath: () => '/work/p-a', worktreesRoot: () => '/work/worktrees' }) }, '127.0.0.1', 0);
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, docker, registry, updater };
}

test('the updater status is read once per 10 s however many ask, and is null whenever the sidecar cannot answer', async () => {
  const { baseUrl, registry } = await sidecar();
  const clock = { now: 0 };
  const client = new UpdaterClient({ baseUrl, token: TOKEN, now: () => clock.now });

  const [first, second] = await Promise.all([client.status(), client.status()]);
  expect(first).toEqual({ image: expect.any(String), latestDigest: 'sha256:new', latestVersion: '3.13.0', updateAvailable: true, busy: false });
  expect(second).toBe(first);
  clock.now = 9_999;
  await client.status();
  expect(registry.asked).toBe(1);
  clock.now = 10_000;
  await client.status();
  expect(registry.asked).toBe(2);

  const closed = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  for (const token of ['', TOKEN]) expect(await new UpdaterClient({ baseUrl: closed, token, now: () => 0 }).status()).toBeNull();
  await expect(new UpdaterClient({ baseUrl: closed, token: TOKEN, now: () => 0 }).backup()).rejects.toThrow(/Docker helper is not responding/);
});

test('a busy status is reused for only 2 s, and apply, backup and docker prune drop the cache', async () => {
  let busy = true;
  let reads = 0;
  const stub = createServer((req, res) => {
    if (req.url === '/status') reads++;
    const status = { image: 'reg/app:latest', latestDigest: 'sha256:a', latestVersion: '1.0.0', updateAvailable: false, busy };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(status));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const clock = { now: 0 };
  const client = new UpdaterClient({ baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, token: TOKEN, now: () => clock.now, statusTtlMs: 300_000 });

  await client.status();
  busy = false;
  clock.now = 1_999;
  expect(await client.status()).toMatchObject({ busy: true });
  clock.now = 2_000;
  expect(await client.status()).toMatchObject({ busy: false });
  clock.now = 301_999;
  await client.status();
  expect(reads).toBe(2);

  for (const act of [() => client.apply(), () => client.backup(), () => client.dockerPrune()]) {
    const before = reads;
    await act();
    await client.status();
    expect(reads).toBe(before + 1);
  }
});

test('status from an update source is read over POST and cached apart per registry and credential, and invalidateStatusCache drops all and any read in flight', async () => {
  const seen: { method: string; url: string; body: unknown }[] = [];
  let version = '1.0.0';
  // while `held` is set, a request is answered only once it resolves, after `received` fires
  let held: { received: () => void; release: Promise<void> } | null = null;
  const stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body: raw === '' ? null : JSON.parse(raw) });
      const status = { image: 'reg/app:latest', latestDigest: 'sha256:a', latestVersion: version, updateAvailable: true, busy: false };
      const answer = () => res.writeHead(req.url === '/apply' ? 202 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(status));
      if (!held) return answer();
      held.received();
      void held.release.then(answer);
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const clock = { now: 0 };
  const client = new UpdaterClient({ baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, token: TOKEN, now: () => clock.now });
  const auth = { registry: 'docker.io', auth: { username: 'robot', password: 'pw' } };
  const asked = () => seen.map(({ method, url }) => `${method} ${url}`);

  const [first, second] = await Promise.all([client.status(auth), client.status(auth)]);
  expect(second).toBe(first);
  expect(seen).toEqual([{ method: 'POST', url: '/status', body: auth }]);
  clock.now = 9_999;
  await client.status(auth);
  await client.status({ ...auth });
  await client.status();
  expect(asked()).toEqual(['POST /status', 'GET /status']);
  await client.status({ ...auth, auth: { username: 'robot', password: 'other' } });
  await client.status({ ...auth, registry: 'ghcr.io' });
  expect(asked()).toEqual(['POST /status', 'GET /status', 'POST /status', 'POST /status']);

  // a read begun before invalidation answers its caller but is not kept
  let release = () => {};
  const received = new Promise<void>((resolve) => (held = { received: resolve, release: new Promise((done) => (release = done)) }));
  const late = { registry: 'docker.io', auth: { username: 'late', password: 'pw' } };
  const stale = client.status(late);
  await received;
  held = null;
  client.invalidateStatusCache();
  version = '2.0.0';
  release();
  expect(await stale).toMatchObject({ latestVersion: '1.0.0' });
  expect(await client.status(late)).toMatchObject({ latestVersion: '2.0.0' });
  expect(await client.status(auth)).toMatchObject({ latestVersion: '2.0.0' });
  expect(await client.status()).toMatchObject({ latestVersion: '2.0.0' });
  expect(seen).toHaveLength(8);
  seen.length = 0;

  await client.apply();
  await client.apply(auth);
  expect(seen.map(({ url, body }) => ({ url, body }))).toEqual([{ url: '/apply', body: null }, { url: '/apply', body: auth }]);
});

test('a failed status read is never cached, a fresh read skips the cache, and a source\'s scheme reaches /status and /apply', async () => {
  const seen: { url: string; body: unknown }[] = [];
  let failing = false;
  let version = '1.0.0';
  const stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', body: raw === '' ? null : JSON.parse(raw) });
      if (failing) return res.writeHead(503, { 'content-type': 'application/json' }).end('{"message":"registry timed out"}');
      const status = { image: 'reg/app:latest', latestDigest: 'sha256:a', latestVersion: version, updateAvailable: true, busy: false };
      res.writeHead(req.url === '/apply' ? 202 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(status));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const client = new UpdaterClient({ baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, token: TOKEN, now: () => 0, statusTtlMs: 300_000 });
  const source = { registry: '10.0.0.5:5000', scheme: 'http' as const, auth: { username: 'me', password: 'pw' } };

  failing = true;
  expect(await client.status(source)).toBeNull();
  failing = false;
  // the next ask, well inside the TTL, retries rather than answering the cached failure
  expect(await client.status(source)).toMatchObject({ latestVersion: '1.0.0' });
  version = '2.0.0';
  expect(await client.status(source)).toMatchObject({ latestVersion: '1.0.0' });
  expect(await client.status(source, { fresh: true })).toMatchObject({ latestVersion: '2.0.0' });
  // the fresh answer is kept for later askers, and a failed fresh read leaves it in place
  failing = true;
  expect(await client.status(source, { fresh: true })).toBeNull();
  expect(await client.status(source)).toMatchObject({ latestVersion: '2.0.0' });
  failing = false;
  // the scheme is part of the cache key: the same registry and credential over another scheme is read apart
  await client.status({ ...source, scheme: 'https' });
  await client.apply(source);
  expect(seen).toHaveLength(6);
  expect(seen.slice(-2)).toEqual([{ url: '/status', body: { ...source, scheme: 'https' } }, { url: '/apply', body: source }]);
  expect(seen.slice(0, 4).every(({ body }) => JSON.stringify(body) === JSON.stringify(source))).toBe(true);
});

test('the sidecar reads and pulls from the registry a source names, and refuses a malformed one', async () => {
  const { baseUrl, docker, registry, updater } = await sidecar();
  const client = new UpdaterClient({ baseUrl, token: TOKEN, now: () => 0 });
  const source = { registry: 'docker.io', auth: { username: 'me', password: 'pw' } };

  expect(await client.status(source)).toMatchObject({ image: 'docker.io/shepless/relay:latest' });
  expect(registry.from).toEqual(['docker.io']);
  await client.apply(source);
  expect(await updater.settled()).toMatchObject({ ok: true });
  expect(docker.calls).toContain('docker pull docker.io/shepless/relay:latest');
  await expect(client.apply({ ...source, registry: 'not a host' })).rejects.toMatchObject({ code: 'invalid' });
});

test('backup, docker prune, update and restart reach the sidecar, and a job already running is refused as a conflict', async () => {
  let release = () => {};
  const { baseUrl, docker, updater } = await sidecar(new Promise((resolve) => (release = resolve)));
  const client = new UpdaterClient({ baseUrl, token: TOKEN, now: () => 0 });
  await expect(new UpdaterClient({ baseUrl, token: 'wrong', now: () => 0 }).dockerPrune()).rejects.toThrow(/Docker helper is not set up/);

  await client.backup();
  await client.dockerPrune();
  expect(docker.calls).toContain('docker system prune -f');

  await client.restart();
  await expect(client.apply()).rejects.toMatchObject({ code: 'conflict' });
  release();
  expect(await updater.settled()).toMatchObject({ ok: true });
  await client.apply();
  expect(await updater.settled()).toMatchObject({ ok: true });
});

function backups() {
  const home = relayHome();
  const clock = { now: Date.UTC(2026, 11, 7, 9, 30, 0, 0) };
  const live = join(home, 'projects', 'p-a', 'project.db');
  const parents = () => {
    const db = new DatabaseSync(live, { readOnly: true });
    const ids = db.prepare('SELECT id FROM parent ORDER BY id').all().map((row) => row['id']);
    db.close();
    return ids;
  };
  return { home, clock, live, parents, store: new ProjectBackups({ home, now: () => clock.now }) };
}

test('a restore puts the snapshot back inside the swap barrier, after a safety snapshot of the database as it was', async () => {
  const { clock, live, parents, store } = backups();
  expect(await store.list('p-a')).toEqual([]);
  const [taken] = await store.create('p-a');
  expect(taken).toMatchObject({ id: '20261207-093000-000', at: clock.now });
  expect(taken!.bytes).toBeGreaterThan(0);

  const db = new DatabaseSync(live);
  db.exec('PRAGMA journal_mode = WAL; INSERT INTO parent (id) VALUES (2);');
  clock.now += 1_000;
  const swapped: string[] = [];
  const after = await store.restore('p-a', taken!.id, async (install) => {
    db.exec('INSERT INTO parent (id) VALUES (3)'); // a write the engine makes on its way down
    db.close(); // the engine stops inside the barrier
    swapped.push('stopped');
    await install();
    swapped.push('installed');
  });

  expect(swapped).toEqual(['stopped', 'installed']);
  expect(parents()).toEqual([1]);
  expect(existsSync(`${live}-wal`)).toBe(false);
  expect(after.map((backup) => backup.id)).toEqual(['20261207-093001-000', taken!.id]);
  // the safety snapshot holds the rows the restore replaced, up to the engine's last write
  await store.restore('p-a', '20261207-093001-000', (install) => install());
  expect(parents()).toEqual([1, 2, 3]);
});

test('only the newest 20 snapshots are kept', async () => {
  const { home, store } = backups();
  const [one] = await store.create('p-a');
  const dir = join(home, 'project-backups', 'p-a');
  for (let n = 0; n < 20; n++) copyFileSync(join(dir, `${one!.id}.sqlite`), join(dir, `20250101-000000-${String(n).padStart(3, '0')}.sqlite`));

  const kept = await store.create('p-a');
  expect(kept).toHaveLength(20);
  expect(kept[0]!.id).toBe('20261207-093000-001');
  expect(kept.at(-1)!.id).toBe('20250101-000000-002');
});

test('a damaged backup or a path outside the backups is refused before the engine is touched', async () => {
  const { home, parents, store } = backups();
  const dir = join(home, 'project-backups', 'p-a');
  await store.create('p-a');
  writeFileSync(join(dir, '20250101-000000-000.sqlite'), 'not a database');
  // sound as a file, but a child row points at a parent that is not there
  const orphaned = new DatabaseSync(join(dir, '20250202-000000-000.sqlite'));
  orphaned.exec('PRAGMA foreign_keys = OFF; CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT; CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id)) STRICT; INSERT INTO child VALUES (1, 99);');
  orphaned.close();
  let swaps = 0;
  const swap = async () => void swaps++;

  await expect(store.restore('p-a', '20250101-000000-000', swap)).rejects.toMatchObject({ code: 'invalid', message: /damaged/ });
  await expect(store.restore('p-a', '20250202-000000-000', swap)).rejects.toMatchObject({ code: 'invalid', message: /foreign_key_check/ });
  await expect(store.restore('p-a', '../../projects/p-b/project', swap)).rejects.toMatchObject({ code: 'invalid' });
  await expect(store.restore('p-a', '20240101-000000-000', swap)).rejects.toMatchObject({ code: 'notFound' });
  await expect(store.list('../projects')).rejects.toMatchObject({ code: 'invalid' });
  await expect(store.create('p-missing')).rejects.toMatchObject({ code: 'notFound' });
  expect(swaps).toBe(0);
  expect(parents()).toEqual([1]);
});

test('project and whole-host backups agree on a healthy and a corrupt database, in the same words', async () => {
  const { home, live, store } = backups();
  const [taken] = await store.create('p-a');
  const host = await backupRelay(home, join(home, 'host-backups'), 1);
  expect((await drillBackup(host.path)).faults).toEqual([]);

  const garbled = 'not a database';
  writeFileSync(join(home, 'project-backups', 'p-a', `${taken!.id}.sqlite`), garbled);
  writeFileSync(join(host.path, 'projects', 'p-a', 'project.db'), garbled);
  expect((await drillBackup(host.path)).faults).toEqual([{ db: join('projects', 'p-a', 'project.db'), problem: 'file is not a database' }]);
  await expect(store.restore('p-a', taken!.id, (install) => install())).rejects.toThrow('is damaged (file is not a database); nothing was restored.');

  writeFileSync(live, garbled);
  await expect(store.create('p-a')).rejects.toMatchObject({ code: 'failed', message: 'The backup could not be taken: file is not a database' });
  await expect(backupRelay(home, join(home, 'host-backups'), 1)).rejects.toThrow('file is not a database');
});

test('media tool probe detects present and missing binaries on PATH, prefers whisper over whisper-cli, caches within TTL, and never throws', async () => {
  const binDir = join(relayHome(), 'bin');
  mkdirSync(binDir, { recursive: true });
  const makeExe = (name: string) => {
    const file = join(binDir, name);
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, 0o755);
  };
  makeExe('ffmpeg');
  makeExe('whisper-cli');
  // A non-executable file named ffprobe must not count as installed.
  writeFileSync(join(binDir, 'ffprobe'), 'not executable');
  chmodSync(join(binDir, 'ffprobe'), 0o644);

  const fromPath = new MediaToolProbe({ pathEnv: binDir });
  expect(await fromPath.status()).toEqual({ ffmpeg: true, ffprobe: false, transcriber: 'whisper-cli' });

  // Adding whisper and ffprobe in a fresh probe prefers whisper over whisper-cli.
  makeExe('ffprobe');
  makeExe('whisper');
  expect(await new MediaToolProbe({ pathEnv: binDir }).status()).toEqual({ ffmpeg: true, ffprobe: true, transcriber: 'whisper' });

  // Missing binaries and throwing checks resolve cleanly to false/null.
  const empty = new MediaToolProbe({ pathEnv: join(binDir, 'does-not-exist') });
  expect(await empty.status()).toEqual({ ffmpeg: false, ffprobe: false, transcriber: null });
  const throwing = new MediaToolProbe({ check: async () => { throw new Error('boom'); } });
  expect(await throwing.status()).toEqual({ ffmpeg: false, ffprobe: false, transcriber: null });

  // Concurrent callers coalesce and cached results hold until TTL expires.
  let checks = 0;
  const clock = { now: 1_000 };
  const cached = new MediaToolProbe({
    check: async (cmd) => (checks++, cmd === 'ffmpeg'),
    now: () => clock.now,
    ttlMs: 10_000,
  });
  const [first, second] = await Promise.all([cached.status(), cached.status()]);
  expect(first).toEqual({ ffmpeg: true, ffprobe: false, transcriber: null });
  expect(second).toBe(first);
  const callsAfterFirst = checks;
  clock.now = 10_999;
  expect(await cached.status()).toBe(first);
  expect(checks).toBe(callsAfterFirst);
  clock.now = 11_000;
  await cached.status();
  expect(checks).toBe(callsAfterFirst * 2);
});

test('release jobs are started, polled and cancelled on the sidecar under the pinned project, with the token, and read back as the IPC contract shapes them', async () => {
  const seen: { method: string; url: string; token: string | undefined; body: unknown }[] = [];
  const view = { id: 'j1', projectId: 'p/a', phase: 'push', state: 'running', image: 'reg:5000/app:1.2.0', version: '1.2.0', commitId: 'abc', idempotencyKey: 'k', skipped: false, digest: null, message: null, output: 'pushing', startedAt: 1_000, finishedAt: null };
  const stub = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', token: req.headers['x-docker-token'] as string | undefined, body: raw === '' ? null : JSON.parse(raw) });
      const [status, body] = req.url?.endsWith('/cancel')
        ? [200, { ok: true, job: { ...view, state: 'cancelled', message: 'Cancelled', finishedAt: 1_250 } }]
        : req.url?.includes('/jobs/gone') ? [404, { ok: false, message: 'No release job gone' }]
        : req.url?.includes('/jobs/foreign') ? [403, { ok: false, message: '/tmp/x is not a worktree of this project' }]
        : req.method === 'GET' ? [200, { ok: true, job: { ...view, state: 'succeeded', digest: 'reg:5000/app@sha256:feed', finishedAt: 1_400 } }]
        : [202, { ok: true, job: view }];
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => stub.close(() => resolve())));
  const client = new UpdaterClient({ baseUrl: `http://127.0.0.1:${(stub.address() as AddressInfo).port}/`, token: TOKEN, now: () => 0 });

  const request = { idempotencyKey: 'k', phase: 'push', registry: 'reg:5000', image: 'app', version: '1.2.0', commitId: 'abc' } as const;
  expect(await client.startReleaseJob('p/a', request)).toEqual({
    jobId: 'j1', phase: 'push', status: 'running', image: 'reg:5000/app:1.2.0', digest: null, outputTail: 'pushing', error: null, durationMs: null,
  });
  expect(await client.pollReleaseJob('p/a', 'j1')).toMatchObject({ status: 'succeeded', digest: 'reg:5000/app@sha256:feed', durationMs: 400, error: null });
  expect(await client.cancelReleaseJob('p/a', 'j1')).toMatchObject({ status: 'cancelled', error: 'Cancelled', durationMs: 250 });
  await expect(client.pollReleaseJob('p/a', 'gone')).rejects.toMatchObject({ code: 'notFound', message: 'No release job gone' });
  await expect(client.pollReleaseJob('p/a', 'foreign')).rejects.toMatchObject({ code: 'invalid', message: '/tmp/x is not a worktree of this project' });
  await expect(client.pollReleaseJob('p/a', '..')).rejects.toMatchObject({ code: 'invalid' });
  await expect(client.startReleaseJob('..', request)).rejects.toMatchObject({ code: 'invalid' });

  // the project and job are path segments, escaped so neither can reach another route
  expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
    'POST /releases/p%2Fa/jobs', 'GET /releases/p%2Fa/jobs/j1', 'POST /releases/p%2Fa/jobs/j1/cancel', 'GET /releases/p%2Fa/jobs/gone',
    'GET /releases/p%2Fa/jobs/foreign',
  ]);
  expect(seen.every(({ token }) => token === TOKEN)).toBe(true);
  expect(seen[0]!.body).toEqual(request);

  const auth = { username: 'robot', password: 'pw' };
  await client.startReleaseJob('p/a', { ...request, auth });
  expect(seen.at(-1)!.body).toEqual({ ...request, auth });
  seen.pop();

  await expect(new UpdaterClient({ baseUrl: 'http://127.0.0.1:1', token: '', now: () => 0 }).startReleaseJob('p-a', request)).rejects.toThrow(/Docker helper is not set up/);
  expect(seen).toHaveLength(5);
});

describe('standards-backup', () => {
  function fixture() {
    const home = mkdtempSync(join(tmpdir(), 'standards-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    return { home, source: join(home, 'rules.md'), backup: join(home, 'rules.md.bak') };
  }

  test('host rules retire once to a private byte copy and resume after a complete copy', async () => {
    const { home, source, backup } = fixture();
    const bytes = Buffer.concat([Buffer.alloc(65536, 0xff), Buffer.from('last line\r\n')]);
    writeFileSync(source, bytes);
    await backupHostRules(home);
    expect(existsSync(source)).toBe(false);
    const saved = lstatSync(backup);
    expect(saved.mode & 0o777).toBe(0o600);
    expect(readFileSync(backup).equals(bytes)).toBe(true);

    writeFileSync(source, bytes);
    await backupHostRules(home);
    expect(existsSync(source)).toBe(false);
    await backupHostRules(home);
    expect(lstatSync(backup)).toMatchObject({ ino: saved.ino, ctimeMs: saved.ctimeMs });
  });

  test.each(['secret-X', 'private-B'])('a collision with %s keeps both files and reports only recovery paths', async (previous) => {
    const { home, source, backup } = fixture();
    writeFileSync(source, 'private-A');
    writeFileSync(backup, previous, { mode: 0o600 });
    const result = expect(backupHostRules(home)).rejects;
    await result.toThrow(backup);
    await result.toThrow(source);
    await result.not.toThrow(/private-A|private-B|secret-X/);
    expect(readFileSync(source, 'utf8')).toBe('private-A');
    expect(readFileSync(backup, 'utf8')).toBe(previous);
  });

  test.each(['source', 'backup'] as const)('refuses a symbolic link at the %s even with identical bytes', async (side) => {
    const paths = fixture();
    const target = join(paths.home, 'other');
    writeFileSync(target, 'same', { mode: 0o600 });
    if (side === 'backup') writeFileSync(paths.source, 'same');
    symlinkSync(target, paths[side]);
    await expect(backupHostRules(paths.home)).rejects.toThrow(paths.backup);
    expect(lstatSync(paths[side]).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('same');
    if (side === 'source') expect(existsSync(paths.backup)).toBe(false);
    else expect(readFileSync(paths.source, 'utf8')).toBe('same');
  });
});
