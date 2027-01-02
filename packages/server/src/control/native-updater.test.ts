import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { layoutOf } from '../cli/runtime';
import { relayHome, scratch } from '../updater/fixture';
import { NativeSelfUpdater, type NativeSelfUpdaterDeps } from './native-updater';
import { updateStatusWatch } from './update-status-watch';

let dir = '';
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const release = (tag: string) => ({ tag_name: tag, assets: [{ name: `relay-${tag}.tar.gz`, browser_download_url: 'https://x/t' }, { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/s' }] });

function updater(overrides: Partial<NativeSelfUpdaterDeps> = {}, tag = 'v3.40.0') {
  dir = mkdtempSync(join(tmpdir(), 'native-updater-'));
  const fetchFn = vi.fn(async () => Response.json(release(tag))) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
  let now = 0;
  const deps: NativeSelfUpdaterDeps = {
    layout: layoutOf({ RELAY_INSTALL_DIR: join(dir, 'install'), RELAY_GLOBAL_DB: join(dir, 'global.db') }, dir),
    mode: 'native-direct', version: '3.32.0', cliPath: '/cli.mjs', nodePath: '/node', port: () => 4170,
    fetchFn, exec: async () => ({ code: 0, stdout: '' }), now: () => now, ...overrides,
  };
  return { native: new NativeSelfUpdater(deps), fetchFn, tick: (ms: number) => (now += ms) };
}

test('status reads the newest release once per five minutes, unless asked fresh, and never caches a failure', async () => {
  // no token keeps the public flow: the mock's redirect lookup names no tag, so each read lands on api.github.com
  vi.stubEnv('RELAY_GITHUB_TOKEN', '');
  vi.stubEnv('GITHUB_TOKEN', '');
  const { native, fetchFn, tick } = updater();
  const apiReads = () => fetchFn.mock.calls.filter(([url]) => String(url).startsWith('https://api.github.com/')).length;
  const expected = { image: '', latestDigest: 'v3.40.0', latestVersion: '3.40.0', updateAvailable: true, busy: false };
  expect(await native.status()).toEqual(expected);
  await native.status();
  expect(apiReads()).toBe(1);
  await native.status(undefined, { fresh: true });
  tick(300_000);
  await native.status();
  expect(apiReads()).toBe(3);
  native.invalidateStatusCache();
  // offline fails both the redirect lookup and its API fallback
  fetchFn.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
  expect(await native.status()).toBeNull();
  expect((await native.status())?.latestVersion).toBe('3.40.0');
});

test('a release older than the running one is no update', async () => {
  expect((await updater({}, 'v3.1.0').native.status())?.updateAvailable).toBe(false);
});

test('Homebrew and Docker installs are not updated in place, and a missing install is said so', async () => {
  await expect(updater({ mode: 'homebrew' }).native.apply()).rejects.toMatchObject({ code: 'conflict' });
  expect(await updater({ mode: 'docker' }).native.status()).toBeNull();
  await expect(updater().native.apply()).rejects.toThrow('not installed');
});

test('a second apply while one is staging is refused, and a failed one frees the next', async () => {
  const { native, fetchFn } = updater();
  mkdirSync(join(dir, 'install', 'current'), { recursive: true });
  // the tarball download fails, so staging throws after the first apply has claimed the update
  fetchFn.mockResolvedValueOnce(Response.json(release('v3.40.0'))).mockResolvedValue(new Response('gone', { status: 404 }));
  const first = native.apply();
  await expect(native.apply()).rejects.toThrow('An update is already in progress.');
  await expect(first).rejects.toBeDefined();
  await expect(native.apply()).rejects.not.toThrow('already in progress');
});

test('busy comes from update.lock: a live holder blocks an update, a dead one never deadlocks it', async () => {
  const alive = new Set([4242]);
  const { native } = updater({ pidAlive: (pid) => alive.has(pid) });
  mkdirSync(join(dir, 'install', 'current'), { recursive: true });
  writeFileSync(join(dir, 'install', 'update.lock'), '4242');
  expect((await native.status())?.busy).toBe(true);
  await expect(native.apply()).rejects.toThrow('An update is already in progress.');
  alive.clear(); // the detached apply exited early, leaving its lock behind
  expect((await native.status())?.busy).toBe(false);
  await expect(native.apply()).rejects.not.toThrow('already in progress');
});

test('the version already running is refused cleanly and frees the next attempt', async () => {
  const { native } = updater({}, 'v3.32.0');
  mkdirSync(join(dir, 'install', 'current'), { recursive: true });
  await expect(native.apply()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('already running') });
  await expect(native.apply()).rejects.toThrow('already running');
});

test('a latest release that went backwards after the check is never applied', async () => {
  const exec = vi.fn(async () => ({ code: 0, stdout: '' }));
  const { native, fetchFn } = updater({ exec });
  mkdirSync(join(dir, 'install', 'current'), { recursive: true });
  expect((await native.status())?.updateAvailable).toBe(true);
  fetchFn.mockImplementation(async () => Response.json(release('v3.1.0')));
  await expect(native.apply()).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('not newer') });
  expect(exec).not.toHaveBeenCalled();
});

test('overlapping backups run one after another, so neither clears the other\'s working folder, and a failed one frees the next', async () => {
  const home = relayHome();
  const backupsDir = scratch();
  const layout = { ...layoutOf({}, home), dataHome: home, backupsDir };
  const { native } = updater({ layout });
  mkdirSync(join(backupsDir, '.partial-abandoned'));

  await Promise.all([native.backup(), native.backup()]);
  expect(readdirSync(backupsDir).filter((name) => name.startsWith('.partial-'))).toEqual([]);
  expect(readdirSync(backupsDir)).toHaveLength(2);

  const garbled = join(home, 'projects', 'p-b', 'project.db');
  writeFileSync(garbled, 'not a database');
  const failed = native.backup();
  const next = failed.catch(() => rmSync(garbled)).then(() => native.backup());
  await expect(failed).rejects.toThrow('file is not a database');
  await next;
  expect(readdirSync(backupsDir)).toHaveLength(3);
});

test('dockerPrune says plainly when Docker is not usable', async () => {
  const docker = vi.fn(async () => ({ code: 1, output: 'Cannot connect' }));
  await expect(updater({ docker }).native.dockerPrune()).rejects.toThrow('Docker is not installed or running');
  const ok = vi.fn(async () => ({ code: 0, output: '' }));
  await updater({ docker: ok }).native.dockerPrune();
  expect(ok.mock.calls[0]?.slice(0, 2)).toEqual(['docker', ['system', 'prune', '-f']]);
});

describe('update-status-watch', () => {
  test('only the update connection choice, or the connection it names, drops the cached update status', () => {
    let chosen: string | null = 'c1';
    const refresh = vi.fn();
    const watch = updateStatusWatch(() => chosen, refresh);

    // an unrelated setting (a theme) and an unrelated connection leave the cache alone
    watch({ table: 'settings', entityId: 1 });
    watch({ table: 'integration_connections', entityId: 'c2' });
    watch({ table: 'workflows', entityId: 'c1' });
    expect(refresh).not.toHaveBeenCalled();

    watch({ table: 'integration_connections', entityId: 'c1' });
    expect(refresh).toHaveBeenCalledTimes(1);

    chosen = 'c2';
    watch({ table: 'settings', entityId: 1 });
    expect(refresh).toHaveBeenCalledTimes(2);
    // the new choice is now the one that matters, the old one no longer does
    watch({ table: 'integration_connections', entityId: 'c1' });
    watch({ table: 'integration_connections', entityId: 'c2' });
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
