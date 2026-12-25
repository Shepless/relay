import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const INSTALL_SH = join(__dirname, '..', '..', '..', '..', 'install.sh');

/** Runs install.sh against a fake curl: the redirect lookup answers `effectiveUrl`, the API answers v9.9.9, any download fails (ending the run). */
function resolveVersion(effectiveUrl: string) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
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
  const run = spawnSync('sh', [INSTALL_SH], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_REPO: 'o/r', RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '' } });
  return { out: run.stdout, calls: readFileSync(log, 'utf8') };
}

test('install.sh resolves the latest tag from the github.com redirect without calling the rate-limited API', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases/tag/v3.33.0');
  expect(out).toContain('Downloading Relay v3.33.0...');
  expect(calls).not.toContain('api.github.com');
});

test('install.sh falls back to the API when the redirect names no release tag', () => {
  const { out, calls } = resolveVersion('https://github.com/o/r/releases');
  expect(calls).toContain('api.github.com');
  expect(out).toContain('Downloading Relay v9.9.9...');
});

/** A `node` that runs the real one but reports `version`, so install.sh's own `node -e` floor check is what decides. */
function fakeNode(dir: string, version: string): void {
  const preload = join(dir, 'as-version.cjs');
  writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '${version}' });\n`);
  writeFileSync(join(dir, 'node'), `#!/bin/sh\nif [ "$1" = "-v" ]; then echo v${version}; exit 0; fi\nexec "${process.execPath}" --require "${preload}" "$@"\n`);
  chmodSync(join(dir, 'node'), 0o755);
}

/** Runs install.sh end to end against a local release (fake curl copies it) whose `relay` logs the arguments it is run with. */
function install(nodeVersion: string, args: readonly string[], dir = mkdtempSync(join(tmpdir(), 'relay-install-')), serviceExit = 0, omit = '') {
  fakeNode(dir, nodeVersion);
  const release = join(dir, 'release');
  const relayLog = join(dir, 'relay.log');
  rmSync(relayLog, { force: true });
  rmSync(join(release, 'pkg'), { recursive: true, force: true });
  mkdirSync(join(release, 'pkg', 'dist', 'web'), { recursive: true });
  writeFileSync(join(release, 'pkg', 'dist', 'relay-cli.mjs'), `#!/bin/sh\necho "$*" >> "${relayLog}"\nexit ${serviceExit}\n`);
  for (const file of ['relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'web/index.html']) writeFileSync(join(release, 'pkg', 'dist', file), '');
  if (omit) rmSync(join(release, 'pkg', 'dist', omit));
  spawnSync('tar', ['-czf', join(release, 'relay-v1.2.3.tar.gz'), '-C', join(release, 'pkg'), 'dist']);
  const sum = createHash('sha256').update(readFileSync(join(release, 'relay-v1.2.3.tar.gz'))).digest('hex');
  writeFileSync(join(release, 'SHA256SUMS.txt'), `${sum}  relay-v1.2.3.tar.gz\n`);
  writeFileSync(join(dir, 'curl'), `#!/bin/sh\nwhile [ "$#" -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done\ncp "${release}/$(basename "$1")" "$out"\n`);
  chmodSync(join(dir, 'curl'), 0o755);
  const run = spawnSync('sh', [INSTALL_SH, ...args], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '1.2.3' } });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, relayCalls: existsSync(relayLog) ? readFileSync(relayLog, 'utf8') : '' };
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
});

test('install.sh keeps the active version directory in place when re-run for that version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
  install('22.20.0', [], dir);
  const marker = join(dir, 'home', 'versions', '1.2.3', 'in-use');
  writeFileSync(marker, '');
  const again = install('22.20.0', [], dir);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain('already the active version');
  expect(existsSync(marker)).toBe(true);
  expect(again.relayCalls).toBe('service install\n');
});

test('install.sh refuses a release missing a runtime file, and replaces an active version that is missing one', () => {
  for (const file of ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'web/index.html']) {
    const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
    const refused = install('22.20.0', [], dir, 0, file);
    expect(refused.stderr).toContain('the release is missing its dist files');
    expect(existsSync(join(dir, 'home', 'versions', '1.2.3'))).toBe(false);
    install('22.20.0', [], dir);
    const installed = join(dir, 'home', 'versions', '1.2.3', 'dist', file);
    rmSync(installed);
    expect(install('22.20.0', [], dir).status).toBe(0);
    expect(existsSync(installed)).toBe(true);
  }
});

test('install.sh takes the self-updater\'s update.lock: a live holder blocks it, a dead one does not, and it is released', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
  const lock = join(dir, 'home', 'update.lock');
  mkdirSync(join(dir, 'home'));
  writeFileSync(lock, String(process.pid));
  const blocked = install('22.20.0', [], dir);
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain(`already running (pid ${process.pid})`);
  expect(existsSync(join(dir, 'home', 'versions', '1.2.3'))).toBe(false);
  expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  writeFileSync(lock, String(spawnSync('true').pid));
  expect(install('22.20.0', [], dir).status).toBe(0);
  expect(existsSync(lock)).toBe(false);
  // a run that fails while holding the lock releases it too
  writeFileSync(join(dir, 'curl'), '#!/bin/sh\nexit 22\n');
  const failed = spawnSync('sh', [INSTALL_SH], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RELAY_INSTALL_DIR: join(dir, 'home'), RELAY_VERSION: '2.0.0' } });
  expect(failed.stderr).toContain('download of relay-v2.0.0.tar.gz failed');
  expect(existsSync(lock)).toBe(false);
});

/** Runs install.sh over an empty update.lock, with a `sleep` that returns at once after running `during`. */
function installOverEmptyLock(during: string) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-install-'));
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
