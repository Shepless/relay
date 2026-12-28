import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, onTestFinished, test } from 'vitest';

const INSTALL_SH = join(__dirname, '..', '..', '..', '..', 'install.sh');
/** A hang fails its test: `spawnSync` blocks the event loop, so Vitest's own timeout cannot end one. */
const CHILD = { encoding: 'utf8', timeout: 20_000, killSignal: 'SIGKILL' } as const;
/** Every curl call bounds both its connection and its whole transfer. */
const BOUNDED = /--connect-timeout \d+ --max-time \d+/;
const linesOf = (text: string) => text.trim().split('\n');

function installDir() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-install-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs install.sh against a fake curl: the redirect lookup answers `effectiveUrl`, the API answers v9.9.9, any download fails (ending the run). */
function resolveVersion(effectiveUrl: string) {
  const dir = installDir();
  const log = join(dir, 'curl.log');
  const curl = join(dir, 'curl');
  writeFileSync(curl, `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  *-w*github.com/o/r/releases/latest*) printf '%s' '${effectiveUrl}' ;;
  *api.github.com*) printf '{"tag_name": "v9.9.9"}' ;;
  *) exit 22 ;;
esac
`);
  chmodSync(curl, 0o755);
  const run = spawnSync('sh', [INSTALL_SH], { ...CHILD, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_REPO: 'o/r', RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '' } });
  return { out: run.stdout, calls: readFileSync(log, 'utf8') };
}

test('install.sh resolves the latest tag from the github.com redirect without calling the rate-limited API', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases/tag/v3.33.0');
  expect(out).toContain('Downloading Relay v3.33.0...');
  expect(calls).not.toContain('api.github.com');
  for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
});

test('install.sh falls back to the API when the redirect names no release tag', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases');
  expect(calls).toContain('api.github.com');
  for (const call of linesOf(calls)) expect(call).toMatch(BOUNDED);
  expect(out).toContain('Downloading Relay v9.9.9...');
});

/** A `node` that runs the real one but reports `version`, so install.sh's own `node -e` floor check is what decides. */
function fakeNode(dir: string, version: string): void {
  const preload = join(dir, 'as-version.cjs');
  writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '${version}' });\n`);
  writeFileSync(join(dir, 'node'), `#!/bin/sh\nif [ "$1" = "-v" ]; then echo v${version}; exit 0; fi\nexec "${process.execPath}" --require "${preload}" "$@"\n`);
  chmodSync(join(dir, 'node'), 0o755);
}

const RUNTIME_FILES = ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'web/index.html'];
const releases = realpathSync(mkdtempSync(join(tmpdir(), 'relay-releases-')));
const packed = new Map<string, string>();
afterAll(() => rmSync(releases, { recursive: true, force: true }));

/** The folder holding release `version` without the file `omit`: packed once, then only read. Its worker ships from 3.92.0. */
function releaseOf(version: string, omit: string): string {
  const key = `${version} ${omit}`;
  const known = packed.get(key);
  if (known) return known;
  const release = mkdtempSync(join(releases, 'release-'));
  const dist = join(release, 'pkg', 'dist');
  mkdirSync(join(dist, 'web'), { recursive: true });
  const files = version === '1.2.3' ? RUNTIME_FILES : [...RUNTIME_FILES, 'relay-worker.mjs'];
  for (const file of files) if (file !== omit) writeFileSync(join(dist, file), file === 'relay-cli.mjs' ? '#!/bin/sh\necho "$*" >> "$RELAY_TEST_LOG"\nexit "$RELAY_TEST_EXIT"\n' : '');
  const tarball = `relay-v${version}.tar.gz`;
  spawnSync('tar', ['-czf', join(release, tarball), '-C', join(release, 'pkg'), 'dist'], CHILD);
  writeFileSync(join(release, 'SHA256SUMS.txt'), `${createHash('sha256').update(readFileSync(join(release, tarball))).digest('hex')}  ${tarball}\n`);
  packed.set(key, release);
  return release;
}

/** Runs install.sh end to end against a local release (fake curl copies it) whose `relay` logs the arguments it is run with. */
function install(nodeVersion: string, args: readonly string[], dir = installDir(), serviceExit = 0, omit = '', version = '1.2.3') {
  fakeNode(dir, nodeVersion);
  const release = releaseOf(version, omit);
  const relayLog = join(dir, 'relay.log');
  const curlLog = join(dir, 'curl.log');
  rmSync(relayLog, { force: true });
  writeFileSync(join(dir, 'curl'), `#!/bin/sh\necho "$*" >> "${curlLog}"\nwhile [ "$#" -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\ncp "${release}/$(basename "$1")" "$out"\n`);
  chmodSync(join(dir, 'curl'), 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: version, RELAY_TEST_LOG: relayLog, RELAY_TEST_EXIT: String(serviceExit) };
  const run = spawnSync('sh', [INSTALL_SH, ...args], { ...CHILD, env });
  const read = (log: string) => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, relayCalls: read(relayLog), curlCalls: read(curlLog) };
}

test('install.sh refuses Node 22.19 with its own version check', () => {
  const run = install('22.19.0', []);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('Node.js >= 22.20 is required (found v22.19.0).');
  expect(run.relayCalls).toBe('');
});

test('install.sh accepts Node 22.20 and forwards --no-open to `relay service install`', () => {
  expect(install('22.20.0', []).relayCalls).toBe('service install\n');
  const quiet = install('22.20.0', ['--no-open']);
  expect(quiet.status).toBe(0);
  expect(quiet.relayCalls).toBe('service install --no-open\n');
  expect(linesOf(quiet.curlCalls)).toHaveLength(2);
  for (const call of linesOf(quiet.curlCalls)) expect(call).toMatch(BOUNDED);
});

test('install.sh keeps the active version directory in place when re-run for that version', () => {
  const dir = installDir();
  install('22.20.0', [], dir);
  const marker = join(dir, 'home', 'versions', '1.2.3', 'in-use');
  writeFileSync(marker, '');
  const again = install('22.20.0', [], dir);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain('already the active version');
  expect(existsSync(marker)).toBe(true);
  expect(again.relayCalls).toBe('service install\n');
});

// one test per file: each is three installs, which together would outlast the default timeout on a loaded machine
test.each([...RUNTIME_FILES, 'relay-worker.mjs'])('install.sh refuses a release missing %s, and replaces an active version that is missing it', (file) => {
  const dir = installDir();
  const run = (omit = '') => install('22.20.0', [], dir, 0, omit, '3.92.0');
  expect(run(file).stderr).toContain('the release is missing its dist files');
  expect(existsSync(join(dir, 'home', 'versions', '3.92.0'))).toBe(false);
  run();
  const installed = join(dir, 'home', 'versions', '3.92.0', 'dist', file);
  rmSync(installed);
  expect(run().status).toBe(0);
  expect(existsSync(installed)).toBe(true);
});

test('install.sh takes the self-updater\'s update.lock: a live holder blocks it, a dead one does not, and it is released', () => {
  const dir = installDir();
  const lock = join(dir, 'home', 'update.lock');
  mkdirSync(join(dir, 'home'));
  writeFileSync(lock, String(process.pid));
  const blocked = install('22.20.0', [], dir);
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain(`already running (pid ${process.pid})`);
  expect(existsSync(join(dir, 'home', 'versions', '1.2.3'))).toBe(false);
  expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  writeFileSync(lock, String(spawnSync('true', CHILD).pid));
  expect(install('22.20.0', [], dir).status).toBe(0);
  expect(existsSync(lock)).toBe(false);
  // a run that fails while holding the lock releases it too
  writeFileSync(join(dir, 'curl'), '#!/bin/sh\nexit 22\n');
  const failed = spawnSync('sh', [INSTALL_SH], { ...CHILD, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '2.0.0' } });
  expect(failed.stderr).toContain('download of relay-v2.0.0.tar.gz failed');
  expect(existsSync(lock)).toBe(false);
});

/** Runs install.sh over an empty update.lock, with a `sleep` that returns at once after running `during`. */
function installOverEmptyLock(during: string) {
  const dir = installDir();
  const lock = join(dir, 'home', 'update.lock');
  mkdirSync(join(dir, 'home'));
  writeFileSync(lock, '');
  writeFileSync(join(dir, 'sleep'), `#!/bin/sh\necho "$1" >> "${join(dir, 'sleep.log')}"\n${during.replace('$LOCK', lock)}\n`);
  chmodSync(join(dir, 'sleep'), 0o755);
  return { ...install('22.20.0', [], dir), lock, slept: readFileSync(join(dir, 'sleep.log'), 'utf8') };
}

test('install.sh takes over an empty update.lock only once the grace period has passed', () => {
  const run = installOverEmptyLock('');
  expect(run.status).toBe(0);
  expect(run.slept).toBe('1\n1\n');
});

test('install.sh leaves an empty update.lock to a creator that writes its pid within the grace period', () => {
  const run = installOverEmptyLock(`printf '%s' ${process.pid} > "$LOCK"`);
  expect(run.stderr).toContain(`already running (pid ${process.pid})`);
  expect(readFileSync(run.lock, 'utf8')).toBe(String(process.pid));
});

test('install.sh exits non-zero when the service install fails', () => {
  const run = install('22.20.0', [], undefined, 3);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('service install failed');
});
