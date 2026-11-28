#!/usr/bin/env node
// Release Relay: check, bump the version, commit, tag and push. GitHub does the rest
// (.github/workflows/release.yml): it tests, builds, checks and signs Relay.app on an Apple Silicon Mac and publishes
// the release; the installed Relay finds it, downloads it, and offers "Update to x.y.z" (src/app/main/updater.ts).
//
//   npm run release              patch release (1.0.0 → 1.0.1)
//   npm run release -- minor     minor release (1.0.0 → 1.1.0)
//   npm run release -- major
//
// Checks first: on main, nothing uncommitted, nothing on GitHub you do not have, typecheck + lint. The tests run on
// GitHub before anything is published. The first install on a Mac is `npm run app:install`.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const bump = ['major', 'minor', 'patch'].find(b => args.includes(b)) ?? 'patch';

const step = msg => console.log(`\n▸ ${msg}`);
const ok = msg => console.log(`  ✓ ${msg}`);
const fail = msg => { console.error(`\n✗ ${msg}`); process.exit(1); };
const run = (cmd, cmdArgs, opts = {}) => execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const show = (cmd, cmdArgs) => execFileSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });

try {
  step('Checking the tree');
  const branch = run('git', ['branch', '--show-current']).trim();
  if (branch !== 'main') { fail(`On ${branch}: release from main.`); }
  // (test runs leave files in the fixture workspace: those do not count)
  const dirty = run('git', ['status', '--porcelain']).split('\n').filter(l => l.trim() && !/^\?\? test-fixtures\//.test(l));
  if (dirty.length) { fail(`Uncommitted changes:\n${dirty.join('\n')}`); }
  run('git', ['fetch', '-q', 'origin', 'main']);
  if (run('git', ['rev-list', '--count', 'HEAD..origin/main']).trim() !== '0') { fail('origin/main has commits you do not: pull first.'); }
  ok(`main, clean`);

  step('Typecheck, lint');
  show('npx', ['tsc', '--noEmit', '-p', '.']);
  show('npm', ['run', 'lint', '--silent']);
  ok('passed');

  step(`Version (${bump})`);
  const before = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  run('npm', ['version', bump, '--no-git-tag-version']);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const tag = `v${pkg.version}`;
  ok(`${before} → ${pkg.version}`);

  step('Commit, tag, push');
  run('git', ['add', 'package.json', 'package-lock.json']);
  run('git', ['commit', '-q', '-m', `chore(release): ${tag}`]);
  run('git', ['tag', '-a', tag, '-m', tag]);
  run('git', ['push', '-q', 'origin', 'main', tag]);
  ok(`${tag} pushed`);

  console.log(`\nGitHub is building ${tag} now: it tests, builds, signs and publishes it (about 15 minutes).`);
  console.log('Watch it with: gh run watch --exit-status $(gh run list --workflow=release.yml --limit 1 --json databaseId --jq ".[0].databaseId")');
  console.log('Relay offers the update by itself once it is published ("Update to" at the foot of its menu).');
} catch (e) {
  fail(e?.stderr?.toString() || e?.message || String(e));
}
