import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { packRelease, releaseVersion } from './pack-release.mjs';

const work = mkdtempSync(join(tmpdir(), 'pack-release-test-'));
after(() => rmSync(work, { recursive: true, force: true }));

test('releaseVersion prefers RELAY_VERSION and strips the tag prefix', () => {
  assert.equal(releaseVersion({ RELAY_VERSION: 'v1.2.3' }), '1.2.3');
});

test('packs a checksummed tarball that runs from a clean directory without node_modules', () => {
  const dist = join(work, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'relay-cli.mjs'), "console.log('v9.9.9');\n");
  writeFileSync(join(dist, 'relay-server.mjs'), '');
  writeFileSync(join(dist, 'relay-server.mjs.map'), '{}');
  const out = join(work, 'release');
  const { tarball, sha256 } = packRelease({ dist, out, version: '9.9.9' });

  const sums = readFileSync(join(out, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(sums, `${createHash('sha256').update(readFileSync(tarball)).digest('hex')}  relay-v9.9.9.tar.gz\n`);
  assert.ok(sums.startsWith(sha256));

  const clean = join(work, 'extracted');
  mkdirSync(clean);
  execFileSync('tar', ['-xzf', tarball, '-C', clean]);
  assert.equal(existsSync(join(clean, 'node_modules')), false);
  assert.equal(existsSync(join(clean, 'dist', 'relay-server.mjs.map')), false);
  const manifest = JSON.parse(readFileSync(join(clean, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bin, { relay: './dist/relay-cli.mjs' });
  assert.equal(manifest.dependencies, undefined);
  assert.equal(execFileSync('node', [join(clean, 'dist', 'relay-cli.mjs'), '--version'], { encoding: 'utf8' }).trim(), 'v9.9.9');
});
