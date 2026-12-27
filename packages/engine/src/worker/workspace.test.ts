import { join } from 'node:path';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, expect, test } from 'vitest';
import { createBundle, JOB_REF } from '../git/bundle';
import { commit, read, sh, tempRepo } from '../git/fixture';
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
