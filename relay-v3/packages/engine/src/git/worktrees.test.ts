import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { commit, read, sh, tempRepo, testWorktrees } from './fixture';
import type { Leased } from '../pipeline/containment';
import { runInstall, WorktreeSetupError } from './worktree-setup';
import { AGENT_WORK_ROOT, type SandboxHostState } from '../sandbox/launch';
import { handOverWorktree, placeWorktrees, Worktrees } from './worktrees';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A project database with one open run, the build recipe saved as `recipe`, and its worktrees service. */
function setup(recipe?: Record<string, unknown>) {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  if (recipe) conn.prepare("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('recipe:build', 'Build recipe', ?, 1)").run(JSON.stringify(recipe));
  return { conn, runId, worktrees: testWorktrees(conn, repo.root, repo.repo) };
}

/** Commits an npm workspace (root lockfile and a nested one) and installs its `node_modules` in the repository. */
function npmProject(): void {
  commit(repo.repo, {
    '.gitignore': 'node_modules\n', 'package.json': '{}', 'package-lock.json': '{"v":1}', 'packages/ws/package.json': '{}',
    'app/package.json': '{}', 'app/package-lock.json': '{"v":2}',
  });
  for (const [dir, file] of [['node_modules/dep', 'index.js'], ['app/node_modules/inner', 'index.js'], ['packages/ws/node_modules/own', 'index.js']]) {
    mkdirSync(join(repo.repo, dir!), { recursive: true });
    writeFileSync(join(repo.repo, dir!, file!), 'module.exports = 1;');
  }
  mkdirSync(join(repo.repo, 'node_modules/@x'));
  symlinkSync('../../packages/ws', join(repo.repo, 'node_modules/@x/ws'));
  writeFileSync(join(repo.repo, 'config.json'), '{"local":true}');
}

/** Puts a fake `npm` first on PATH that logs each call's folder and arguments to `npm.log` in `dir`; returns the log path and an undo. */
function fakeNpm(dir: string): { log: string; restore: () => void } {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'npm.log');
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "$(basename "$PWD") $*" >> '${log}'\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before ?? ''}`;
  return { log, restore: () => void (process.env.PATH = before) };
}

// The first two install commands are verbatim from the live v2 project's build recipe.
const SKIPPED = [
  'env -u NODE_ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --include=dev --no-audit --no-fund',
  'cd app && env -u NODE_ENV npm ci --include=dev --no-audit --no-fund',
  '(cd app && npm install)', 'FOO=1 npm i',
];

test('a build worktree gets node_modules hard-linked where lockfiles match, copies and links its recipe paths, and skips only plain installs', async () => {
  npmProject();
  writeFileSync(join(repo.repo, 'local.env'), 'SECRET=1');
  const npm = fakeNpm(repo.root);
  const install = [...SKIPPED, 'cd app && npm ci && npm run build'];
  const { worktrees, runId } = setup({ install, link: ['node_modules', 'config.json'], copy: ['local.env'] });

  const build = await worktrees.createBuild(runId, 'relay/s1').finally(npm.restore);

  expect(read(repo.root, 'npm.log')).toBe('app ci\napp run build\n');
  expect(lstatSync(join(build.path, 'local.env')).isFile()).toBe(true);
  expect(statSync(join(build.path, 'local.env')).ino).not.toBe(statSync(join(repo.repo, 'local.env')).ino);
  expect(read(build.path, 'local.env')).toBe('SECRET=1');

  expect(build.state).toBe('ready');
  for (const file of ['node_modules/dep/index.js', 'app/node_modules/inner/index.js', 'packages/ws/node_modules/own/index.js']) {
    expect(lstatSync(join(build.path, file)).isFile()).toBe(true);
    expect(read(build.path, file)).toBe('module.exports = 1;');
  }
  expect(lstatSync(join(build.path, 'node_modules')).isSymbolicLink()).toBe(false);
  expect(readlinkSync(join(build.path, 'node_modules/@x/ws'))).toBe('../../packages/ws');
  expect(read(join(build.path, 'node_modules/@x/ws'), 'package.json')).toBe('{}');
  expect(readlinkSync(join(build.path, 'config.json'))).toBe(join(repo.repo, 'config.json'));
});

test('a recipe path outside the worktree fails the setup', async () => {
  const { worktrees, runId } = setup({ copy: ['../outside'] });

  await expect(worktrees.createBuild(runId, 'relay/s1')).rejects.toMatchObject({ command: 'copy ../outside' });
});

test('install commands run with NODE_ENV unset when a lockfile differs or the repository has no node_modules', async () => {
  npmProject();
  writeFileSync(join(repo.repo, 'app/package-lock.json'), '{"v":3}');
  const install = 'printf %s "${NODE_ENV-unset}" > installed.txt';
  const { worktrees, runId } = setup({ install: [install] });
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const stale = await worktrees.createBuild(runId, 'relay/stale');
    expect(read(stale.path, 'installed.txt')).toBe('unset');
    expect(existsSync(join(stale.path, 'app/node_modules'))).toBe(false);
    expect(existsSync(join(stale.path, 'node_modules/dep/index.js'))).toBe(true);

    sh(repo.repo, 'checkout', '--quiet', 'app/package-lock.json');
    const fresh = await worktrees.createBuild(runId, 'relay/fresh');
    expect(read(fresh.path, 'installed.txt')).toBe('unset'); // A custom (non package-manager) command always runs.

    for (const dir of ['node_modules', 'app/node_modules', 'packages/ws/node_modules']) sh(repo.repo, 'clean', '-fdxq', '--', dir);
    const bare = await worktrees.createBuild(runId, 'relay/bare');
    expect(read(bare.path, 'installed.txt')).toBe('unset');
    expect(existsSync(join(bare.path, 'node_modules'))).toBe(false);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});

test('a failed install removes the worktree, its branch and its row, and throws WorktreeSetupError with the output tail', async () => {
  const { worktrees, runId, conn } = setup({ install: ['echo boom; exit 3'] });

  const failure = await worktrees.createBuild(runId, 'relay/s1').catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(WorktreeSetupError);
  expect(failure).toMatchObject({ command: 'echo boom; exit 3', outputTail: 'boom\n' });
  const row = conn.prepare('SELECT path, state, removed_at IS NOT NULL AS removed FROM worktrees').all() as { path: string }[];
  expect(row).toMatchObject([{ state: 'removed', removed: 1 }]);
  expect(existsSync(row[0]!.path)).toBe(false);
  expect(sh(repo.repo, 'branch', '--list', 'relay/*')).toBe('');
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

test('resetTo removes untracked files but keeps ignored dependencies', async () => {
  npmProject();
  const { worktrees, runId } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');
  writeFileSync(join(build.path, 'scratch.txt'), 'junk');

  await worktrees.resetTo(build);

  expect(read(build.path, 'scratch.txt')).toBeNull();
  expect(read(build.path, 'node_modules/dep/index.js')).toBe('module.exports = 1;');
});

test('recover deletes build and look folders no live row owns, and leaves live worktrees alone', async () => {
  const { worktrees, runId } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');
  const orphans = [join(repo.root, 'worktrees/build/gone'), join(repo.root, 'worktrees/look/gone')];
  for (const orphan of orphans) mkdirSync(orphan, { recursive: true });

  await worktrees.recover();

  expect(orphans.map(existsSync)).toEqual([false, false]);
  expect(read(build.path, 'shared.txt')).toBe('one\ntwo\nthree\n');
  expect(worktrees.buildFor(runId)).toMatchObject({ id: build.id, state: 'ready' });
});

test('a recipe install runs under a test lease, contained by its budget, and a hung one is stopped at its timeout', async () => {
  vi.stubEnv('RELAY_CPU_BUDGET', undefined);
  const events: string[] = [];
  const lease: Leased = (work) => {
    events.push('acquired');
    return work({ leaseId: 'test:1', budget: { cpuCores: 2, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' }, waitMs: 3 })
      .finally(() => events.push('released'));
  };
  const { conn, runId } = setup({ install: ['printf %s "$RELAY_CPU_BUDGET/$CARGO_BUILD_JOBS" > installed.txt'] });
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: join(repo.root, 'worktrees') }, () => 1, { lease });
  try {
    const build = await worktrees.createBuild(runId, 'relay/leased');
    expect(read(build.path, 'installed.txt')).toBe('2/2');
    expect(events).toEqual(['acquired', 'released']);

    const hung = await runInstall(build.path, 'sleep 30', { lease, timeoutMs: 100 }).catch((error: unknown) => error);
    expect(hung).toBeInstanceOf(WorktreeSetupError);
    expect((hung as WorktreeSetupError).outputTail).toMatch(/timed out/);
    expect(events).toEqual(['acquired', 'released', 'acquired', 'released']);
  } finally {
    vi.unstubAllEnvs();
  }
});

test('an install whose lease is refused fails the setup without running', async () => {
  const refused: Leased = () => Promise.reject(new Error('Could not acquire test lease (memory)'));
  const { conn, runId } = setup({ install: ['touch ran.txt'] });
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: join(repo.root, 'worktrees') }, () => 1, { lease: refused });
  const failure = await worktrees.createBuild(runId, 'relay/refused').catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(WorktreeSetupError);
  expect(failure).toMatchObject({ command: 'touch ran.txt', outputTail: 'Could not acquire test lease (memory)' });
  expect(sh(repo.repo, 'branch', '--list', 'relay/*')).toBe('');
});

const sandboxHost = (mode: 'os-full' | 'os-landlock', optionB: boolean): SandboxHostState => ({
  status: { mode, landlockAbi: 4, unrestrictedExecute: true, reasons: [] }, helper: '/usr/local/bin/relay-sandbox', optionB, agentWorkRoot: '/srv/agent-work', agentGid: 1001,
});

test('build worktrees go under AGENT_WORK_ROOT/<project> only when Option B is active; the other root is the inactive one', () => {
  expect(placeWorktrees('/data/p1', 'p1', sandboxHost('os-full', true))).toEqual({ worktreeRoot: '/srv/agent-work/p1/worktrees', agentShared: true, inactiveRoot: '/data/p1/worktrees' });
  for (const host of [sandboxHost('os-full', false), sandboxHost('os-landlock', true), null]) {
    expect(placeWorktrees('/data/p1', 'p1', host)).toMatchObject({ worktreeRoot: '/data/p1/worktrees', agentShared: false });
  }
  expect(placeWorktrees('/data/p1', 'p1', null).inactiveRoot).toBe(join(AGENT_WORK_ROOT, 'p1', 'worktrees'));
});

test('an Option B build worktree is handed over group-writable, except a hard-linked node_modules\' read-only files', async () => {
  commit(repo.repo, { 'src/a.ts': 'a' });
  const { conn, runId } = setup();
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: join(repo.root, 'agent') }, () => 1, {}, { agentShared: true });
  const build = await worktrees.createBuild(runId, 'relay/handed');
  expect(statSync(join(build.path, 'src')).mode & 0o070).toBe(0o070);
  expect(statSync(join(build.path, 'src/a.ts')).mode & 0o060).toBe(0o060);
  // a linked dependency's read-only file keeps its mode (its inode is the repository's)
  const linked = join(build.path, 'node_modules/dep/index.js');
  mkdirSync(join(build.path, 'node_modules/dep'), { recursive: true });
  writeFileSync(linked, 'x');
  chmodSync(linked, 0o444);
  await handOverWorktree(build.path);
  expect(statSync(linked).mode & 0o777).toBe(0o444);
  expect(statSync(join(build.path, 'node_modules/dep')).mode & 0o070).toBe(0o070);
});

test('handOverWorktree never follows symlinks into read-only node_modules inodes or outside folders', async () => {
  commit(repo.repo, { 'src/a.ts': 'a' });
  const { conn, runId } = setup();
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: join(repo.root, 'agent') }, () => 1, {}, { agentShared: false });
  const build = await worktrees.createBuild(runId, 'relay/symlinks');
  // a .bin symlink pointing at a 0444 hard-linked dependency file
  const binTarget = join(build.path, 'node_modules/typescript/bin/tsc');
  mkdirSync(join(build.path, 'node_modules/typescript/bin'), { recursive: true });
  mkdirSync(join(build.path, 'node_modules/.bin'), { recursive: true });
  writeFileSync(binTarget, '#!/usr/bin/env node\n');
  chmodSync(binTarget, 0o444);
  symlinkSync('../typescript/bin/tsc', join(build.path, 'node_modules/.bin/tsc'));
  // symlinks pointing at a private outside folder and a private file inside it
  const outsideDir = join(repo.root, 'private-relay-home');
  const outsideFile = join(outsideDir, 'secret.db');
  mkdirSync(outsideDir, { mode: 0o700 });
  writeFileSync(outsideFile, 'secret', { mode: 0o600 });
  chmodSync(outsideDir, 0o700);
  chmodSync(outsideFile, 0o600);
  symlinkSync(outsideDir, join(build.path, 'escape-dir'));
  symlinkSync(outsideFile, join(build.path, 'escape-file'));

  await handOverWorktree(build.path);

  expect(statSync(binTarget).mode & 0o777).toBe(0o444);
  expect(statSync(outsideDir).mode & 0o777).toBe(0o700);
  expect(statSync(outsideFile).mode & 0o777).toBe(0o600);
  // normal worktree files and folders still become group-writable
  expect(statSync(join(build.path, 'src')).mode & 0o070).toBe(0o070);
  expect(statSync(join(build.path, 'src/a.ts')).mode & 0o060).toBe(0o060);
});

test('recovery warns of worktrees left under the inactive root and never deletes them', async () => {
  const { conn } = setup();
  const inactive = join(repo.root, 'inactive');
  mkdirSync(join(inactive, 'build', 'old-1'), { recursive: true });
  const warnings: string[] = [];
  const worktrees = new Worktrees(conn, { repoDir: repo.repo, mainBranch: 'main', worktreeRoot: join(repo.root, 'worktrees') }, () => 1, {}, { agentShared: false, inactiveRoot: inactive }, (message) => warnings.push(message));
  await worktrees.recover();
  expect(warnings).toEqual([expect.stringContaining(`1 stale build worktree(s) under the inactive root ${join(inactive, 'build')}`)]);
  expect(existsSync(join(inactive, 'build', 'old-1'))).toBe(true);
});
