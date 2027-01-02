import { expect, test, afterEach, describe } from 'vitest';
import { detectInstallMode, fetchHealth, layoutOf, nodeVersionOk, openBrowser, plistPath, portOf, prependToolsPath, unitPath, type Probe } from './runtime';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releasePidFile } from './pid-file';

const probe = (over: Partial<Probe> & { files?: readonly string[]; real?: string } = {}): Probe => ({
  env: {},
  platform: 'linux',
  home: '/home/me',
  scriptPath: '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
  exists: (path) => over.files?.includes(path) ?? false,
  realpath: () => over.real ?? '/home/me/.relay/versions/3.33.0/dist/relay-cli.mjs',
  ...over,
});

test('Node 22.20 is the floor', () => {
  expect(['22.20.0', '22.21.1', '23.0.0', '24.1.0'].map(nodeVersionOk)).toEqual([true, true, true, true]);
  expect(['22.19.0', '22.13.0', '20.18.0'].map(nodeVersionOk)).toEqual([false, false, false]);
});

test('each of the five install modes is detected, in precedence order', () => {
  const home = '/home/me';
  const sidecar = { RELAY_UPDATER_URL: 'http://x', RELAY_DOCKER_TOKEN: 't' };
  expect(detectInstallMode(probe({ files: ['/.dockerenv'] }))).toBe('docker');
  expect(detectInstallMode(probe({ env: sidecar }))).toBe('docker');
  expect(detectInstallMode(probe({ env: { RELAY_DOCKER_URL: 'http://x' } }))).toBe('native-direct'); // a URL without its token is not a sidecar
  expect(detectInstallMode(probe({ files: ['/x/relay'], scriptPath: '/x/relay', real: '/opt/homebrew/Cellar/relay/3/dist/relay-cli.mjs' }))).toBe('homebrew');
  expect(detectInstallMode(probe({ env: { INVOCATION_ID: 'abc' } }))).toBe('native-systemd');
  expect(detectInstallMode(probe({ files: [unitPath(home)] }))).toBe('native-systemd');
  expect(detectInstallMode(probe({ platform: 'darwin', env: { XPC_SERVICE_NAME: 'dev.relay.server' } }))).toBe('native-launchd');
  expect(detectInstallMode(probe({ platform: 'darwin', files: [plistPath(home)] }))).toBe('native-launchd');
  expect(detectInstallMode(probe({ platform: 'darwin', env: { INVOCATION_ID: 'abc' } }))).toBe('native-direct');
  expect(detectInstallMode(probe())).toBe('native-direct');
  expect(detectInstallMode(probe({ files: ['/.dockerenv'], env: { RELAY_INSTALL_MODE: 'homebrew' } }))).toBe('homebrew'); // the override wins
  expect(detectInstallMode(probe({ env: { RELAY_INSTALL_MODE: 'nonsense' } }))).toBe('native-direct');
});

test('managed tools lead PATH once, preserving inherited order before fallbacks', () => {
  const path = prependToolsPath('/tools', '/usr/bin;;/tools/cargo/bin;/opt/bin;/tools/bin;/usr/bin', ['/opt/bin', '/bin'], ';');
  expect(path).toBe('/tools/bin;/tools/cargo/bin;/usr/bin;/opt/bin;/bin');
});

test('layout and port follow the server\'s own variables', () => {
  expect(layoutOf({}, '/h')).toMatchObject({ installDir: '/h/.relay', currentLink: '/h/.relay/current', toolsDir: '/h/.relay/tools', toolsBinDir: '/h/.relay/tools/bin', lockFile: '/h/.relay/update.lock', dataHome: '/h/.relay-v3' });
  expect(layoutOf({ RELAY_INSTALL_DIR: '/opt/r', RELAY_GLOBAL_DB: '/data/custom.db' }, '/h')).toMatchObject({ installDir: '/opt/r', dataHome: '/data', globalDbName: 'custom.db' });
  const none = () => null;
  expect([portOf({}, none), portOf({ PORT: '8080' }, none), portOf({ RELAY_SERVER_PORT: '9000' }, none), portOf({ PORT: 'abc' }, none), portOf({ PORT: '70000' }, none)]).toEqual([4170, 8080, 9000, 4170, 4170]);
  expect(portOf({ RELAY_PORT: '5000', PORT: '8080', RELAY_SERVER_PORT: '9000' }, none)).toBe(5000); // RELAY_PORT > PORT > RELAY_SERVER_PORT
  expect(portOf({ PORT: '8080', RELAY_SERVER_PORT: '9000' }, none)).toBe(8080);
  let read = 0;
  expect(portOf({}, () => (read++, 4321))).toBe(4321); // the port the UI saved, when no variable manages it
  expect(portOf({ PORT: '8080' }, () => (read++, 4321))).toBe(8080);
  expect(read).toBe(1);
});

test('health is read from the loopback answer, and nothing answering is null', async () => {
  const answer = (status: number, body: unknown) => (async (url: string | URL | Request) => {
    expect(String(url)).toBe('http://127.0.0.1:4170/api/health');
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  expect(await fetchHealth(4170, answer(200, { ok: true, version: '3.33.0', bootId: 'b1' }))).toEqual({ ok: true, version: '3.33.0', bootId: 'b1' });
  expect(await fetchHealth(4170, answer(503, { ok: false }))).toEqual({ ok: false, version: null, bootId: null });
  expect(await fetchHealth(4170, (async () => Promise.reject(new Error('refused'))) as typeof fetch)).toBeNull();
});

test('the browser opener picks the platform command and never throws', () => {
  const calls: string[][] = [];
  const launch = ((cmd: string, args: string[]) => (calls.push([cmd, ...args]), { on: () => undefined, unref: () => undefined })) as never;
  const display = { DISPLAY: ':0' };
  expect(openBrowser('http://x', 'darwin', launch, {})).toBe(true);
  expect(openBrowser('http://x', 'linux', launch, display)).toBe(true);
  expect(openBrowser('http://x', 'linux', launch, { WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
  expect(openBrowser('http://x', 'win32', launch, display)).toBe(false);
  expect(calls).toEqual([['open', 'http://x'], ['xdg-open', 'http://x'], ['xdg-open', 'http://x']]);
  expect(openBrowser('http://x', 'linux', (() => { throw new Error('ENOENT'); }) as never, display)).toBe(false);
});

test('the browser opener stays closed on headless Linux, SSH sessions and CI', () => {
  const launch = (() => { throw new Error('must not spawn'); }) as never;
  expect(openBrowser('http://x', 'linux', launch, {})).toBe(false);
  expect(openBrowser('http://x', 'linux', launch, { DISPLAY: ':0', SSH_CONNECTION: '1 2 3 4' })).toBe(false);
  expect(openBrowser('http://x', 'darwin', launch, { SSH_TTY: '/dev/pts/0' })).toBe(false);
  expect(openBrowser('http://x', 'darwin', launch, { CI: 'true' })).toBe(false);
});

describe('pid-file', () => {
  let dir = '';
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test('a pid file is removed only by the pid it records, and a missing one is no error', async () => {
    dir = mkdtempSync(join(tmpdir(), 'relay-pid-'));
    const file = join(dir, 'relay.pid');
    await releasePidFile(file, 1);
    writeFileSync(file, '77');
    await releasePidFile(file, 88); // the update already recorded the server that replaces 88: it stays
    expect(readFileSync(file, 'utf8')).toBe('77');
    await releasePidFile(file, 77);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir)).toEqual([]); // no claim file is left behind
  });
});
