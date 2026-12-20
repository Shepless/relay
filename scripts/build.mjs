#!/usr/bin/env node
// One command builds Relay v3: esbuild bundles the Node programs and Vite builds the web app, into dist/.
// `--node` builds only the Node programs, for checks whose tests run the bundles but never the web app.
import { build as esbuild } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePermissions } from './pack-release.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const NODE_PROGRAMS = {
  'relay-server': 'packages/server/src/main.ts',
  'relay-engine': 'packages/engine/src/main.ts',
  'relay-mcp': 'packages/engine/src/mcp.ts',
  'relay-migrate-v2-to-v3': 'packages/storage/src/migrator/cli.ts',
  'relay-docker': 'packages/server/src/updater/main.ts',
  'relay-visual-qa': 'packages/engine/src/visual-qa/cli.ts',
};
const CLI_PROGRAM = { 'relay-cli': 'packages/server/src/cli/main.ts' };

/** The release being built: RELAY_VERSION, else the latest git tag, else the root package.json version (e.g. no .git in Docker). */
function buildVersion() {
  const fromEnv = process.env.RELAY_VERSION?.trim();
  if (fromEnv) return fromEnv.replace(/^v/, '');
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (tag) return tag.replace(/^v/, '');
  } catch {
    // No git or no tags: fall through to package.json.
  }
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
}

const nodeOnly = process.argv.includes('--node');
const started = performance.now();
const version = buildVersion();
const nodeBuild = (programs, extra = {}) =>
  esbuild({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(programs).map(([out, entry]) => ({ in: entry, out })),
    outdir: DIST,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    define: { __RELAY_BUILD_VERSION__: JSON.stringify(version) },
    logLevel: 'warning',
    ...extra,
  });
await Promise.all([
  nodeBuild(NODE_PROGRAMS),
  // the `relay` command is run directly (package.json `bin`), so it carries its own shebang and is executable
  nodeBuild(CLI_PROGRAM, { banner: { js: '#!/usr/bin/env node' } }),
  // Loaded only when needed, so a `--node` build skips Vite entirely.
  ...(nodeOnly ? [] : [import('vite').then(({ build: vite }) =>
    vite({ configFile: join(ROOT, 'packages/web/vite.config.ts'), define: { __RELAY_BUILD_VERSION__: JSON.stringify(version) } }))]),
]);
normalizePermissions(DIST);
const seconds = ((performance.now() - started) / 1000).toFixed(2);
console.log(`Built ${Object.keys({ ...NODE_PROGRAMS, ...CLI_PROGRAM }).join(', ')}${nodeOnly ? '' : ' and web'} into dist/ (v${version}) in ${seconds}s`);
