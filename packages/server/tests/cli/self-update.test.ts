import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fakeClock } from '../updater/fixture';
import { layoutOf, plistPath, type HealthSample, type Layout } from '../../src/cli/runtime';
import { applyArgs, applyUpdate, latestRelease, parseApplyArgs, serverControlFor, spawnApply, stageRelease, type ApplyDeps, type DirectOps, type ReleaseInfo } from '../../src/cli/self-update';
import { installService, serviceContextOf, workerService, type ServiceContext } from '../../src/cli/service';

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const run = async (cmd: string, args: readonly string[]) => {
  try {
    return { code: 0, stdout: execFileSync(cmd, [...args]).toString() };
  } catch {
    return { code: 1, stdout: '' };
  }
};

function installDir(versions: readonly string[], current: string): Layout {
  const layout = layoutOf({ RELAY_INSTALL_DIR: mkdtempSync(join(tmpdir(), 'relay-inst-')), RELAY_GLOBAL_DB: join(mkdtempSync(join(tmpdir(), 'relay-data-')), 'global.db') });
  mkdirSync(layout.versionsDir, { recursive: true });
  for (const version of versions) mkdirSync(join(layout.versionsDir, version));
  symlinkSync(join(layout.versionsDir, current), layout.currentLink);
  return layout;
}

test('the latest release is read from GitHub, compared by semver, and ignored without both assets', async () => {
  const assets = [
    { name: 'relay-v3.33.0.tar.gz', browser_download_url: 'https://dl/tar' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://dl/sums' },
  ];
  const seen: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => (seen.push(String(url)), json({ tag_name: 'v3.33.0', assets }))) as typeof fetch;
  expect(await latestRelease(fetchFn, '3.32.0')).toEqual({ release: { version: '3.33.0', tarballUrl: 'https://dl/tar', sumsUrl: 'https://dl/sums' }, newer: true });
  expect((await latestRelease(fetchFn, '3.33.0'))?.newer).toBe(false);
  await latestRelease(fetchFn, '3.32.0', 'v3.33.0');
  expect(seen).toEqual(expect.arrayContaining([expect.stringMatching(/releases\/latest$/), expect.stringMatching(/releases\/tags\/v3\.33\.0$/)]));
  expect(await latestRelease((async () => json({ tag_name: 'v3.33.0', assets: [] })) as typeof fetch, '3.32.0')).toBeNull();
  await expect(latestRelease((async () => json({}, 403)) as typeof fetch, '3.32.0')).rejects.toThrow(/403/);
});

test('an unauthenticated latest lookup follows the github.com redirect and never touches the rate-limited API', async () => {
  const seen: string[] = [];
  const answer = (missing: string | null) => (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(`${init?.method} ${String(url)}`);
    if (String(url).endsWith('/releases/latest')) return new Response(null, { status: 302, headers: { location: 'https://github.com/o/r/releases/tag/v3.33.0' } });
    return new Response(null, { status: String(url).endsWith(missing ?? '\0') ? 404 : 302 });
  }) as typeof fetch;
  const base = 'https://github.com/o/r/releases/download/v3.33.0';
  expect(await latestRelease(answer(null), '3.32.0', undefined, 'o/r', undefined)).toEqual({ release: { version: '3.33.0', tarballUrl: `${base}/relay-v3.33.0.tar.gz`, sumsUrl: `${base}/SHA256SUMS.txt` }, newer: true });
  expect(seen.every((line) => line.startsWith('HEAD https://github.com/'))).toBe(true);
  expect(await latestRelease(answer('SHA256SUMS.txt'), '3.32.0', undefined, 'o/r', undefined)).toBeNull();
});

test('a redirect that names no release, or fails, falls back to the API', async () => {
  const api = { tag_name: 'v3.33.0', assets: [{ name: 'relay-v3.33.0.tar.gz', browser_download_url: 'https://dl/tar' }, { name: 'SHA256SUMS.txt', browser_download_url: 'https://dl/sums' }] };
  const viaApi = (redirect: () => Response) => (async (url: string | URL | Request) => (String(url).startsWith('https://api.github.com/') ? json(api) : redirect())) as typeof fetch;
  const expected = { release: { version: '3.33.0', tarballUrl: 'https://dl/tar', sumsUrl: 'https://dl/sums' }, newer: true };
  expect(await latestRelease(viaApi(() => new Response(null, { status: 302, headers: { location: 'https://github.com/o/r/releases' } })), '3.32.0', undefined, 'o/r', undefined)).toEqual(expected);
  expect(await latestRelease(viaApi(() => { throw new TypeError('fetch failed'); }), '3.32.0', undefined, 'o/r', undefined)).toEqual(expected);
});

test('with a token, GitHub is asked with a bearer header and the asset API URLs are used; downloads send it with octet-stream', async () => {
  const assets = [
    { name: 'relay-v3.33.0.tar.gz', url: 'https://api/asset/1', browser_download_url: 'https://dl/tar' },
    { name: 'SHA256SUMS.txt', url: 'https://api/asset/2', browser_download_url: 'https://dl/sums' },
  ];
  const seen: Headers[] = [];
  const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => (seen.push(new Headers(init?.headers)), json({ tag_name: 'v3.33.0', assets }))) as typeof fetch;
  const found = await latestRelease(fetchFn, '3.32.0', undefined, 'o/r', 'tok');
  expect(found?.release).toEqual({ version: '3.33.0', tarballUrl: 'https://api/asset/1', sumsUrl: 'https://api/asset/2' });
  expect(seen[0]?.get('authorization')).toBe('Bearer tok');

  const layout = installDir(['3.32.0'], '3.32.0');
  const files = releaseFiles('3.33.0');
  const downloads: Headers[] = [];
  const spy = (async (url: string | URL | Request, init?: RequestInit) => (downloads.push(new Headers(init?.headers)), files.fetchFn(url, init))) as typeof fetch;
  await stageRelease({ fetchFn: spy, run, layout, token: 'tok' }, files.release);
  expect(downloads.map((h) => [h.get('authorization'), h.get('accept')])).toEqual([['Bearer tok', 'application/octet-stream'], ['Bearer tok', 'application/octet-stream']]);
});

/** A real release tarball and the checksum file that lists it. */
function releaseFiles(version: string, sumFor?: string, omit?: string) {
  const src = mkdtempSync(join(tmpdir(), 'relay-pack-'));
  mkdirSync(join(src, 'dist', 'web'), { recursive: true });
  const files = { 'relay-server.mjs': 'server', 'relay-cli.mjs': 'cli', 'relay-engine.mjs': 'engine', 'relay-mcp.mjs': 'mcp', 'relay-worker.mjs': 'worker', 'web/index.html': 'web' };
  for (const [name, body] of Object.entries(files)) if (name !== omit) writeFileSync(join(src, 'dist', name), body);
  const tarball = join(src, 'out.tar.gz');
  execFileSync('tar', ['-czf', tarball, '-C', src, 'dist']);
  const bytes = readFileSync(tarball);
  const digest = sumFor ?? createHash('sha256').update(bytes).digest('hex');
  const release: ReleaseInfo = { version, tarballUrl: 'https://dl/tar', sumsUrl: 'https://dl/sums' };
  const fetchFn = (async (url: string | URL | Request) => new Response(String(url).endsWith('tar') ? bytes : `${digest}  relay-v${version}.tar.gz\n`)) as typeof fetch;
  return { release, fetchFn };
}

test('a verified release is extracted into versions/<ver> and leaves no staging folder', async () => {
  const layout = installDir(['3.32.0'], '3.32.0');
  const { release, fetchFn } = releaseFiles('3.33.0');
  const dir = await stageRelease({ fetchFn, run, layout }, release);
  expect(readFileSync(join(dir, 'dist', 'relay-cli.mjs'), 'utf8')).toBe('cli');
  expect(readdirSync(layout.versionsDir).sort()).toEqual(['3.32.0', '3.33.0']);
});

test('a download that outgrows its byte cap is cut off, and the version being run is never staged over', async () => {
  const layout = installDir(['3.32.0'], '3.32.0');
  const { release, fetchFn } = releaseFiles('3.33.0');
  await expect(stageRelease({ fetchFn, run, layout, maxTarballBytes: 16 }, release)).rejects.toThrow(/exceeded the 16-byte limit/);
  // a lying or absent Content-Length cannot get past the cap either
  const chunked = (async () => new Response(new ReadableStream({ start: (c) => (c.enqueue(new Uint8Array(32)), c.close()) }))) as typeof fetch;
  await expect(stageRelease({ fetchFn: chunked, run, layout, maxTarballBytes: 16 }, release)).rejects.toThrow(/exceeded the 16-byte limit/);
  expect(readdirSync(layout.versionsDir)).toEqual(['3.32.0']);
  await expect(stageRelease({ fetchFn, run, layout }, { ...release, version: '3.32.0' })).rejects.toThrow(/running version/);
  expect(readdirSync(layout.versionsDir)).toEqual(['3.32.0']);
});

test('a release missing any runtime file is refused and leaves nothing behind', async () => {
  const layout = installDir(['3.32.0'], '3.32.0');
  for (const file of ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'web/index.html']) {
    const { release, fetchFn } = releaseFiles('3.33.0', undefined, file);
    await expect(stageRelease({ fetchFn, run, layout }, release)).rejects.toThrow(`The release is missing dist/${file}`);
  }
  const workerless = releaseFiles('3.92.0', undefined, 'relay-worker.mjs');
  await expect(stageRelease({ fetchFn: workerless.fetchFn, run, layout }, workerless.release)).rejects.toThrow('The release is missing dist/relay-worker.mjs');
  expect(readdirSync(layout.versionsDir)).toEqual(['3.32.0']);
  // a release from before the worker existed is complete without it
  const older = releaseFiles('3.91.2', undefined, 'relay-worker.mjs');
  await stageRelease({ fetchFn: older.fetchFn, run, layout }, older.release);
  expect(readdirSync(layout.versionsDir).sort()).toEqual(['3.32.0', '3.91.2']);
});

test('a SHA-256 mismatch aborts before anything is extracted', async () => {
  const layout = installDir(['3.32.0'], '3.32.0');
  const { release, fetchFn } = releaseFiles('3.33.0', 'a'.repeat(64));
  const extracted: string[] = [];
  await expect(stageRelease({ fetchFn, run: async (cmd) => (extracted.push(cmd), { code: 0, stdout: '' }), layout }, release)).rejects.toThrow(/SHA-256 mismatch/);
  expect(extracted).toEqual([]);
  expect(readdirSync(layout.versionsDir)).toEqual(['3.32.0']);
});

function applyHarness(layout: Layout, newVersion: string | null) {
  const calls: string[] = [];
  let running = '3.32.0';
  let boot = 0;
  const health = async (): Promise<HealthSample> => ({ ok: true, version: running, bootId: `boot-${boot}` });
  const deps: ApplyDeps = {
    layout,
    clock: fakeClock(),
    health,
    backup: async () => (calls.push('backup'), { path: '/backups/b1', projects: 0 }),
    restore: async (backup) => (calls.push(`restore ${backup}`), 1),
    server: {
      stop: async () => void calls.push('stop'),
      start: async () => {
        boot += 1;
        running = readlinkSync(layout.currentLink).split('/').pop() === '3.33.0' && newVersion ? newVersion : '3.32.0';
        calls.push(`start -> ${running}`);
      },
    },
    pidAlive: () => false,
  };
  return { deps, calls };
}

test('a healthy update swaps the symlink, records success, prunes to the newest three plus current and previous, and frees the lock', async () => {
  const layout = installDir(['3.28.0', '3.29.0', '3.30.0', '3.31.0', '3.32.0', '3.33.0'], '3.32.0');
  const { deps, calls } = applyHarness(layout, '3.33.0');
  expect(await applyUpdate(deps, { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' })).toBe('succeeded');
  expect(readlinkSync(layout.currentLink)).toBe(join(layout.versionsDir, '3.33.0'));
  expect(calls).toEqual(['stop', 'backup', 'start -> 3.33.0']);
  expect(readdirSync(layout.versionsDir).sort()).toEqual(['3.31.0', '3.32.0', '3.33.0']);
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8'))).toMatchObject({ status: 'succeeded', from: '3.32.0', to: '3.33.0' });
  expect(existsSync(layout.lockFile)).toBe(false);
});

test('a new version that never reports healthy is stopped before the databases are restored, then the old one is started', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps, calls } = applyHarness(layout, '3.32.0'); // the new release keeps answering as the old version: its soak fails
  expect(await applyUpdate(deps, { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' })).toBe('rolled_back');
  expect(readlinkSync(layout.currentLink)).toBe(join(layout.versionsDir, '3.32.0'));
  expect(calls).toEqual(['stop', 'backup', 'start -> 3.32.0', 'stop', 'restore /backups/b1', 'start -> 3.32.0']);
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8'))).toMatchObject({ status: 'rolled_back', error: expect.stringContaining('health soak') });
  expect(readdirSync(layout.versionsDir).sort()).toEqual(['3.32.0', '3.33.0']);
});

test('a rollback whose previous version never turns healthy is failed, not rolled back', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps } = applyHarness(layout, '3.32.0');
  let boots = 0;
  // the new release answers as the old version (soak fails), and after the rollback nothing answers at all
  const health = async (): Promise<HealthSample | null> => (boots < 2 ? { ok: true, version: '3.32.0', bootId: `boot-${boots}` } : null);
  const server = { ...deps.server, start: async () => void (boots += 1) };
  expect(await applyUpdate({ ...deps, health, server }, { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' })).toBe('failed');
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8'))).toMatchObject({ status: 'failed', error: expect.stringMatching(/health soak.*rollback failed:.*v3\.32\.0 did not pass the health soak after the rollback/) });
});

test('a rollback that itself fails is recorded as failed with both errors and frees the lock', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps } = applyHarness(layout, '3.32.0');
  const plan = { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' } as const;
  expect(await applyUpdate({ ...deps, restore: async () => Promise.reject(new Error('backup unreadable')) }, plan)).toBe('failed');
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8')).error).toMatch(/health soak.*rollback failed: backup unreadable/);
  expect(existsSync(layout.lockFile)).toBe(false);
});

test('a failed backup changes nothing and restarts Relay, and a live lock refuses a second update while a stale one is taken over', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps, calls } = applyHarness(layout, '3.33.0');
  const plan = { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' } as const;
  expect(await applyUpdate({ ...deps, backup: async () => Promise.reject(new Error('disk full')) }, plan)).toBe('failed');
  expect(readlinkSync(layout.currentLink)).toBe(join(layout.versionsDir, '3.32.0'));
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8')).error).toMatch(/disk full/);
  expect(calls).toEqual(['stop', 'start -> 3.32.0']);

  writeFileSync(layout.lockFile, '4242');
  await expect(applyUpdate({ ...deps, pidAlive: () => true }, plan)).rejects.toThrow(/already running/);
  expect(existsSync(layout.lockFile)).toBe(true); // the live holder's lock is left alone
  expect(await applyUpdate(deps, plan)).toBe('succeeded');
});

test('an empty lock is left to a creator that writes its pid within the grace period, and taken over once it stays empty', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps } = applyHarness(layout, '3.33.0');
  const plan = { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' } as const;
  writeFileSync(layout.lockFile, '');
  const writing = { ...deps.clock, sleep: async () => writeFileSync(layout.lockFile, '4242') };
  await expect(applyUpdate({ ...deps, clock: writing, pidAlive: () => true }, plan)).rejects.toThrow(/already running/);
  expect(readFileSync(layout.lockFile, 'utf8')).toBe('4242');

  writeFileSync(layout.lockFile, '');
  const clock = fakeClock();
  const from = clock.now();
  let waited = 0;
  const backup = async () => ((waited = clock.now() - from), deps.backup('', '', 0));
  expect(await applyUpdate({ ...deps, clock, backup }, plan)).toBe('succeeded');
  expect(waited).toBeGreaterThanOrEqual(2_000);
});

test('a stop that times out waits for the draining server once more and starts it again, but never beside one that is still running', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps, calls } = applyHarness(layout, '3.33.0');
  const plan = { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' } as const;
  const refusing = (times: number) => ({ ...deps.server, stop: async () => {
    calls.push('stop');
    if (times-- > 0) throw new Error('still draining');
  } });
  expect(await applyUpdate({ ...deps, server: refusing(1) }, plan)).toBe('failed');
  expect(calls).toEqual(['stop', 'stop', 'start -> 3.32.0']);
  expect(readlinkSync(layout.currentLink)).toBe(join(layout.versionsDir, '3.32.0'));
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8')).error).toMatch(/not applied: still draining$/);

  calls.length = 0;
  expect(await applyUpdate({ ...deps, server: refusing(2) }, plan)).toBe('failed');
  expect(calls).toEqual(['stop', 'stop']);
  expect(JSON.parse(readFileSync(layout.stateFile, 'utf8')).error).toMatch(/restarting Relay failed: still draining$/);
});

test('an unusable backup folder refuses the update without stopping Relay', async () => {
  const layout = installDir(['3.32.0', '3.33.0'], '3.32.0');
  const { deps, calls } = applyHarness(layout, '3.33.0');
  writeFileSync(layout.backupsDir, 'a file, not a folder');
  expect(await applyUpdate(deps, { from: '3.32.0', to: '3.33.0', port: 1, mode: 'native-direct' })).toBe('failed');
  expect(calls).toEqual([]);
});

test('the apply plan survives the command line and is spawned detached from the running CLI', async () => {
  const plan = { from: '3.32.0', to: '3.33.0', port: 4170, mode: 'native-systemd' } as const;
  expect(parseApplyArgs(applyArgs(plan).slice(1))).toEqual(plan);
  for (const bad of [['3.32.0'], ['3.32.0', '3.33.0', '', 'native-direct'], ['3.32.0', '3.33.0', '70000', 'native-direct'], ['3.32.0', '3.33.0', '4170', 'nonsense']]) {
    expect(() => parseApplyArgs(bad)).toThrow(/usage/);
  }
  const spawned: unknown[][] = [];
  const child = Object.assign(new EventEmitter(), { unref: () => undefined });
  const launch = ((...args: unknown[]) => (spawned.push(args), queueMicrotask(() => child.emit('spawn')), child)) as never;
  let exited = 0;
  await spawnApply('/node', '/old/dist/relay-cli.mjs', plan, () => void (exited += 1), launch);
  expect(spawned).toEqual([['/node', ['/old/dist/relay-cli.mjs', '_apply-update', '3.32.0', '3.33.0', '4170', 'native-systemd'], { detached: true, stdio: 'ignore' }]]);
  child.emit('exit', 1);
  expect(exited).toBe(1);
});

test('a helper that cannot start is reported to the caller instead of crashing the server', async () => {
  const plan = { from: '3.32.0', to: '3.33.0', port: 4170, mode: 'native-direct' } as const;
  const child = Object.assign(new EventEmitter(), { unref: () => undefined });
  const launch = (() => (queueMicrotask(() => child.emit('error', new Error('spawn /node ENOENT'))), child)) as never;
  await expect(spawnApply('/node', '/cli.mjs', plan, undefined, launch)).rejects.toThrow('ENOENT');
});

test('LaunchAgents keep a custom install root, and no other variable, across an update restart', async () => {
  const layout = installDir(['3.32.0'], '3.32.0');
  const home = mkdtempSync(join(tmpdir(), 'relay-home-'));
  const service: ServiceContext = { ...serviceContextOf(layout, '/x/relay-cli.mjs'), platform: 'darwin', home, run: async (_cmd, args) => ({ code: args[0] === 'print' ? 1 : 0, stdout: '' }) };
  process.env['RELAY_ACCESS_TOKEN'] = 'do-not-copy';
  try {
    await installService(service);
    await workerService(service).install();
  } finally {
    delete process.env['RELAY_ACCESS_TOKEN'];
  }
  const read = () => [plistPath(home), plistPath(home, 'dev.relay.worker')].map((file) => readFileSync(file, 'utf8'));
  const installed = read();
  for (const plist of installed) {
    expect(plist).toContain(`<key>RELAY_INSTALL_DIR</key>\n    <string>${layout.installDir}</string>`);
    expect(plist).not.toContain('do-not-copy');
  }
  const direct = { readPid: async () => null, releasePid: async () => undefined } as unknown as DirectOps;
  const control = serverControlFor('native-launchd', service, direct, fakeClock());
  await control.stop();
  await control.start();
  expect(read()).toEqual(installed);
  expect(serviceContextOf(layoutOf({}), '/x/relay-cli.mjs')).not.toHaveProperty('customInstallDir');
});

test('a service install stops and starts through the service manager; a direct one stops the old pid and starts the new server', async () => {
  const log: string[] = [];
  const service = { platform: 'linux', run: async (cmd: string, args: readonly string[]) => (log.push([cmd, ...args].join(' ')), { code: 0, stdout: '' }) } as unknown as ServiceContext;
  let up = true;
  const direct: DirectOps = {
    readPid: async () => 77,
    kill: (pid) => void log.push(`kill ${pid}`),
    alive: () => up,
    spawnServer: () => (log.push('spawn'), 88),
    writePid: async (pid) => void log.push(`pid ${pid}`),
    releasePid: async (pid) => void log.push(`release ${pid}`),
  };
  const clock = { now: fakeClock().now, sleep: async () => void (up = false) };
  up = false; // the service manager has stopped it by the time `systemctl stop` returns
  const systemd = serverControlFor('native-systemd', service, direct, fakeClock());
  await systemd.stop();
  await systemd.start();
  expect(log).toEqual(['systemctl --user stop relay.service', 'release 77', 'systemctl --user start relay.service']);
  up = true;
  await expect(systemd.stop()).rejects.toThrow(/did not stop/); // a manager that returns before the process is gone is not trusted
  log.length = 0;
  const plain = serverControlFor('native-direct', service, direct, clock);
  await plain.stop();
  await plain.stop(); // already stopped: nothing to kill, the stale pid file is cleared
  await plain.start();
  expect(log).toEqual(['kill 77', 'release 77', 'release 77', 'spawn', 'pid 88']);
  up = true;
  const slow = fakeClock();
  const from = slow.now();
  await expect(serverControlFor('native-direct', service, direct, slow).stop()).rejects.toThrow(/did not stop/);
  expect(slow.now() - from).toBeGreaterThan(30_000); // outlasts an engine's drain grace
});
