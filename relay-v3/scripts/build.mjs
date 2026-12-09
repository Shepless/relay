#!/usr/bin/env node
// One command builds Relay v3: esbuild bundles the Node programs and Vite builds the web app, into dist/.
import { build as esbuild } from 'esbuild';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as vite } from 'vite';
import { buildSandbox } from './build-sandbox.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const NODE_PROGRAMS = {
  'relay-server': 'packages/server/src/main.ts',
  'relay-engine': 'packages/engine/src/main.ts',
  'relay-mcp': 'packages/engine/src/mcp.ts',
  'relay-migrate-v2-to-v3': 'packages/storage/src/migrator/cli.ts',
  'relay-updater': 'packages/server/src/updater/main.ts',
};

const started = performance.now();
const [, , sandbox] = await Promise.all([
  esbuild({
    absWorkingDir: ROOT,
    entryPoints: Object.entries(NODE_PROGRAMS).map(([out, entry]) => ({ in: entry, out })),
    outdir: DIST,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    logLevel: 'warning',
  }),
  vite({ configFile: join(ROOT, 'packages/web/vite.config.ts') }),
  // The native Landlock helper, on Linux hosts with a C compiler (skipped elsewhere).
  buildSandbox(DIST),
]);
const seconds = ((performance.now() - started) / 1000).toFixed(2);
console.log(`Built ${Object.keys(NODE_PROGRAMS).join(', ')}${sandbox ? ', relay-sandbox' : ''} and web into dist/ in ${seconds}s`);
