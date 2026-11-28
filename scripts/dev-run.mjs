#!/usr/bin/env node
// The development window runs from its own copy of the build (the owner, 2026-11-27): a build starts by deleting
// dist/, and an agent started while it was gone found no Relay tool server ("MCP server relay failed to start").
// So the window, its engines and its agents' tool server run from release-build/dev/run, made here from dist/ as it
// is now, the way the installed app has its own: the build (without its maps), resources/ and package.json.
// A build after that never touches a running window; the next `npm run app:dev` takes it.
//
//   node scripts/dev-run.mjs   copies, and prints the main script to run
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = path.join(ROOT, 'release-build', 'dev', 'run');
const next = `${run}.next`;
fs.rmSync(next, { recursive: true, force: true });
fs.mkdirSync(next, { recursive: true });
fs.cpSync(path.join(ROOT, 'dist'), path.join(next, 'dist'), { recursive: true, filter: (from) => !from.endsWith('.map') });
fs.cpSync(path.join(ROOT, 'resources'), path.join(next, 'resources'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(next, 'package.json'));
// (swapped in whole: a window still running from the last copy keeps its files until it quits)
const old = `${run}.old`;
fs.rmSync(old, { recursive: true, force: true });
if (fs.existsSync(run)) {
  fs.renameSync(run, old);
}
fs.renameSync(next, run);
process.stdout.write(path.join(run, 'dist', 'app-main.js'));
