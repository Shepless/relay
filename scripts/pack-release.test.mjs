import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { once } from 'node:events';
import { packRelease, releaseVersion, REQUIRED_RELEASE_FILES } from './pack-release.mjs';

const work = mkdtempSync(join(tmpdir(), 'pack-release-test-'));
after(() => rmSync(work, { recursive: true, force: true }));

test('releaseVersion takes RELAY_VERSION, else the latest git tag, else the package.json version', () => {
  const root = mkdtempSync(join(work, 'version-'));
  writeFileSync(join(root, 'package.json'), '{"version":"0.0.1"}');
  assert.equal(releaseVersion({}, root), '0.0.1');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd: root });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('tag', 'v4.5.6');
  assert.equal(releaseVersion({}, root), '4.5.6');
  assert.equal(releaseVersion({ RELAY_VERSION: 'v1.2.3' }, root), '1.2.3');
});

test('install.sh and the self-updater require exactly the release files the packer does', () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const shell = /for f in (.+); do\n\s+\[ -f "\$1\/dist\/\$f" \]/.exec(read('install.sh'))?.[1];
  assert.deepEqual(shell?.split(' ').map((file) => `dist/${file}`), REQUIRED_RELEASE_FILES);
  const updater = /const RELEASE_FILES = \[(.+)\];/.exec(read('packages/server/src/cli/self-update.ts'))?.[1];
  assert.deepEqual(updater?.split(', ').map((file) => file.slice(1, -1)), REQUIRED_RELEASE_FILES);
});

test('the build takes its version from releaseVersion', () => {
  const build = readFileSync(new URL('./build.mjs', import.meta.url), 'utf8');
  assert.match(build, /import \{[^}]*\breleaseVersion\b[^}]*\} from '\.\/pack-release\.mjs'/);
  assert.match(build, /const version = releaseVersion\(\);/);
});

test('refuses to pack a dist missing a required release file', () => {
  const dist = mkdtempSync(join(work, 'partial-'));
  assert.throws(() => packRelease({ dist, out: join(work, 'refused'), version: '9.9.9' }), /missing dist\/relay-cli\.mjs/);
  assert.equal(existsSync(join(work, 'refused')), false);
});

test('packs a checksummed tarball that runs from a clean directory without node_modules', async () => {
  const dist = join(work, 'dist');
  mkdirSync(join(dist, 'web', 'icons'), { recursive: true });
  for (const file of REQUIRED_RELEASE_FILES) writeFileSync(join(work, file), '');
  writeFileSync(join(dist, 'relay-worker.mjs'), '');
  writeFileSync(join(dist, 'relay-cli.mjs'), "console.log('v9.9.9');\n");
  writeFileSync(join(dist, 'relay-server.mjs'), '');
  writeFileSync(join(dist, 'relay-server.mjs.map'), '{}');
  writeFileSync(join(dist, 'web', 'favicon.svg'), '<svg/>');
  writeFileSync(join(dist, 'web', 'icons', 'favicon-32.png'), 'png');
  for (const file of ['relay-cli.mjs', 'relay-server.mjs', 'web/favicon.svg', 'web/icons/favicon-32.png']) {
    chmodSync(join(dist, file), 0o600);
  }
  chmodSync(join(dist, 'web'), 0o700);
  chmodSync(join(dist, 'web', 'icons'), 0o700);
  const out = join(work, 'release');
  assert.throws(() => packRelease({ dist, out, version: '9.9.9' }), /missing dist\/relay-audit-scan.mjs/);
  execFileSync(process.execPath, ['scripts/build.mjs', '--scan-only', dist]);
  const { tarball, sha256 } = packRelease({ dist, out, version: '9.9.9' });

  const sums = readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(sums, `${createHash('sha256').update(readFileSync(tarball)).digest('hex')}  relay-v9.9.9.tar.gz\n`);
  assert.ok(sums.startsWith(sha256));

  const clean = join(work, 'extracted');
  mkdirSync(clean);
  // -p preserves tarball modes even when the host shell runs with umask 077.
  execFileSync('tar', ['-xpzf', tarball, '-C', clean]);
  assert.equal(existsSync(join(clean, 'node_modules')), false);
  assert.equal(existsSync(join(clean, 'dist', 'relay-server.mjs.map')), false);
  assert.equal(statSync(join(clean, 'dist')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'relay-cli.mjs')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'relay-server.mjs')).mode & 0o777, 0o644);
  assert.equal(statSync(join(clean, 'dist', 'web')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'web', 'favicon.svg')).mode & 0o777, 0o644);
  assert.equal(statSync(join(clean, 'dist', 'web', 'icons')).mode & 0o777, 0o755);
  assert.equal(statSync(join(clean, 'dist', 'web', 'icons', 'favicon-32.png')).mode & 0o777, 0o644);
  const manifest = JSON.parse(readFileSync(join(clean, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bin, { relay: './dist/relay-cli.mjs' });
  assert.equal(manifest.dependencies, undefined);
  assert.equal(execFileSync('node', [join(clean, 'dist', 'relay-cli.mjs'), '--version'], { encoding: 'utf8' }).trim(), 'v9.9.9');

  const worker = new Worker(join(clean, 'dist', 'relay-audit-scan.mjs'), { resourceLimits: { maxOldGenerationSizeMb: 256 } });
  const send = async request => {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(5000) });
    worker.postMessage(request);
    return (await reply)[0];
  };
  try {
    assert.equal(await send({ kind: 'paths', paths: ['main.ts', 'lib.ts'] }), null);
    assert.equal((await send({ kind: 'index', owners: [] }))[0].kind, 'part');
    assert.equal(await send(null), null);
    const files = [{ path: 'main.ts', oid: 'a'.repeat(40), bytes: Buffer.from('import "./lib"') }];
    const rows = await send({ kind: 'source', files });
    assert.equal(rows.find(row => row.kind === 'site').site.targetPath, 'lib.ts');
    assert.equal(await send(null), null);
  } finally {
    await worker.terminate();
  }

  // Run the scanner against the extracted worker. Abort on the first source
  // page, while the worker still needs an acknowledgement to finish.
  const scanner = join(work, 'inventory.mjs');
  await build({ entryPoints: ['packages/engine/src/architecture/inventory.ts'], outfile: scanner,
    platform: 'node', format: 'esm', bundle: true });
  const { scanInventory } = await import(scanner);
  const repo = mkdtempSync(join(work, 'abort-'));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'main.ts'), 'read();\n'.repeat(1024));
  git('add', 'main.ts');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'test');
  const controller = new AbortController();
  let active;
  let exited = false;
  function observe(thread) {
    active = thread;
    thread.once('exit', () => { exited = true; });
    thread.on('message', rows => {
      if (rows?.some(row => row.kind === 'operation')) controller.abort();
    });
  }
  process.once('worker', observe);
  try {
    await assert.rejects(scanInventory({ repo, pin: git('rev-parse', 'HEAD'), owners: [],
      workerUrl: pathToFileURL(join(clean, 'dist', 'relay-audit-scan.mjs')),
      signal: controller.signal }), { name: 'AbortError' });
    assert.equal(exited, true);
    assert.equal(active.threadId, -1);
  } finally {
    process.off('worker', observe);
    await active?.terminate();
  }
});
