// node --test scripts/: setup.sh skips, reuses PROJECT_ROOT's node_modules, or reinstalls, depending on the lockfile.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';

const script = resolve(import.meta.dirname, 'setup.sh');
let root;
let binDir;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'setup-test-'));
  // A stand-in npm that records each call and fakes an install, so no network is needed.
  binDir = join(root, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'npm'), '#!/bin/sh\necho "$@" >> "$NPM_LOG"\nmkdir -p node_modules\necho installed > node_modules/dep\n');
  chmodSync(join(binDir, 'npm'), 0o755);
});
after(() => rmSync(root, { recursive: true, force: true }));

function checkout(name, lock, withModules = false) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package-lock.json'), lock);
  if (withModules) {
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'dep'), 'from-main');
  }
  return dir;
}

function run(cwd, env = {}) {
  const log = join(cwd, 'npm.log');
  const result = spawnSync('sh', [script], {
    cwd, encoding: 'utf8',
    env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}`, NPM_LOG: log, PROJECT_ROOT: '', ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
}

test('installs cleanly, then skips while the lockfile is unchanged, and reinstalls when it changes', () => {
  const dir = checkout('a', '{"v":1}');
  assert.deepEqual(run(dir), ['ci --no-audit --no-fund']);
  assert.deepEqual(run(dir), ['ci --no-audit --no-fund']);
  writeFileSync(join(dir, 'package-lock.json'), '{"v":2}');
  assert.equal(run(dir).length, 2);
});

test('reuses PROJECT_ROOT node_modules when its lockfile matches, and installs when it differs', () => {
  const main = checkout('main', '{"v":1}');
  run(main);
  rmSync(join(main, 'npm.log'));
  writeFileSync(join(main, 'node_modules', 'dep'), 'from-main');

  const same = checkout('same', '{"v":1}');
  assert.deepEqual(run(same, { PROJECT_ROOT: main }), []);
  assert.equal(readFileSync(join(same, 'node_modules', 'dep'), 'utf8'), 'from-main');

  const other = checkout('other', '{"v":2}');
  assert.deepEqual(run(other, { PROJECT_ROOT: main }), ['ci --no-audit --no-fund']);
});

test('installs instead of reusing PROJECT_ROOT node_modules that were not reinstalled for its lockfile', () => {
  const lock = JSON.stringify({ packages: { '': {}, 'node_modules/dep': { version: '2.0.0', resolved: 'r2' } } });
  const main = checkout('stale-main', lock, true);
  // No setup marker: npm's own record decides, and it still lists the version installed before the lockfile changed.
  const record = join(main, 'node_modules', '.package-lock.json');
  writeFileSync(record, JSON.stringify({ packages: { 'node_modules/dep': { version: '1.0.0', resolved: 'r1' } } }));
  assert.deepEqual(run(checkout('stale-new', lock), { PROJECT_ROOT: main }), ['ci --no-audit --no-fund']);

  writeFileSync(record, JSON.stringify({ packages: { 'node_modules/dep': { version: '2.0.0', resolved: 'r2' } } }));
  assert.deepEqual(run(checkout('fresh-new', lock), { PROJECT_ROOT: main }), []);

  // A marker left by an earlier install of another lockfile is just as stale.
  writeFileSync(join(main, 'node_modules', '.setup-hash'), 'old');
  assert.deepEqual(run(checkout('marked-new', lock), { PROJECT_ROOT: main }), ['ci --no-audit --no-fund']);
});
