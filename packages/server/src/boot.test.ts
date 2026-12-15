import { openGlobalStore } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { accessOverrides, bootRecover, createSweepRunner, engineEnv, parseCsv, resolveServerEnv, restartNative } from './main';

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
  const previewOf = (vars: Record<string, string>) => accessOverrides(vars).previewDomain;
  expect(previewOf({ RELAY_PREVIEW_HOST: 'v2.example' })).toEqual({ value: 'v2.example', name: 'RELAY_PREVIEW_HOST' });
  expect(previewOf({ RELAY_PREVIEW_DOMAIN: 'v3.example', RELAY_PREVIEW_HOST: 'v2.example' })).toEqual({ value: 'v3.example', name: 'RELAY_PREVIEW_DOMAIN' });
  expect(resolveServerEnv({ RELAY_VERSION: '3.1.4' }).version).toBe('3.1.4');
  // a legacy `preview.<domain>` host drops its `preview.` label; an explicit domain is kept as is, and a single label after it is not stripped
  expect(previewOf({ RELAY_PREVIEW_HOST: 'preview.example.test' })?.value).toBe('example.test');
  expect(previewOf({ RELAY_PREVIEW_DOMAIN: 'preview.example.test', RELAY_PREVIEW_HOST: 'preview.other.uk' })?.value).toBe('preview.example.test');
  expect(previewOf({ RELAY_PREVIEW_HOST: 'preview.localhost' })?.value).toBe('preview.localhost');
  // hostnames are validated lowercase, so a capitalized one from the environment is lowercased
  expect(previewOf({ RELAY_PREVIEW_DOMAIN: ' Relay.Example.com ' })?.value).toBe('relay.example.com');
  expect(previewOf({ RELAY_PREVIEW_HOST: 'Preview.Example.TEST' })?.value).toBe('example.test');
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

test('the environment fixes the port, host, preview domain and Cloudflare Access; an unset or invalid one leaves the stored choice', () => {
  expect(parseCsv(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
  expect(parseCsv(undefined)).toEqual([]);
  expect(accessOverrides({})).toEqual({ port: null, host: null, previewDomain: null, cloudflare: null });
  // RELAY_PORT > PORT > RELAY_SERVER_PORT, so a v2 compose file's port still applies
  expect(accessOverrides({ PORT: '7070', RELAY_SERVER_PORT: '9090' }).port).toEqual({ value: 7070, name: 'PORT' });
  expect(accessOverrides({ RELAY_PORT: '6060', PORT: '7070' }).port).toEqual({ value: 6060, name: 'RELAY_PORT' });
  expect(accessOverrides({ RELAY_SERVER_PORT: '9090' }).port?.value).toBe(9090);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(accessOverrides({ PORT: 'abc', RELAY_SERVER_PORT: '9090' }).port?.name).toBe('RELAY_SERVER_PORT');
  expect(accessOverrides({ RELAY_HOST: ' 0.0.0.0 ' }).host).toEqual({ value: '0.0.0.0', name: 'RELAY_HOST' });
  // Cloudflare Access needs a team domain and an audience; RELAY_CF_ALLOWED_EMAILS narrows it
  expect(accessOverrides({ RELAY_CF_TEAM_DOMAIN: 't.example', RELAY_CF_AUDIENCE: ' , ' }).cloudflare).toBeNull();
  expect(accessOverrides({ RELAY_CF_TEAM_DOMAIN: 'T.Example', RELAY_CF_AUDIENCE: 'a1,a2', RELAY_CF_ALLOWED_EMAILS: 'me@x.test' }).cloudflare?.value)
    .toEqual({ teamDomain: 't.example', audience: ['a1', 'a2'], allowedEmails: ['me@x.test'] });
});

test('a native service is restarted through its manager, falling back to a non-zero exit; a run no manager owns just stops', async () => {
  for (const mode of ['native-systemd', 'native-launchd'] as const) {
    const restart = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    await restartNative(mode, restart, stop);
    expect([restart.mock.calls.length, stop.mock.calls.length]).toEqual([1, 0]); // never a clean exit the manager would read as a stop

    const refused = vi.fn(async () => Promise.reject(new Error('systemctl failed')));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await restartNative(mode, refused, stop);
    expect(stop).toHaveBeenCalledWith(1);
    error.mockRestore();
  }
  const restart = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  await restartNative('native-direct', restart, stop);
  expect([restart.mock.calls.length, stop.mock.calls]).toEqual([0, [[0]]]);
});
