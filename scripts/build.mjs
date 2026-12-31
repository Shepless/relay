#!/usr/bin/env node
// One command builds Relay v3: esbuild bundles the Node programs and Vite builds the web app, into dist/.
// `--node` builds only the Node programs, for checks whose tests run the bundles but never the web app.
import { build as esbuild } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePermissions, releaseVersion } from './pack-release.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const NODE_PROGRAMS = {
  'relay-server': 'packages/server/src/main.ts',
  'relay-engine': 'packages/engine/src/main.ts',
  'relay-audit-scan': 'packages/engine/src/architecture/scan-worker.ts',
  'relay-mcp': 'packages/engine/src/mcp.ts',
  'relay-migrate-v2-to-v3': 'packages/storage/src/migrator/cli.ts',
  'relay-docker': 'packages/server/src/updater/main.ts',
  'relay-visual-qa': 'packages/engine/src/visual-qa/cli.ts',
  'relay-worker': 'packages/engine/src/worker/main.ts',
};
const CLI_PROGRAM = { 'relay-cli': 'packages/server/src/cli/main.ts' };

const nodeOnly = process.argv.includes('--node');
const started = performance.now();
const version = releaseVersion();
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
// Splitting keeps SQLite out of worker startup. The CLI test builds this same entry in an empty directory.
const buildCli = (outdir = DIST) => nodeBuild(CLI_PROGRAM, {
  outdir, banner: { js: '#!/usr/bin/env node' }, splitting: true, chunkNames: 'relay-cli-[hash]',
});

if (process.argv[2] === '--scan-only') {
  await nodeBuild({ 'relay-audit-scan': NODE_PROGRAMS['relay-audit-scan'] }, { outdir: process.argv[3] });
} else if (process.argv[2] === '--cli-only') {
  await buildCli(process.argv[3]);
} else {
  await Promise.all([
    nodeBuild(NODE_PROGRAMS),
    buildCli(),
    // Loaded only when needed, so a `--node` build skips Vite entirely.
    ...(nodeOnly ? [] : [import('vite').then(({ build: vite }) =>
      vite({ configFile: join(ROOT, 'packages/web/vite.config.ts'), define: { __RELAY_BUILD_VERSION__: JSON.stringify(version) } }))]),
  ]);
  normalizePermissions(DIST);
  const seconds = ((performance.now() - started) / 1000).toFixed(2);
  console.log(`Built ${Object.keys({ ...NODE_PROGRAMS, ...CLI_PROGRAM }).join(', ')}${nodeOnly ? '' : ' and web'} into dist/ (v${version}) in ${seconds}s`);
}
