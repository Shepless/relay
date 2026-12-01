#!/usr/bin/env node
// Builds Relay for release (`npm run package`): each of webpack.config.js's bundles in a Node process of its own, one
// after another. Built together in one process, the six production bundles, each minified with its source map, outgrew
// Node's 4 GB heap (v2.1.1's release build ran out of memory); one at a time, the largest needs about 2 GB.
// With --dev it builds the same way for development (`npm run compile`, and so `npm run app:dev`): each bundle as
// webpack.config.js says, unminified. The six development bundles in one process ran out of the same 4 GB heap
// (2026-11-30, on a busy Mac), so `npm run app:dev` did not start.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const configs = require(path.join(ROOT, 'webpack.config.js'));
const webpackCli = path.join(ROOT, 'node_modules', 'webpack', 'bin', 'webpack.js');
const dev = process.argv.includes('--dev');

fs.rmSync(path.join(ROOT, 'dist'), { recursive: true, force: true });
for (const [index, config] of configs.entries()) {
  const started = Date.now();
  const args = dev ? ['--config-name', config.name] : ['--config-name', config.name, '--mode', 'production', '--devtool', 'hidden-source-map'];
  const result = spawnSync(process.execPath, [webpackCli, ...args], { cwd: ROOT, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`✗ ${config.name} (${index + 1} of ${configs.length}) did not build`);
    process.exit(result.status ?? 1);
  }
  console.log(`✓ ${config.name} built in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}
