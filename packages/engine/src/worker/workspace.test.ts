import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { afterAll, expect, test } from 'vitest';
import { createBundle, JOB_REF } from '../git/bundle';
import { commit, read, sh, tempRepo } from '../git/fixture';
import { commitLeft } from './agent-jobs';
import { runWorkerChecks } from './checks';
import { checkpointWorkspace } from '../execution/setup-runner';
import { probeCapabilities } from './probe';
import { prepareRunWorkspace, type WorkspaceInput } from './workspace';

const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

const noSetup = { machine: null, workspaceCommand: null, localFiles: [] };

test('checks out the exact commit, places the local files, and sets up again only for another commit or other settings', async () => {
  const home = join(root, 'home');
  const staged = join(root, 'staged');
  mkdirSync(staged);
  writeFileSync(join(staged, '.env'), 'A=1');
  mkdirSync(join(staged, 'config'));
  writeFileSync(join(staged, 'config', 'run'), 'R');
  // `config/` holds no tracked file and is not ignored: cleaning must still keep the local file inside it.
  const setup = { ...noSetup, workspaceCommand: 'echo x >> cache.log', localFiles: ['.env', 'config/run'] };
  const step = async (n: number, tip: string, base?: string, settings = setup) => {
    const file = join(root, `${n}.bundle`);
    await createBundle(repo, { file, ref: JOB_REF(jobId(n)), tip, base });
    return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, setup: settings, stagedFilesDir: staged, bundle: { file, base } });
  };

  const first = commit(repo, { '.gitignore': '.env\ncache.log\n', 'a.txt': 'one' });
  const { dir, stampFile } = await step(1, first);
  expect(sh(dir, 'rev-parse', 'HEAD')).toBe(first);
  expect([read(dir, '.env'), read(dir, 'cache.log')]).toEqual(['A=1', 'x\n']);
  expect(stampFile).toBe(join(home, 'jobs', 'runs', runId, 'setup.json'));

  // The same commit again: setup is skipped, while tracked edits and strays are dropped.
  writeFileSync(join(dir, 'a.txt'), 'edited');
  writeFileSync(join(dir, 'stray.txt'), 'left over');
  writeFileSync(join(dir, 'config', 'stray.txt'), 'left over');
  expect((await step(2, first)).dir).toBe(dir);
  expect([read(dir, 'a.txt'), read(dir, 'stray.txt'), read(dir, 'config/stray.txt'), read(dir, '.env'), read(dir, 'config/run'), read(dir, 'cache.log')])
    .toEqual(['one', null, null, 'A=1', 'R', 'x\n']);

  // Checks that could not run owe setup again, so a retry at the same commit sets up first.
  const workspace = await step(5, first);
  const { ran } = await runWorkerChecks({
    checks: [{ cwd: 'missing-folder', command: 'true' }], dir, logDir: workspace.logDir, env: workspace.env, stampFile,
    timeoutMs: 30_000, signal: new AbortController().signal, parallel: false,
  });
  expect(ran[0]!.result.classification).toBe('did_not_run');
  await step(6, first);
  expect(read(dir, 'cache.log')).toBe('x\nx\n');

  // A different commit runs setup again, with the files as sent now.
  writeFileSync(join(staged, '.env'), 'A=2');
  const second = commit(repo, { 'a.txt': 'two' });
  await step(3, second, first);
  expect([read(dir, '.env'), read(dir, 'cache.log')]).toEqual(['A=2', 'x\nx\nx\n']);

  // Other settings run it again at the same commit.
  await step(4, second, undefined, { ...setup, workspaceCommand: 'echo y >> cache.log' });
  expect(read(dir, 'cache.log')).toBe('x\nx\nx\ny\n');

  // The folder's own checkpointed work does not count as another commit.
  sh(dir, 'config', 'user.name', 'w');
  sh(dir, 'config', 'user.email', 'w@example.com');
  const mine = commit(dir, { 'built.txt': 'mine' });
  await checkpointWorkspace(dir, stampFile);
  await prepareRunWorkspace(home, { runId, jobId: jobId(7), inputCommit: mine, setup: { ...setup, workspaceCommand: 'echo y >> cache.log' }, stagedFilesDir: staged });
  expect(read(dir, 'cache.log')).toBe('x\nx\nx\ny\n');

  // The worker has required LFS filters but no server to fetch the object from.
  sh(dir, 'config', 'filter.lfs.smudge', 'false');
  sh(dir, 'config', 'filter.lfs.process', 'false');
  sh(dir, 'config', 'filter.lfs.required', 'true');
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 42\n`;
  sh(dir, 'config', 'filter.lfs.clean', `cat >/dev/null && printf '${pointer}'`);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
  writeFileSync(join(repo, 'image.png'), bytes);
  const third = commit(repo, { '.gitattributes': '*.step filter=lfs\n*.png filter=lfs\n', 'part.step': pointer });
  await step(8, third, second, { ...setup, localFiles: [] });
  expect(read(dir, 'part.step')).toBe(pointer);
  for (const filter of ['clean', 'smudge', 'process']) {
    expect(sh(dir, 'config', '--local', '--get', `filter.lfs.${filter}`)).toBe('');
  }
  expect(sh(dir, 'config', '--local', '--get', 'filter.lfs.required')).toBe('false');
  const image = join(dir, 'image.png');
  expect(readFileSync(image)).toEqual(bytes);
  // Invalidate Git's stat cache without changing the image, so status must compare its contents.
  utimesSync(image, 1, 1);
  expect(sh(dir, 'status', '--porcelain')).toBe('');
  writeFileSync(join(dir, 'a.txt'), 'worker edit');
  const tip = await commitLeft(dir, 'worker edit');
  expect(sh(dir, 'diff', '--name-only', third, tip)).toBe('a.txt');
  expect(execFileSync('git', ['show', 'HEAD:image.png'], { cwd: dir })).toEqual(bytes);
});

test('prepares the machine tools in the project\'s own folder before the workspace command, and keeps them across restarts', async () => {
  const project = tempRepo();
  try {
    const home = join(project.root, 'home');
    const machine = { platform: 'linux', arch: 'x64' };
    // The tool it makes is what the workspace command and the check run; each build is noted beside the tools folder.
    const script = 'mkdir -p "$TOOLS_DIR/bin" && printf \'#!/bin/sh\\necho tool-ran\\n\' > "$TOOLS_DIR/bin/mytool" && chmod +x "$TOOLS_DIR/bin/mytool" && echo built >> "$TOOLS_DIR.builds"\n';
    const setup = { machine: { command: 'sh tools.sh', path: ['bin'], os: [] }, workspaceCommand: 'mytool >> install.log', localFiles: [] };
    let n = 0;
    const step = async (tip: string, base?: string) => {
      n += 1;
      const file = join(project.root, `${n}.bundle`);
      await createBundle(project.repo, { file, ref: JOB_REF(jobId(n)), tip, base });
      return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, setup, projectId: 'project-1', bundle: { file, base } }, machine);
    };
    const tools = join(home, 'environments', 'project-1');
    const builds = (): string[] => readdirSync(tools).filter((name) => name.endsWith('.builds'));

    const first = commit(project.repo, { '.gitignore': 'install.log\n', 'tools.sh': script });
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
    expect(readFileSync(join(tools, builds()[0]!), 'utf8')).toBe('built\n');
    // The worker reports the project's cached tools.
    const probed = await probeCapabilities({ home, run: async () => ({ code: 127, output: '' }), browser: { open: async () => ({ unavailable: 'none' }) } });
    expect(probed.cachedEnvs?.map((env) => env.projectId)).toEqual(['project-1']);

    // Editing the script the command names builds the tools again, and the workspace command runs with them.
    await step(commit(project.repo, { 'tools.sh': script.replace('tool-ran', 'new-tool-ran') }), first);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\nnew-tool-ran\n');
  } finally {
    execFileSync('chmod', ['-R', 'u+w', project.root]); // the cached tools are read-only
    project.cleanup();
  }
});
