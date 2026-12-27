import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, expect, test } from 'vitest';
import { createBundle, JOB_REF } from '../git/bundle';
import { commit, read, sh, tempRepo } from '../git/fixture';
import { runWorkerChecks } from './checks';
import { prepareRunWorkspace, type WorkspaceInput } from './workspace';

const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

test('checks out the exact commit, keeps the folder warm, and installs again only when dependencies change or are gone', async () => {
  const home = join(root, 'home');
  const staged = join(root, 'staged');
  mkdirSync(staged);
  writeFileSync(join(staged, '.env'), 'A=1');
  const recipe = { install: ['echo x >> cache.log'], copy: ['.env'], link: [] };
  const step = async (n: number, tip: string, base?: string) => {
    const file = join(root, `${n}.bundle`);
    await createBundle(repo, { file, ref: JOB_REF(jobId(n)), tip, base });
    return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, recipe, stagedFilesDir: staged, bundle: { file, base } });
  };

  const first = commit(repo, { '.gitignore': '.env\ncache.log\n', 'a.txt': 'one', 'package.json': '{}' });
  const { dir } = await step(1, first);
  expect(sh(dir, 'rev-parse', 'HEAD')).toBe(first);
  expect(read(dir, '.env')).toBe('A=1');

  writeFileSync(join(dir, 'a.txt'), 'edited');
  writeFileSync(join(dir, 'stray.txt'), 'left over');
  writeFileSync(join(staged, '.env'), 'A=2');
  const second = commit(repo, { 'a.txt': 'two' });
  expect((await step(2, second, first)).dir).toBe(dir);
  expect([read(dir, 'a.txt'), read(dir, 'stray.txt'), read(dir, '.env'), read(dir, 'cache.log')]).toEqual(['two', null, 'A=2', 'x\n']);

  const third = commit(repo, { 'requirements/dev.txt': 'pytest' });
  await step(3, third, second);
  expect(read(dir, 'cache.log')).toBe('x\nx\n');

  let tip = third;
  let n = 4;
  for (const file of ['app/build.gradle.kts', 'Package.resolved', 'src/App.csproj']) {
    const next = commit(repo, { [file]: 'changed' });
    await step(n++, next, tip);
    tip = next;
  }
  expect(read(dir, 'cache.log')).toBe('x\n'.repeat(5));

  // The lockfiles are unchanged, so the warm install stands.
  const sourceOnly = commit(repo, { 'a.txt': 'three' });
  await step(n++, sourceOnly, tip);
  expect(read(dir, 'cache.log')).toBe('x\n'.repeat(5));

  rmSync(join(dir, 'cache.log'));
  rmSync(join(staged, '.env'));
  await step(n, commit(repo, { 'a.txt': 'four' }), sourceOnly);
  expect([read(dir, 'cache.log'), read(dir, '.env')]).toEqual(['x\n', null]);
});

test('prepares the declared tools before installing, shows them to installs and checks, and keeps them across restarts', async () => {
  const project = tempRepo();
  try {
    const home = join(project.root, 'home');
    const machine = { platform: 'linux', arch: 'x64' };
    const declaration = (installInputs: string[]): string => JSON.stringify({ version: 1, os: ['linux'], setup: 'tools.sh', path: ['bin'], installInputs });
    // The setup notes each build beside the tools folder; the tool it makes is what the install and the check run.
    const setup = 'mkdir -p "$RELAY_TOOLS/bin" && printf \'#!/bin/sh\\necho tool-ran\\n\' > "$RELAY_TOOLS/bin/mytool" && chmod +x "$RELAY_TOOLS/bin/mytool" && echo built >> "$RELAY_TOOLS.builds"\n';
    const recipe = { install: ['mytool >> install.log'], copy: [], link: [] };
    let n = 0;
    const step = async (tip: string, base?: string) => {
      n += 1;
      const file = join(project.root, `${n}.bundle`);
      await createBundle(project.repo, { file, ref: JOB_REF(jobId(n)), tip, base });
      return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, recipe, bundle: { file, base } }, machine);
    };
    const builds = (): string[] => readdirSync(join(home, 'environments')).filter((name) => name.endsWith('.builds'));

    const first = commit(project.repo, {
      '.gitignore': 'install.log\n', 'relay.environment.json': declaration(['gen/schema.txt']), 'tools.sh': setup, 'gen/schema.txt': 'v1',
    });
    const workspace = await step(first);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\n');
    const { ran } = await runWorkerChecks({
      checks: [{ cwd: '.', command: 'mytool' }], dir: workspace.dir, logDir: workspace.logDir, env: workspace.env,
      timeoutMs: 30_000, signal: new AbortController().signal, parallel: false,
    });
    expect(ran[0]!.result.output).toContain('tool-ran');

    // A restart clears `jobs/` only: the cached tools stay and are not built again.
    rmSync(join(home, 'jobs'), { recursive: true });
    await step(first);
    expect(readFileSync(join(home, 'environments', builds()[0]!), 'utf8')).toBe('built\n');
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\n');

    // A declared install input changes: the install runs again, and an unrelated file does not.
    const second = commit(project.repo, { 'gen/schema.txt': 'v2' });
    await step(second, first);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\ntool-ran\n');
    // The declared list replaces the built-in one, so a dependency file it leaves out does not count either.
    const third = commit(project.repo, { 'other.txt': 'x', 'package.json': '{}' });
    await step(third, second);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\ntool-ran\n');

    // Only the tools change: what was installed with the old ones is installed again with the new.
    await step(commit(project.repo, { 'tools.sh': setup.replace('tool-ran', 'new-tool-ran') }), third);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\ntool-ran\nnew-tool-ran\n');
  } finally {
    execFileSync('chmod', ['-R', 'u+w', project.root]); // the cached tools are read-only
    project.cleanup();
  }
});
