import { accessOf } from '@relay-v3/contract';
import { realSandboxHost, type SandboxHost } from '@relay-v3/storage/sandbox';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { boxedLaunch, type JobBox } from '../sandbox/box';
import { boxTempRoot } from '../sandbox/job-box';
import { createWorkerBoxes } from './boxes';

// A Linux host that enforces a box, whatever this machine is (as in `box.test.ts`).
const ENFORCING: SandboxHost = { ...realSandboxHost, platform: 'linux', arch: 'x64', tmpdir: () => '/nonexistent-relay', systemBinary: () => '/usr/bin/perl', landlockAbi: () => 3 };
const launches = (box: JobBox) => () => boxedLaunch(box, { file: 'sh', args: ['-c', 'true'], env: { PATH: '/usr/bin:/bin' }, cwd: tree }, ENFORCING);

// Under the real Home so the worker's folder is inside what a box hides, as on a worker.
const base = realpathSync(mkdtempSync(join(homedir(), '.relay-worker-boxes-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const home = join(base, 'worker');
const run = join(home, 'jobs', 'runs', 'run-1');
const tree = join(run, 'tree');
const staging = join(home, 'environments', 'key-1');
// the run's checkout is a git repository of its own, as `prepareRunWorkspace` leaves it
for (const dir of [join(tree, '.git'), join(run, 'inputs'), join(home, 'tools'), staging]) mkdirSync(dir, { recursive: true });
writeFileSync(join(home, 'credential.json'), '{}');

const boxes = (enforces: boolean, log = vi.fn()) => ({
  log, ...createWorkerBoxes({ home, enforces: async () => enforces, programDir: '/relay-missing', hostEnv: {}, realHome: join(base, 'real-home'), log }),
});

test('a worker that cannot enforce a box, or a job that names no usable project, runs unboxed with a note saying why', async () => {
  const bare = boxes(false);
  expect(await bare.boxesFor('p1')(tree)).toEqual({ skipped: expect.stringContaining('cannot enforce') });
  expect(bare.log).toHaveBeenCalledWith(expect.stringContaining('Safety box off'));
  for (const project of [undefined, '../escape']) {
    expect(await boxes(true).boxesFor(project)(tree)).toEqual({ skipped: expect.stringContaining('did not name its project') });
  }
});

test('a worker that can enforce one boxes the job in its own checkout and hides the worker\'s pairing and the other runs', async () => {
  const made = await boxes(true).boxesFor('p1')(tree);
  expect(made.skipped).toBeUndefined();
  const check = made.command?.({ workDir: tree, root: tree });
  expect(check?.boxed).toBe(true);
  expect(accessOf(check!.policy, join(tree, 'node_modules', 'x'))).toBe('write');
  expect(accessOf(check!.policy, join(tree, '.git', 'HEAD'))).toBe('write');
  expect(accessOf(check!.policy, join(home, 'credential.json'))).toBe('none');
  expect(accessOf(check!.policy, join(home, 'jobs', 'runs', 'run-2', 'tree', 'a'))).toBe('none');
  expect(launches(check!)).not.toThrow();
  check!.release();
  // a tool setup script reads the checkout and writes only its tools folder
  const setup = made.command?.({ workDir: tree, root: tree, stagingDir: staging });
  expect(setup?.boxed).toBe(true);
  expect(accessOf(setup!.policy, join(staging, 'bin'))).toBe('write');
  expect(accessOf(setup!.policy, join(tree, '.git', 'HEAD'))).toBe('read');
  expect(launches(setup!)).not.toThrow();
  setup!.release();
  const step = (await made.step?.('claude'))?.({ command: 'claude', cwd: tree, sessionDirs: [] });
  expect(step?.boxed).toBe(true);
  expect(accessOf(step!.policy, join(run, 'inputs', 'brief.md'))).toBe('read');
  expect(accessOf(step!.policy, join(home, 'credential.json'))).toBe('none');
  expect(launches(step!)).not.toThrow();
  step!.release();
});

test('at start, the temp folders a killed worker left in each project\'s box are swept', () => {
  const root = boxTempRoot(join(home, 'projects', 'p2'));
  const left = join(root, 'job-1');
  mkdirSync(left, { recursive: true });
  mkdirSync(join(home, 'projects', 'p2'), { recursive: true });
  boxes(true).sweep();
  expect(existsSync(left)).toBe(false);
  expect(existsSync(root)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});
