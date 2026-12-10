#!/usr/bin/env node
// Imports the minimum set-up the v3 preview runs on from the live v2 Relay (read-only) into the preview's home: house
// rules, knowledge packs, the project check and the build, run and release recipes. Run it as often as wanted: each
// run replaces what the last one wrote. The importer is bundled on the fly with esbuild, so no build is needed first.
//
//   node relay-v3/scripts/import-v2-setup.mjs [--v2 ~/.relay] [--v3 ~/.relay-v3-dev] [--repo <folder>] [--project <id>]
//
// `--repo` defaults to the current folder; `--project` to the v2 project whose root it is.
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMPORTER = join(ROOT, 'packages/storage/src/migrator/import-setup.ts');
const USAGE = 'usage: import-v2-setup [--v2 <v2-home>] [--v3 <v3-home>] [--repo <repository>] [--project <id>]\n';

/** The v2 project whose root is `repo`, from the v2 home's `projects.json`. */
function projectOf(v2Home, repo) {
  const projects = JSON.parse(readFileSync(join(v2Home, 'projects.json'), 'utf8'));
  const found = projects.find((project) => resolve(project.root) === repo);
  if (!found) throw new Error(`no v2 project has its root at ${repo}: give --project`);
  return found.id;
}

/** The importer, bundled into a temporary module and loaded. */
async function loadImporter() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-import-v2-'));
  try {
    const { outputFiles } = await build({
      entryPoints: [IMPORTER], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, logLevel: 'warning',
    });
    const file = join(dir, 'import-setup.mjs');
    writeFileSync(file, outputFiles[0].text);
    return (await import(pathToFileURL(file).href)).importV2Setup;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const section = (title, lines) => `${title} (${lines.length})\n${lines.map((line) => `  - ${line}\n`).join('')}`;

let args;
try {
  args = parseArgs({ options: { v2: { type: 'string' }, v3: { type: 'string' }, repo: { type: 'string' }, project: { type: 'string' } } }).values;
} catch (error) {
  process.stderr.write(`${error.message}\n${USAGE}`);
  process.exit(2);
}
try {
  const v2Home = resolve(args.v2 ?? join(homedir(), '.relay'));
  const v3Home = resolve(args.v3 ?? join(homedir(), '.relay-v3-dev'));
  const repoDir = resolve(args.repo ?? process.cwd());
  const projectId = args.project ?? projectOf(v2Home, repoDir);
  const importV2Setup = await loadImporter();
  const report = importV2Setup({ v2Home, v3Home, projectId, repoDir });
  process.stdout.write(`Imported ${projectId} from ${v2Home} into ${v3Home}\n`
    + section('Copied', report.copied) + section('Skipped', report.skipped) + section('Unmapped', report.unmapped));
} catch (error) {
  process.stderr.write(`import-v2-setup: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
