#!/usr/bin/env node
// The packaging test (docs/plans/relay-app.md, A.13), run before a built Relay.app is installed: if it fails,
// nothing is installed.
//
//   node scripts/check-app.mjs [path/to/Relay.app]
//
// It checks, on the built app itself:
//   1. its Node (run as Node, the RunAsNode fuse) opens a store with node:sqlite;
//   2. it runs the agents' tool server (dist/mcp/server.js), which answers an MCP "initialize";
//   3. the app starts on a throwaway project in a throwaway Relay home: its engine opens the project's store and the
//      window is drawn (a screenshot run, which never shows a dialog and quits by itself).
// Nothing of the owner's Relay, projects or running app is touched.
import { execFileSync, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Throws, with what went wrong, when the built app is not fit to install. On a Mac all of it, with the app's own
 * program. Elsewhere (GitHub's builds run on the owner's Linux home server) the Mac program cannot run: its code is
 * checked with this machine's build of the same Electron (the same Node inside), and the window, which needs a Mac,
 * is checked on a Mac before the first install (npm run app:install) and by the dry run's download.
 */
export async function checkBuiltApp(app = path.join(ROOT, 'release-build', 'mac-arm64', 'Relay.app')) {
  const mac = process.platform === 'darwin';
  const own = path.join(app, 'Contents', 'MacOS', 'Relay');
  const resources = path.join(app, 'Contents', 'Resources', 'app');
  if (!fs.existsSync(own)) {
    throw new Error(`There is no app to check at ${app}.`);
  }
  const program = mac ? own : (await import('electron')).default;
  const asNode = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

  // 1. A store opens, with the Node inside the app
  const opened = execFileSync(program, ['-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE t (x)'); db.prepare('INSERT INTO t VALUES (1)').run(); process.stdout.write(String(db.prepare('SELECT count(*) AS n FROM t').get().n));"], { env: asNode, encoding: 'utf8', timeout: 30_000 });
  if (opened.trim() !== '1') {
    throw new Error(`The app's Node did not open a store (it said "${opened.trim()}").`);
  }

  // 2. The agents' tool server starts and answers
  const server = path.join(resources, 'dist', 'mcp', 'server.js');
  if (!fs.existsSync(server)) {
    throw new Error('The agents\' tool server (dist/mcp/server.js) is not in the app.');
  }
  await new Promise((resolve, reject) => {
    const child = spawn(program, [server], { env: { ...asNode, RELAY_URL: 'http://127.0.0.1:9/', RELAY_TOKEN: 'check', RELAY_CALLER: 'check' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => (child.kill(), reject(new Error('The agents\' tool server did not answer in 20 seconds.'))), 20_000);
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (/"serverInfo":\{"name":"relay"/.test(out)) {
        clearTimeout(timer);
        child.kill();
        resolve();
      }
    });
    child.on('error', (error) => (clearTimeout(timer), reject(error)));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'check', version: '1' } } })}\n`);
  });

  // 3. The app starts, its engine opens a project's store, and its window is drawn (a Mac's program, on a Mac)
  if (!mac) {
    return;
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-check-'));
  try {
    const home = path.join(scratch, 'home');
    fs.mkdirSync(path.join(scratch, 'project'));
    const project = fs.realpathSync(path.join(scratch, 'project'));
    fs.writeFileSync(path.join(project, 'README.md'), '# A project for checking Relay\n');
    const shot = path.join(scratch, 'window.png');
    const env = { ...process.env, RELAY_HOME: home, RELAY_APP_PROJECT: project, RELAY_APP_SHOT: shot, RELAY_APP_SHOT_WAIT: '6000' };
    delete env.ELECTRON_RUN_AS_NODE;
    await new Promise((resolve, reject) => {
      const child = spawn(program, [], { env, stdio: 'ignore' });
      const timer = setTimeout(() => (child.kill(), reject(new Error('The app did not start and draw its window in 90 seconds.'))), 90_000);
      child.on('exit', () => (clearTimeout(timer), resolve()));
      child.on('error', (error) => (clearTimeout(timer), reject(error)));
    });
    const id = crypto.createHash('sha1').update(path.resolve(project)).digest('hex').slice(0, 12);
    const store = path.join(home, 'projects', id, 'relay.db');
    const log = path.join(home, 'projects', id, 'relay.log');
    if (!fs.existsSync(store)) {
      throw new Error('The app started, but its engine did not open the project\'s store.');
    }
    if (!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes('app.engine_started')) {
      throw new Error(`The app's engine did not start${fs.existsSync(log) ? `; its log ends:\n${fs.readFileSync(log, 'utf8').split('\n').slice(-8).join('\n')}` : ''}.`);
    }
    if (!fs.existsSync(shot) || fs.statSync(shot).size < 1000) {
      throw new Error('The app started, but its window was not drawn.');
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  checkBuiltApp(process.argv[2])
    .then(() => console.log(process.platform === 'darwin' ? '✓ The built app starts, opens a store, and runs the agents\' tool server.' : '✓ The built app\'s code opens a store and runs the agents\' tool server (its window is checked on a Mac).'))
    .catch((error) => {
      console.error(`✗ ${error?.message ?? String(error)}`);
      process.exit(1);
    });
}
