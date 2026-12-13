import { openGlobalStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { bootRecover, createSweepRunner, engineEnv, parseCsv, resolveAuthProvider, resolveServerEnv } from './main';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

test('bootRecover purges stale concurrency_leases and wakes only projects with active, queued, or release-ready work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-boot-'));
  dirs.push(dir);
  const { conn, store } = openGlobalStore(join(dir, 'global.db'), () => 1_000);
  try {
    store.projects.add({ id: 'p-active', name: 'Active', path: '/a', position: 1 });
    store.projects.add({ id: 'p-queued', name: 'Queued', path: '/q', position: 2 });
    store.projects.add({ id: 'p-release', name: 'Release', path: '/r', position: 3 });
    store.projects.add({ id: 'p-idle', name: 'Idle', path: '/i', position: 4 });
    store.projects.setSummary('p-active', { title: 'Active', active: 1, queued: 0, needs: 0, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-queued', { title: 'Queued', active: 0, queued: 2, needs: 0, releaseReady: 0, updatedAt: 1_000 });
    store.projects.setSummary('p-release', { title: 'Release', active: 0, queued: 0, needs: 0, releaseReady: 1, updatedAt: 1_000 });
    store.projects.setSummary('p-idle', { title: 'Idle', active: 0, queued: 0, needs: 1, releaseReady: 0, updatedAt: 1_000 });

    // Seed stale leases from a prior crashed server instance.
    store.leases.acquire({ scope: 'agent', holder: 'agent:stale', projectId: 'p-active', capacity: 4, ttlMs: 120_000 });
    store.leases.acquire({ scope: 'test', holder: 'test:stale', projectId: 'p-queued', capacity: 2, ttlMs: 120_000 });
    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 2 });

    const wake = vi.fn<(id: string) => Promise<void>>(() => Promise.resolve());
    const woken = bootRecover(conn, store, { wake });

    expect(conn.prepare('SELECT count(*) AS n FROM concurrency_leases').get()).toEqual({ n: 0 });
    expect(woken).toEqual(['p-active', 'p-queued', 'p-release']);
    expect(wake.mock.calls.map(([id]) => id)).toEqual(['p-active', 'p-queued', 'p-release']);
  } finally {
    conn.db.close();
  }
});

test('a v2 host\'s RELAY_SERVER_PORT and RELAY_PREVIEW_HOST are read when PORT and RELAY_PREVIEW_DOMAIN are unset, and RELAY_VERSION is served', () => {
  expect(resolveServerEnv({})).toMatchObject({ port: 8080, previewDomain: null });
  expect(resolveServerEnv({ RELAY_SERVER_PORT: '9090', RELAY_PREVIEW_HOST: 'v2.example', RELAY_VERSION: '3.1.4' }))
    .toMatchObject({ port: 9090, previewDomain: 'v2.example', version: '3.1.4' });
  expect(resolveServerEnv({ PORT: '7070', RELAY_SERVER_PORT: '9090', RELAY_PREVIEW_DOMAIN: 'v3.example', RELAY_PREVIEW_HOST: 'v2.example' }))
    .toMatchObject({ port: 7070, previewDomain: 'v3.example' });
  // a legacy `preview.<domain>` host drops its `preview.` label; an explicit domain is kept as is, and a single label after it is not stripped
  expect(resolveServerEnv({ RELAY_PREVIEW_HOST: 'preview.shepless.uk' }).previewDomain).toBe('shepless.uk');
  expect(resolveServerEnv({ RELAY_PREVIEW_DOMAIN: 'preview.shepless.uk', RELAY_PREVIEW_HOST: 'preview.other.uk' }).previewDomain).toBe('preview.shepless.uk');
  expect(resolveServerEnv({ RELAY_PREVIEW_HOST: 'preview.localhost' }).previewDomain).toBe('preview.localhost');
  // the image stamps an empty RELAY_VERSION when built without one
  expect(resolveServerEnv({ RELAY_VERSION: '' }).version).toBe(resolveServerEnv({}).version);
  expect(resolveServerEnv({}).version).not.toBe('');
  // RELAY_REGISTRY is served as the local registry, normalized to host[:port]; one that is no registry is left out
  expect(resolveServerEnv({ RELAY_REGISTRY: ' http://localhost:5000/ ' }).localRegistry).toBe('localhost:5000');
  // RELAY_DOCKER_* wins over the legacy RELAY_UPDATER_* names, which still work alone
  const both = resolveServerEnv({ RELAY_DOCKER_URL: 'http://docker:1', RELAY_DOCKER_TOKEN: 'new', RELAY_UPDATER_URL: 'http://old:2', RELAY_UPDATER_TOKEN: 'old' });
  expect([both.updaterUrl, both.updaterToken]).toEqual(['http://docker:1', 'new']);
  const legacy = resolveServerEnv({ RELAY_UPDATER_URL: 'http://old:2', RELAY_UPDATER_TOKEN: 'old' });
  expect([legacy.updaterUrl, legacy.updaterToken]).toEqual(['http://old:2', 'old']);
  expect(resolveServerEnv({ RELAY_REGISTRY: 'not a registry' }).localRegistry).toBeUndefined();
  // RELAY_VAPID_SUBJECT is kept only as an RFC 8292 subject; anything else falls back to the default contact
  const subjects = [' mailto:ops@relay.example ', 'https://relay.example', 'ops@relay.example', 'http://relay.example', ''];
  expect(subjects.map((subject) => resolveServerEnv({ RELAY_VAPID_SUBJECT: subject }).vapidSubject)).toEqual(['mailto:ops@relay.example', 'https://relay.example', undefined, undefined, undefined]);
});

test('a forked engine never holds the sidecar token under any of its four names, but keeps the non-secret registry settings', () => {
  const vars = {
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_TOKEN: 'secret-1', UPDATER_TOKEN: 'secret-2', relay_docker_token: 'secret-3', DOCKER_TOKEN: 'secret-4', RELAY_UPDATER_URL: 'http://127.0.0.1:4179',
    RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team', UNSET: undefined,
  };
  const env = engineEnv(vars);
  expect(env).toEqual({
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_URL: 'http://127.0.0.1:4179', RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team',
  });
  expect(Object.values(env)).not.toContain('secret-1');
  expect(Object.values(env)).not.toContain('secret-2');
  expect(Object.values(env)).not.toContain('secret-3');
  expect(Object.values(env)).not.toContain('secret-4');
  // the server's own environment is read, never changed
  expect(vars.RELAY_UPDATER_TOKEN).toBe('secret-1');
});

test('createSweepRunner skips overlapping ticks and always resets its in-flight guard on error', async () => {
  let releaseFirst!: () => void;
  const firstStep = vi.fn(() => new Promise<void>((resolve) => { releaseFirst = resolve; }));
  const secondStep = vi.fn(async () => {});
  const sweep = createSweepRunner([firstStep, secondStep]);

  const inFlight = sweep();
  // overlapping ticks while the first sweep is still running are skipped
  await expect(sweep()).resolves.toBe(false);
  expect(firstStep).toHaveBeenCalledTimes(1);
  expect(secondStep).not.toHaveBeenCalled();

  releaseFirst();
  await expect(inFlight).resolves.toBe(true);
  expect(secondStep).toHaveBeenCalledTimes(1);

  // once finished, a subsequent tick runs again
  const next = sweep();
  releaseFirst();
  await expect(next).resolves.toBe(true);
  expect(firstStep).toHaveBeenCalledTimes(2);

  // step errors are reported without skipping later steps, and even a throwing onError resets the guard
  const errors: unknown[] = [];
  const afterFail = vi.fn(async () => {});
  const failing = createSweepRunner(
    [async () => { throw new Error('boom'); }, afterFail],
    (err) => { errors.push(err); },
  );
  await expect(failing()).resolves.toBe(true);
  expect(errors).toHaveLength(1);
  expect(afterFail).toHaveBeenCalledTimes(1);

  const throwingHandler = createSweepRunner(
    [async () => { throw new Error('step-err'); }],
    () => { throw new Error('logger-err'); },
  );
  await expect(throwingHandler()).rejects.toThrow('logger-err');
  // guard was reset in finally, so the next tick still runs instead of returning false
  await expect(throwingHandler()).rejects.toThrow('logger-err');
});

test('RELAY_CF_* settings pick Cloudflare Access only with a team domain and an audience, and comma lists are trimmed', async () => {
  expect(parseCsv(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
  expect(parseCsv(undefined)).toEqual([]);
  const local = { headers: {}, remoteAddress: '127.0.0.1' };
  const remote = { headers: {}, remoteAddress: '203.0.113.9' };
  // local sign-in admits loopback only; Cloudflare Access admits nobody without a token
  expect(await resolveAuthProvider({}).authenticate(local)).not.toBeNull();
  expect(await resolveAuthProvider({ RELAY_CF_TEAM_DOMAIN: 't.example', RELAY_CF_AUDIENCE: ' , ' }).authenticate(local)).not.toBeNull();
  expect(await resolveAuthProvider({ RELAY_CF_TEAM_DOMAIN: 't.example', RELAY_CF_AUDIENCE: 'a1,a2', RELAY_CF_ALLOWED_EMAILS: 'me@x.test' }).authenticate(local)).toBeNull();
  expect(await resolveAuthProvider({}).authenticate(remote)).toBeNull();
});
