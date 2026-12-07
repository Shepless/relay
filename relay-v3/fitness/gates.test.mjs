// node --test relay-v3/fitness/: each structural gate fails on its violating fixture, and the clean tree passes them all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { ESLint } from 'eslint';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'fitness', 'fixtures');
const KNIP = join(ROOT, 'node_modules', '.bin', 'knip');

/** The rule ids ESLint reports for each linted file. */
const ruleIds = (results) => results.map((result) => result.messages.map((message) => message.ruleId));

/** Runs knip on a folder; fixtures sit outside the workspace, so they are checked with knip's defaults. */
function knip(directory) {
  return spawnSync(KNIP, ['--directory', directory, '--no-progress', '--no-config-hints'], { encoding: 'utf8' });
}

test('importing a package against the package order fails lint in every package that may not import it', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const code = readFileSync(join(FIXTURES, 'layer-violation.ts'), 'utf8');
  for (const pkg of ['contract', 'storage', 'server', 'web']) {
    const results = await eslint.lintText(code, { filePath: join(ROOT, 'packages', pkg, 'src', 'fixture.ts') });
    assert.deepEqual(ruleIds(results), [['no-restricted-imports']], pkg);
  }
});

test('an import cycle fails lint, whether it runs at runtime or only through types', async () => {
  const eslint = new ESLint({ cwd: ROOT, ignore: false });
  for (const kind of ['cycle-runtime', 'cycle-type-only']) {
    const results = await eslint.lintFiles([join(FIXTURES, kind)]);
    assert.deepEqual(ruleIds(results), [['import-x/no-cycle'], ['import-x/no-cycle']], kind);
  }
});

test('an export nothing imports fails knip', () => {
  const run = knip(join(FIXTURES, 'dead-export'));
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Unused exports \(1\)\s+neverImported\s/);
});

test('the clean tree passes lint and knip', async () => {
  const results = await new ESLint({ cwd: ROOT }).lintFiles(['.']);
  assert.deepEqual(results.flatMap((result) => result.messages.map((m) => `${result.filePath}: ${m.ruleId}`)), []);
  const run = knip(ROOT);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('relay-updater code may import node:* modules and its own files only', async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const filePath = join(ROOT, 'packages', 'server', 'src', 'updater', 'fixture.ts');
  const code = [
    "import { join } from 'node:path';",
    "import { tokenMatches } from './auth';",
    "import { openGlobalStore } from '@relay-v3/storage';",
    "import { projectDataDir } from '../http/layout';",
    "import { build } from 'esbuild';",
    "import { projectsDir } from './../http/layout';",
    'export const used = [join, tokenMatches, openGlobalStore, projectDataDir, build, projectsDir];',
  ].join('\n');
  const [result] = await eslint.lintText(code, { filePath });
  assert.deepEqual(result.messages.map((m) => `${m.line}:${m.ruleId}`), ['3:no-restricted-imports', '4:no-restricted-imports', '5:no-restricted-imports', '6:no-restricted-imports']);
});

test('the relay-updater bundle is built from its own folder alone and imports only node:* modules', async () => {
  const { metafile } = await build({
    absWorkingDir: ROOT,
    entryPoints: ['packages/server/src/updater/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    outfile: 'relay-updater.mjs',
    metafile: true,
    logLevel: 'silent',
  });
  const foreign = Object.keys(metafile.inputs).filter((input) => !input.startsWith('packages/server/src/updater/'));
  assert.deepEqual(foreign, []);
  const imports = Object.values(metafile.outputs).flatMap((output) => output.imports.map((entry) => entry.path));
  assert.deepEqual(imports.filter((path) => !path.startsWith('node:')), []);
  assert.ok(imports.includes('node:http'), 'the bundle should import node:http as an external built-in');
});
