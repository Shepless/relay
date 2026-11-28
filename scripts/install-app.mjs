#!/usr/bin/env node
// Build Relay.app and install it into /Applications, without cutting off an agent (docs/plans/relay-app.md, A.9).
//
//   npm run app:install                build, then install
//   npm run app:install -- --no-build  install what was last built (release-build/mac-arm64/Relay.app)
//   npm run app:install -- --no-open   do not open it afterwards
//
// A Relay that is running is asked to make way: it waits for its agents to finish the step under way, then quits
// (they carry on when it opens again). Then the app is replaced and opened. Built here and never downloaded, it
// carries no download mark, so macOS opens it with no Apple account or notarising; it is signed ad hoc.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBuiltApp } from './check-app.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const BUILT = path.join(ROOT, 'release-build', 'mac-arm64', 'Relay.app');
const INSTALLED = '/Applications/Relay.app';
const HOME = process.env.RELAY_HOME ?? path.join(os.homedir(), '.relay');

const step = (msg) => console.log(`\n▸ ${msg}`);
const ok = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether the installed Relay is running. */
function running() {
  try {
    execFileSync('pgrep', ['-f', `${INSTALLED}/Contents/MacOS/Relay`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export async function installApp({ build = true, open = true } = {}) {
  if (build) {
    step('Building Relay.app');
    execFileSync('npm', ['run', '-s', 'app:build'], { cwd: ROOT, stdio: 'inherit' });
  }
  if (!fs.existsSync(BUILT)) {
    fail(`There is no built app at ${path.relative(ROOT, BUILT)}: run without --no-build.`);
  }
  ok(path.relative(ROOT, BUILT));

  // The packaging test (A.13): an app that does not start, open a store and run the tool server is never installed
  step('Checking the built app');
  try {
    await checkBuiltApp(BUILT);
  } catch (error) {
    fail(`The built app failed its check, so nothing was installed: ${error?.message ?? String(error)}`);
  }
  ok('it starts, opens a store and runs the agents\' tool server');

  if (running()) {
    step('Asking the running Relay to make way');
    // (it waits for agents to finish the step under way, then quits: see watchForUpdates in src/app/main/main.ts)
    fs.mkdirSync(path.join(HOME, 'control'), { recursive: true });
    fs.writeFileSync(path.join(HOME, 'control', 'update'), 'update\n');
    let waited = 0;
    while (running()) {
      await sleep(1000);
      waited += 1;
      if (waited % 30 === 0) {
        console.log(`  … still waiting for agents to finish their step (${waited}s)`);
      }
    }
    ok(`Relay quit${waited > 2 ? ` after ${waited}s` : ''}`);
  }

  step('Installing');
  fs.rmSync(INSTALLED, { recursive: true, force: true });
  // (ditto keeps the app's links, permissions and signature as they are)
  execFileSync('ditto', [BUILT, INSTALLED]);
  ok(INSTALLED);

  if (open) {
    execFileSync('open', [INSTALLED]);
    ok('opened');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  installApp({ build: !args.includes('--no-build'), open: !args.includes('--no-open') }).catch((error) => fail(error?.message ?? String(error)));
}
