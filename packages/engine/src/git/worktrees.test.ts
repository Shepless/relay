import { rm } from 'node:fs/promises';
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addSlice, testProject, workflow } from '../pipeline/fixture';
import { RuntimeStore } from '../pipeline/runtime';
import { commit, read, sh, tempRepo, testWorktrees } from './fixture';
import type { Leased } from '../pipeline/containment';
import { runInstall, WorktreeSetupError } from '../execution/workspace-setup';
import { createBundle, JOB_REF } from './bundle';
import { changedPaths } from './git';
import { Worktrees } from './worktrees';

// The real `rm`, watched: an ENOTEMPTY race with an exiting process cannot be staged deterministically.
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm) };
});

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

const lockOf = (name: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ packages: { '': {}, [`node_modules/${name}`]: { version: '1.0.0', resolved: `https://r/${name}-1.0.0.tgz` }, ...extra } });
const ROOT_LOCK = lockOf('dep');
const APP_LOCK = lockOf('inner');

/** Commits an npm workspace (root lockfile and a nested one) and installs its `node_modules` (with npm's hidden lockfile) in the repository. */
function npmProject(): void {
  commit(repo.repo, {
    '.gitignore': 'node_modules\n', 'package.json': '{}', 'package-lock.json': ROOT_LOCK, 'packages/ws/package.json': '{}',
    'app/package.json': '{}', 'app/package-lock.json': APP_LOCK,
  });
  for (const [dir, file] of [['node_modules/dep', 'index.js'], ['app/node_modules/inner', 'index.js'], ['packages/ws/node_modules/own', 'index.js']]) {
    mkdirSync(join(repo.repo, dir!), { recursive: true });
    writeFileSync(join(repo.repo, dir!, file!), 'module.exports = 1;');
  }
  writeFileSync(join(repo.repo, 'node_modules/.package-lock.json'), ROOT_LOCK);
  writeFileSync(join(repo.repo, 'app/node_modules/.package-lock.json'), APP_LOCK);
  mkdirSync(join(repo.repo, 'node_modules/@x'));
  symlinkSync('../../packages/ws', join(repo.repo, 'node_modules/@x/ws'));
  writeFileSync(join(repo.repo, 'config.json'), '{"local":true}');
}

/** Puts a fake package manager `tool` first on PATH that logs each call's folder and arguments to `<tool>.log` in `dir`; returns the log path and an undo. */
function fakeNpm(dir: string, tool = 'npm'): { log: string; restore: () => void } {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, `${tool}.log`);
  writeFileSync(join(bin, tool), `#!/bin/sh\necho "$(basename "$PWD") $*" >> '${log}'\n`);
  chmodSync(join(bin, tool), 0o755);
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

test('a Bun project with matching bun.lock and bun.lockb gets node_modules linked and skips only plain bun installs', async () => {
  commit(repo.repo, { '.gitignore': 'node_modules\n', 'package.json': '{}', 'bun.lock': '{"v":1}', 'app/package.json': '{}', 'app/bun.lockb': 'b1' });
  for (const dir of ['node_modules/dep', 'app/node_modules/inner']) {
    mkdirSync(join(repo.repo, dir), { recursive: true });
    writeFileSync(join(repo.repo, dir, 'index.js'), 'module.exports = 1;');
  }
  const bun = fakeNpm(repo.root, 'bun');
  const { worktrees, runId } = setup({ install: ['bun install', 'cd app && bun i --frozen-lockfile', 'cd app && bun install && bun run build'] });

  const build = await worktrees.createBuild(runId, 'relay/s1').finally(bun.restore);

  expect(read(repo.root, 'bun.log')).toBe('app install\napp run build\n');
  for (const file of ['node_modules/dep/index.js', 'app/node_modules/inner/index.js']) expect(read(build.path, file)).toBe('module.exports = 1;');
});

test('a recipe path outside the worktree fails the setup', async () => {
  const { worktrees, runId } = setup({ copy: ['../outside'] });

  await expect(worktrees.createBuild(runId, 'relay/s1')).rejects.toMatchObject({ command: 'copy ../outside' });
});

test('install commands run with NODE_ENV unset when a lockfile differs or the repository has no node_modules', async () => {
  npmProject();
  writeFileSync(join(repo.repo, 'app/package-lock.json'), lockOf('inner', { 'node_modules/more': { version: '2.0.0' } }));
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

test('a merged lockfile change, or dev dependencies left out of node_modules, makes the install run instead of a link', async () => {
  npmProject();
  const optional = { 'node_modules/fsevents': { version: '2.0.0', optional: true } };
  const merged = lockOf('dep', { 'node_modules/new': { version: '2.0.0', resolved: 'https://r/new-2.0.0.tgz' }, ...optional });
  commit(repo.repo, { 'package-lock.json': merged }); // main moved: the repository's lockfile and the worktree's are identical
  const { worktrees, runId } = setup({ install: ['npm ci'] });
  const npm = fakeNpm(repo.root);
  const installs = (): number => (read(repo.root, 'npm.log') ?? '').split('\n').filter(Boolean).length;
  try {
    await worktrees.createBuild(runId, 'relay/stale');
    expect(installs()).toBe(1);

    // Installed up to date except for dev dependencies (a production install): still not enough.
    const dev = { 'node_modules/tool': { version: '3.0.0', resolved: 'https://r/tool-3.0.0.tgz', dev: true } };
    commit(repo.repo, { 'package-lock.json': lockOf('dep', { ...dev, ...optional }) });
    writeFileSync(join(repo.repo, 'node_modules/.package-lock.json'), lockOf('dep'));
    await worktrees.createBuild(runId, 'relay/prod');
    expect(installs()).toBe(2);

    // Everything the lockfile needs is installed (the platform-specific optional package is not): linked, no install.
    writeFileSync(join(repo.repo, 'node_modules/.package-lock.json'), lockOf('dep', dev));
    const fresh = await worktrees.createBuild(runId, 'relay/fresh');
    expect(installs()).toBe(2);
    expect(read(fresh.path, 'node_modules/dep/index.js')).toBe('module.exports = 1;');

    // No hidden lockfile at all (installed by something other than npm, or by an old npm): cannot be trusted.
    rmSync(join(repo.repo, 'node_modules/.package-lock.json'), { force: true });
    await worktrees.createBuild(runId, 'relay/unknown');
    expect(installs()).toBe(3);
  } finally {
    npm.restore();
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

test('createReplay makes a detached worktree at the commit with no branch, refuses a missing commit, and removeForRun deletes it', async () => {
  const { worktrees, runId } = setup();
  const first = sh(repo.repo, 'rev-parse', 'HEAD');
  commit(repo.repo, { 'shared.txt': 'changed\n' });
  const branches = sh(repo.repo, 'for-each-ref', 'refs/heads');

  const replay = await worktrees.createReplay(runId, first, { install: false });

  expect(replay).toMatchObject({ branch: null, baseCommit: first, state: 'ready' });
  expect(read(replay.path, 'shared.txt')).toBe('one\ntwo\nthree\n');
  expect(sh(replay.path, 'rev-parse', 'HEAD')).toBe(first);
  expect(sh(repo.repo, 'for-each-ref', 'refs/heads')).toBe(branches);
  await expect(worktrees.createReplay(runId, 'f'.repeat(40), { install: false })).rejects.toThrow('does not exist');
  expect(worktrees.buildFor(runId)).toMatchObject({ id: replay.id });

  await worktrees.removeForRun(runId);

  expect(existsSync(replay.path)).toBe(false);
  expect(worktrees.buildFor(runId)).toBeUndefined();
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  expect(sh(repo.repo, 'for-each-ref', 'refs/heads')).toBe(branches);
});

test('removeForRun deletes the run\'s pre-resolve and untested refs, succeeds when absent, and leaves other runs\' refs', async () => {
  const { worktrees, runId } = setup();
  const head = sh(repo.repo, 'rev-parse', 'HEAD');
  const refs = (id: string) => [`refs/relay/pre-resolve/${id}`, `refs/relay/pre-resolve-base/${id}`, `refs/relay/untested/${id}`];
  const listed = () => sh(repo.repo, 'for-each-ref', '--format=%(refname)', 'refs/relay');

  await worktrees.removeForRun(runId);
  for (const ref of [...refs(runId), ...refs('other')]) sh(repo.repo, 'update-ref', ref, head);

  await worktrees.removeForRun(runId);

  expect(listed().split('\n')).toEqual(refs('other').sort());
  await worktrees.removeForRun(runId);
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

test('recover removes detached build worktrees a crash left (a release\'s clean tree), keeping branch builds', async () => {
  const { conn, worktrees, runId } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');
  const clean = await worktrees.createReplay(null, sh(repo.repo, 'rev-parse', 'HEAD'), { install: false });

  await worktrees.recover();

  expect([existsSync(clean.path), conn.prepare('SELECT state FROM worktrees WHERE id = ?').get(clean.id)]).toEqual([false, { state: 'removed' }]);
  expect(worktrees.buildFor(runId)).toMatchObject({ id: build.id, state: 'ready' });
});

test('parallel slices of one milestone share the one milestone worktree being made, not clearing each other\'s', async () => {
  const { worktrees } = setup();
  const base = sh(repo.repo, 'rev-parse', 'main');
  const made = await Promise.all([1, 2, 3].map(() => worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base)));
  expect(made.map((each) => each.state)).toEqual(['ready', 'ready', 'ready']);
  expect(new Set(made.map((each) => each.path)).size).toBe(1);
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(2);
  // Once settled, nothing stays in flight: a lost folder is made again.
  rmSync(made[0]!.path, { recursive: true });
  expect(existsSync((await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base)).path)).toBe(true);
});

test('a milestone worktree is made on its branch, survives recover, is revived when its folder is lost, and is removed with its branch', async () => {
  const { conn, worktrees } = setup();
  const base = sh(repo.repo, 'rev-parse', 'main');
  const made = await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base);
  expect(made).toMatchObject({ id: 'milestone-m1', runId: null, kind: 'build', branch: 'relay/milestone-m1', state: 'ready' });
  expect(made.path).toBe(join(repo.root, 'worktrees', 'build', 'milestone-m1'));
  expect(await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base)).toEqual(made);

  const landed = commit(made.path, { 'milestone.txt': 'work' });
  await worktrees.recover();
  expect(existsSync(made.path)).toBe(true);

  rmSync(made.path, { recursive: true });
  const revived = await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base);
  expect(sh(revived.path, 'rev-parse', 'HEAD')).toBe(landed);

  await worktrees.removeMilestoneWorktree('m1');
  await worktrees.removeMilestoneWorktree('m1');
  expect(existsSync(made.path)).toBe(false);
  expect(sh(repo.repo, 'branch', '--list', 'relay/milestone-*')).toBe('');
  expect(conn.prepare("SELECT state FROM worktrees WHERE id = 'milestone-m1'").get()).toEqual({ state: 'removed' });

  expect((await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base)).state).toBe('ready');
});

test('a new milestone worktree has its dependencies set up; a failed setup drops the folder but keeps the branch', async () => {
  npmProject();
  const { conn, worktrees } = setup();
  const base = sh(repo.repo, 'rev-parse', 'main');
  const made = await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', base);
  expect(read(made.path, 'node_modules/dep/index.js')).toBe('module.exports = 1;');

  conn.prepare("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('recipe:build', 'Build recipe', ?, 1)").run(JSON.stringify({ install: ['exit 3'] }));
  await expect(worktrees.ensureMilestoneWorktree('m2', 'relay/milestone-m2', base)).rejects.toThrow(WorktreeSetupError);
  expect(existsSync(join(repo.root, 'worktrees/build/milestone-m2'))).toBe(false);
  expect(sh(repo.repo, 'rev-parse', 'relay/milestone-m2')).toBe(base);
  expect(conn.prepare("SELECT state FROM worktrees WHERE id = 'milestone-m2'").get()).toEqual({ state: 'removed' });
});

test('recover drops a milestone worktree a crash left in creating, but keeps its branch and commits', async () => {
  const { conn, worktrees } = setup();
  const made = await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', sh(repo.repo, 'rev-parse', 'main'));
  const landed = commit(made.path, { 'milestone.txt': 'work' });
  conn.prepare("UPDATE worktrees SET state = 'creating' WHERE id = 'milestone-m1'").run();

  await worktrees.recover();

  expect(existsSync(made.path)).toBe(false);
  expect(sh(repo.repo, 'rev-parse', 'relay/milestone-m1')).toBe(landed);
  expect(conn.prepare("SELECT state FROM worktrees WHERE id = 'milestone-m1'").get()).toEqual({ state: 'removed' });
});

test('recover puts a ready milestone worktree an interrupted landing left detached back on its branch', async () => {
  const { worktrees } = setup();
  const made = await worktrees.ensureMilestoneWorktree('m1', 'relay/milestone-m1', sh(repo.repo, 'rev-parse', 'main'));
  const landed = commit(made.path, { 'milestone.txt': 'work' });
  sh(made.path, 'checkout', '--quiet', '--detach');
  commit(made.path, { 'rebased.txt': 'half' }); // an unfinished rebase's detached commit

  await worktrees.recover();

  expect(sh(made.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/relay/milestone-m1');
  expect(sh(repo.repo, 'rev-parse', 'relay/milestone-m1')).toBe(landed);
  expect(existsSync(join(made.path, 'rebased.txt'))).toBe(false);
});

test('changedPaths reports both the old and the new path of a rename, so a diff-scoped check never loses the source folder', async () => {
  const base = commit(repo.repo, { 'game/a.ts': 'export const a = "a body long enough for git to see a rename";\n'.repeat(5) });
  mkdirSync(join(repo.repo, 'web'));
  sh(repo.repo, 'mv', 'game/a.ts', 'web/a.ts');
  const head = commit(repo.repo, {}, 'rename');

  expect((await changedPaths(repo.repo, base, head)).sort()).toEqual(['game/a.ts', 'web/a.ts']);
  expect((await changedPaths(repo.repo, base)).sort()).toEqual(['game/a.ts', 'web/a.ts']);
});

// Git fails with "failed to read .git/worktrees/<id>/commondir" when worktrees are added to one repository at once.
test('many worktrees added to one repository at once all succeed, over and over', async () => {
  const { worktrees } = setup();
  const head = sh(repo.repo, 'rev-parse', 'main');
  for (let round = 0; round < 5; round += 1) {
    const reserved = Array.from({ length: 8 }, () => worktrees.reserve({ kind: 'look', runId: null, branch: null }, head));
    const added = await Promise.all(reserved.map((each) => worktrees.add(each, 'busy')));
    expect(added.every((each) => existsSync(join(each.path, '.git')))).toBe(true);
    await Promise.all(added.map((each) => worktrees.remove(each)));
  }
}, 15_000);

test('an add that git refuses does not block the next add', async () => {
  const { worktrees } = setup();
  const head = sh(repo.repo, 'rev-parse', 'main');
  const taken = worktrees.reserve({ kind: 'look', runId: null, branch: null }, head);
  mkdirSync(taken.path, { recursive: true });
  writeFileSync(join(taken.path, 'occupied.txt'), 'x');
  const next = worktrees.reserve({ kind: 'look', runId: null, branch: null }, head);

  const [refused, made] = await Promise.allSettled([worktrees.add(taken, 'busy'), worktrees.add(next, 'busy')]);

  expect(refused.status).toBe('rejected');
  expect(made.status).toBe('fulfilled');
});

test('removing a worktree has its folder delete retry a directory a stopping process is still writing in', async () => {
  const { worktrees, runId } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');

  await worktrees.remove(build);

  expect(rm).toHaveBeenCalledWith(build.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  expect(existsSync(build.path)).toBe(false);
});

test('a deferred setup survives a restart, stays owed when it fails, and runs once before local use', async () => {
  npmProject();
  const npm = fakeNpm(repo.root);
  const { conn, runId, worktrees } = setup({ install: ['npm run build'] });
  const build = await worktrees.createBuild(runId, 'relay/s1', undefined, { deferSetup: true });
  expect([build.state, existsSync(join(build.path, 'node_modules')), read(repo.root, 'npm.log')]).toEqual(['ready', false, null]);

  const restarted = testWorktrees(conn, repo.root, repo.repo);
  await restarted.recover();
  await expect(restarted.setUpIfPending(build, { signal: AbortSignal.abort(new Error('stopped')) })).rejects.toThrow('stopped');
  await Promise.all([restarted.setUpIfPending(build), restarted.setUpIfPending(build)]).finally(npm.restore);
  await testWorktrees(conn, repo.root, repo.repo).setUpIfPending(build);

  expect(read(build.path, 'node_modules/dep/index.js')).toBe('module.exports = 1;');
  expect(read(repo.root, 'npm.log')).toBe(`${build.id} run build\n`);
});

test('adopted work that changes a dependency file leaves the setup owed again, also when its landing was cut off', async () => {
  const { conn, runId, worktrees } = setup({ install: ['echo ran >> ../../installs.log'] });
  const build = await worktrees.createBuild(runId, 'relay/s1');
  const installs = () => read(join(build.path, '../..'), 'installs.log')?.split('\n').filter(Boolean).length;
  const lock = join(repo.repo, '.git/refs/heads/relay/s1.lock');
  let inputCommit = build.baseCommit;
  const returned = async (jobId: string, files: Record<string, string>) => {
    const tip = commit(repo.repo, files);
    const file = join(repo.root, `${jobId}.bundle`);
    await createBundle(repo.repo, { file, ref: JOB_REF(jobId), tip, base: inputCommit });
    const work = { file, jobId, inputCommit, tip };
    inputCommit = tip;
    return work;
  };

  await worktrees.adopt(build, await returned('job-1', { 'src.txt': 'work' }));
  await worktrees.setUpIfPending(build);
  expect(installs()).toBe(1);
  await worktrees.adopt(build, await returned('job-2', { 'app/package-lock.json': APP_LOCK }));
  await worktrees.setUpIfPending(build);
  await worktrees.setUpIfPending(build);
  expect(installs()).toBe(2);

  const cutOff = await returned('job-3', { 'requirements/dev.txt': 'pytest' });
  writeFileSync(lock, '');
  await expect(worktrees.adopt(build, cutOff)).rejects.toThrow(/lock/);
  const restarted = testWorktrees(conn, repo.root, repo.repo);
  await restarted.recover();
  await restarted.setUpIfPending(build);
  expect([sh(build.path, 'rev-parse', 'HEAD'), installs()]).toEqual([cutOff.tip, 3]);
});

test('an adoption cut off between the files and the branch is finished on restart, never committed as a reversal', async () => {
  const { conn, runId, worktrees } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');
  const inputCommit = build.baseCommit;
  const tip = commit(repo.repo, { 'returned.txt': 'work' }); // what the worker sent back
  const file = join(repo.root, 'returned.bundle');
  await createBundle(repo.repo, { file, ref: JOB_REF('job-1'), tip, base: inputCommit });
  const work = { file, jobId: 'job-1', inputCommit, tip };
  const lock = join(repo.repo, '.git/refs/heads/relay/s1.lock'); // the branch cannot move, as if the engine died there
  const cutOff = async () => {
    writeFileSync(lock, '');
    await expect(worktrees.adopt(build, work)).rejects.toThrow(/lock/);
    expect([sh(build.path, 'rev-parse', 'HEAD'), read(build.path, 'returned.txt')]).toEqual([inputCommit, 'work']);
  };
  const landed = () => [sh(build.path, 'rev-parse', 'HEAD'), sh(build.path, 'status', '--porcelain'), sh(repo.repo, 'for-each-ref', 'refs/relay')];

  await cutOff();
  await testWorktrees(conn, repo.root, repo.repo).recover();
  expect(landed()).toEqual([tip, '', '']);
  expect(await worktrees.changedFiles(build)).toEqual(['returned.txt']);
  await worktrees.adopt(build, work); // the caller never heard it landed, and asks again
  expect(landed()).toEqual([tip, '', '']);

  // without a restart, it is finished before the next turn; a commit refuses it rather than overwrite what was edited since
  sh(build.path, 'reset', '--hard', '--quiet', inputCommit);
  await cutOff();
  writeFileSync(join(build.path, 'returned.txt'), 'local edit');
  await expect(worktrees.commitPending(build, 'after')).rejects.toThrow(/half landed/);
  expect([sh(build.path, 'rev-parse', 'HEAD'), read(build.path, 'returned.txt')]).toEqual([inputCommit, 'local edit']);
  await Promise.all([worktrees.setUpIfPending(build), worktrees.setUpIfPending(build)]);
  expect(landed()).toEqual([tip, '', '']);
  writeFileSync(join(build.path, 'returned.txt'), 'local edit');
  await worktrees.commitPending(build, 'after');
  expect([sh(build.path, 'rev-parse', 'HEAD^'), sh(build.path, 'show', 'HEAD:returned.txt')]).toEqual([tip, 'local edit']);

  // a job that moved HEAD off the recorded branch is refused even when the checkout is clean
  sh(build.path, 'checkout', '--quiet', '--detach');
  await expect(worktrees.commitPending(build, 'redirected')).rejects.toThrow(/no longer on its branch/);
  sh(build.path, 'checkout', '--quiet', build.branch!);
  // ... and so is one that turned its own branch ref into a link to main, which a host commit would follow
  const own = sh(build.path, 'rev-parse', 'HEAD');
  sh(build.path, 'symbolic-ref', `refs/heads/${build.branch!}`, 'refs/heads/main');
  await expect(worktrees.commitPending(build, 'redirected')).rejects.toThrow(/no longer on its branch/);
  sh(build.path, 'update-ref', '--no-deref', `refs/heads/${build.branch!}`, own);

  // a run that is over takes its unfinished result with it
  sh(build.path, 'reset', '--hard', '--quiet', inputCommit);
  await cutOff();
  rmSync(lock);
  await worktrees.removeForRun(runId);
  expect(sh(repo.repo, 'for-each-ref', 'refs/relay/adopt')).toBe('');
});

function pairChat(conn: ReturnType<typeof setup>['conn'], id: string): void {
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES (?, 'Pair', 'claude', 'open', 1, 1)").run(id);
}

test('a pairing workspace is made on its own branch, and putting back, replanning or closing a run only detaches it', async () => {
  const { conn, runId, worktrees } = setup();
  pairChat(conn, 'c1');
  const pair = await worktrees.createPair('c1', { sliceId: 's1' });
  writeFileSync(join(pair.path, 'mine.txt'), 'hours of work');
  expect(pair).toMatchObject({ id: 'pair-c1', branch: 'pair/c1', runId: null });
  expect(sh(pair.path, 'branch', '--show-current')).toBe('pair/c1');
  expect(conn.prepare("SELECT slice_id AS sliceId FROM worktree_sessions WHERE session_id = 'c1'").get()).toEqual({ sliceId: 's1' });

  conn.prepare("UPDATE worktrees SET run_id = ? WHERE id = 'pair-c1'").run(runId); // a run took it over for review
  const build = await worktrees.createBuild(runId, 'relay/s1');
  await worktrees.removeForRun(runId);

  expect(existsSync(build.path)).toBe(false);
  expect(read(pair.path, 'mine.txt')).toBe('hours of work');
  expect(sh(repo.repo, 'branch', '--list', 'pair/c1')).not.toBe('');
  expect(worktrees.buildFor(runId)).toBeUndefined();
  expect(conn.prepare("SELECT run_id AS runId, removed_at AS removedAt FROM worktrees WHERE id = 'pair-c1'").get()).toEqual({ runId: null, removedAt: null });
});

test('recover keeps and reports a pairing folder with no record, but sweeps one that was discarded or closed', async () => {
  const { conn, worktrees } = setup();
  pairChat(conn, 'c1');
  pairChat(conn, 'c2');
  const [lost, discarded] = [await worktrees.createPair('c1'), await worktrees.createPair('c2')];
  conn.prepare('DELETE FROM worktrees WHERE id = ?').run(lost.id); // as after a restore of an older backup
  conn.prepare('DELETE FROM worktree_sessions WHERE session_id = ?').run('c1');
  const closed = join(repo.root, 'worktrees/build/pair-c3');
  mkdirSync(closed, { recursive: true });
  conn.prepare("INSERT INTO worktrees (id, kind, path, base_commit, state, created_at, removed_at) VALUES ('pair-c3', 'build', ?, 'abc', 'merged', 1, 2)").run(closed);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await worktrees.discardPair('c2');
  mkdirSync(discarded.path, { recursive: true }); // a folder left behind after the discard

  const kept = await worktrees.recover();

  expect(kept).toEqual([lost.path]);
  expect(warn).toHaveBeenCalledOnce();
  expect(existsSync(lost.path)).toBe(true);
  expect([discarded.path, closed].map(existsSync)).toEqual([false, false]);
  warn.mockRestore();
});

test('a pairing workspace can be made again after a crash left it half made, or after it was discarded', async () => {
  const { conn, worktrees } = setup();
  pairChat(conn, 'c1');
  const base = sh(repo.repo, 'rev-parse', 'HEAD');
  sh(repo.repo, 'branch', 'pair/c1'); // the crashed attempt had made its new branch
  conn.prepare("INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at) VALUES ('pair-c1', 'build', ?, 'pair/c1', ?, 'creating', 1)").run(join(repo.root, 'worktrees/build/pair-c1'), base);

  await worktrees.recover();

  expect(sh(repo.repo, 'branch', '--list', 'pair/c1')).toBe('');
  const retried = await worktrees.createPair('c1', { sliceId: 's1' });
  expect(sh(retried.path, 'branch', '--show-current')).toBe('pair/c1');
  await expect(worktrees.createPair('c1')).rejects.toThrow('already has a pairing workspace');

  await worktrees.discardPair('c1');
  const again = await worktrees.createPair('c1');
  expect(again).toMatchObject({ id: 'pair-c1', state: 'ready' });
  expect(conn.prepare("SELECT slice_id AS sliceId, discarded_at AS discardedAt FROM worktree_sessions WHERE session_id = 'c1'").get()).toEqual({ sliceId: null, discardedAt: null });
});
