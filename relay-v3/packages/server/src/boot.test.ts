import { openGlobalStore } from '@relay-v3/storage';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { bootRecover, engineEnv, resolveServerEnv, updaterTokenOf } from './main';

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
  // the image stamps an empty RELAY_VERSION when built without one
  expect(resolveServerEnv({ RELAY_VERSION: '' }).version).toBe(resolveServerEnv({}).version);
  expect(resolveServerEnv({}).version).not.toBe('');
});

test('a forked engine never holds the updater token under either name, but keeps the non-secret registry settings', () => {
  const vars = {
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_TOKEN: 'secret-1', UPDATER_TOKEN: 'secret-2', RELAY_UPDATER_URL: 'http://127.0.0.1:4179',
    RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team', UNSET: undefined,
  };
  const env = engineEnv(vars);
  expect(env).toEqual({
    PATH: '/usr/bin', HOME: '/home/relay', RELAY_UPDATER_URL: 'http://127.0.0.1:4179', RELAY_REGISTRY: 'registry.local:5000', RELAY_REGISTRY_NAMESPACE: 'team',
    RELAY_LOCAL_AUTH: '1',
  });
  expect(Object.values(env)).not.toContain('secret-1');
  expect(Object.values(env)).not.toContain('secret-2');
  // the server's own environment is read, never changed
  expect(vars.RELAY_UPDATER_TOKEN).toBe('secret-1');
});

test('a forked engine is told whether local sign-in is on, by the server alone (never inherited)', () => {
  expect(engineEnv({}).RELAY_LOCAL_AUTH).toBe('1');
  expect(engineEnv({ RELAY_LOCAL_AUTH: '0' }).RELAY_LOCAL_AUTH).toBe('1');
  expect(engineEnv({ RELAY_CF_TEAM_DOMAIN: 'team', RELAY_CF_AUDIENCE: 'aud' }).RELAY_LOCAL_AUTH).toBe('0');
  expect(engineEnv({ RELAY_CF_TEAM_DOMAIN: 'team' }).RELAY_LOCAL_AUTH).toBe('1');
});

test('RELAY_UPDATER_TOKEN_FILE is consumed once and unlinked on startup; persistent, linked or system-path files are refused fail-closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-token-'));
  dirs.push(dir);
  const file = join(dir, 'updater-token');
  writeFileSync(file, 'from-file\n', { mode: 0o600 });
  expect(resolveServerEnv({ RELAY_UPDATER_TOKEN_FILE: file }).updaterToken).toBe('from-file');
  expect(existsSync(file)).toBe(false);

  // the file wins over the variable and is unlinked; the variable alone still works as before
  const second = join(dir, 'updater-token-2');
  writeFileSync(second, 'from-file-2\n', { mode: 0o600 });
  expect(updaterTokenOf({ RELAY_UPDATER_TOKEN_FILE: second, RELAY_UPDATER_TOKEN: 'from-env' })).toBe('from-file-2');
  expect(existsSync(second)).toBe(false);
  expect(updaterTokenOf({ RELAY_UPDATER_TOKEN: 'from-env' })).toBe('from-env');
  expect(updaterTokenOf({})).toBe('');

  // missing, symlinked, hard-linked (nlink > 1), un-unlinkable (persistent RO mount), or under /etc all fail closed ('')
  const target = join(dir, 'real-secret');
  writeFileSync(target, 'via-link\n', { mode: 0o600 });
  const sym = join(dir, 'sym-token');
  symlinkSync(target, sym);
  const hard = join(dir, 'hard-token');
  linkSync(target, hard);
  const roDir = join(dir, 'ro-mount');
  mkdirSync(roDir, { mode: 0o700 });
  const persistent = join(roDir, 'mounted-secret');
  writeFileSync(persistent, 'persistent-secret\n', { mode: 0o600 });
  chmodSync(roDir, 0o500);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    for (const bad of [join(dir, 'missing'), sym, hard, persistent, '/etc/hosts']) {
      expect(updaterTokenOf({ RELAY_UPDATER_TOKEN_FILE: bad, RELAY_UPDATER_TOKEN: 'from-env' }), bad).toBe('');
    }
    expect(existsSync(persistent)).toBe(true);
  } finally {
    chmodSync(roDir, 0o700);
    stderr.mockRestore();
  }
  // the file's path is withheld from engines too
  expect(engineEnv({ RELAY_UPDATER_TOKEN_FILE: file })).not.toHaveProperty('RELAY_UPDATER_TOKEN_FILE');
});
