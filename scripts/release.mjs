#!/usr/bin/env node
// Release Relay: check, bump the version, build Relay.app, tag, publish a GitHub release with the app
// attached as a zip (private repo), and install it into /Applications without cutting off an agent: a running
// Relay waits for its agents to finish their step, quits, and is opened again (scripts/install-app.mjs).
//
//   npm run release              patch release (0.2.0 → 0.2.1)
//   npm run release -- minor     minor release (0.2.0 → 0.3.0)
//   npm run release -- major
//   npm run release -- --no-install    publish only
//
// Checks first: on main, nothing uncommitted, typecheck + lint + unit tests (about a minute).
// The UI suites are not run here: run them in the background before a big release.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBuiltApp } from './check-app.mjs';
import { installApp } from './install-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const bump = ['major', 'minor', 'patch'].find(b => args.includes(b)) ?? 'patch';
const install = !args.includes('--no-install');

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

  step('Typecheck, lint, unit tests');
  show('npx', ['tsc', '--noEmit', '-p', '.']);
  show('npm', ['run', 'lint', '--silent']);
  show('npm', ['test', '--silent']);
  ok('passed');

  step(`Version (${bump})`);
  const before = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  run('npm', ['version', bump, '--no-git-tag-version']);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const tag = `v${pkg.version}`;
  ok(`${before} → ${pkg.version}`);

  step('Building Relay.app');
  show('npm', ['run', '-s', 'app:build']);
  // (the packaging test: a built app that does not start, open a store and run the tool server is never released)
  try {
    await checkBuiltApp();
  } catch (error) {
    run('git', ['checkout', '--', 'package.json', 'package-lock.json']);
    fail(`The built app failed its check, so nothing was released: ${error?.message ?? String(error)}`);
  }
  ok('the built app starts, opens a store and runs the agents\' tool server');
  const zip = path.join(ROOT, 'release-build', `Relay-${pkg.version}-mac-arm64.zip`);
  fs.rmSync(zip, { force: true });
  run('ditto', ['-c', '-k', '--keepParent', path.join(ROOT, 'release-build', 'mac-arm64', 'Relay.app'), zip]);
  ok(path.basename(zip));

  step('Commit, tag, push');
  // (the first release: everything so far)
  let last = '';
  try { last = run('git', ['describe', '--tags', '--abbrev=0']).trim(); } catch { /* no tags yet */ }
  const notes = run('git', ['log', '--no-merges', '--format=- %s', ...(last ? [`${last}..HEAD`] : ['-30'])]).trim() || '- Maintenance';
  run('git', ['add', 'package.json', 'package-lock.json']);
  run('git', ['commit', '-q', '-m', `chore(release): ${tag}`]);
  run('git', ['tag', '-a', tag, '-m', tag]);
  run('git', ['push', '-q', 'origin', 'main', tag]);
  ok(`${tag} pushed`);

  step('GitHub release');
  run('gh', ['release', 'create', tag, zip, '--title', `Relay ${tag}`, '--notes', `${last ? `Changes since ${last}` : 'Latest changes'}:\n\n${notes}`]);
  ok(`release ${tag} with ${path.basename(zip)}`);

  if (install) {
    await installApp({ build: false });
  }
  fs.rmSync(zip, { force: true });
  console.log(`\nReleased ${tag}.${install ? ' Relay is open on the new version.' : ''}`);
} catch (e) {
  fail(e?.stderr?.toString() || e?.message || String(e));
}
