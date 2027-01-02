import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { addSlice, testProject, workflow } from '../_helpers/pipeline';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { addOrigin, colleaguePush, commit, read, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { freshTargetBase } from '../../src/git/merge-queue';
import { runCommand } from '../../src/git/github';
import { SetupError } from '../../src/execution/setup-command';
import type { SetupConfig } from '@relay-v3/contract';
import { writeSetup } from '@relay-v3/storage';
import { createBundle, JOB_REF } from '../../src/git/bundle';
import { execFileSync } from 'node:child_process';
import { AdoptionRefusedError, adoptReturned } from '../../src/git/adopt';
import { listTree, readBlobs } from '../../src/git/blobs';
import { BundleRejectedError, unpackBundle } from '../../src/git/bundle';
import { backToBranch, currentBranch, gitStatus, gitTest, offlineGit, revParse, runGit, UntrustedGitDirError, withNoExtDiff } from '../../src/git/git';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A project database with one open run, the project's Setup saved as `saved`, and its worktrees service. */
function setup(saved?: Partial<SetupConfig>) {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  if (saved) conn.transaction(() => writeSetup(conn, saved));
  return { conn, runId, worktrees: testWorktrees(conn, repo.root, repo.repo) };
}

test('a failed setup removes the worktree, its branch and its row, and throws with the output tail', async () => {
  const { worktrees, runId, conn } = setup({ workspaceCommand: 'echo boom; exit 3' });

  const failure = await worktrees.createBuild(runId, 'relay/s1').catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(SetupError);
  expect(failure).toMatchObject({ code: 'workspace_setup_failed', reason: expect.stringContaining('boom') });
  const row = conn.prepare('SELECT path, state, removed_at IS NOT NULL AS removed FROM worktrees').all() as { path: string }[];
  expect(row).toMatchObject([{ state: 'removed', removed: 1 }]);
  expect(existsSync(row[0]!.path)).toBe(false);
  expect(sh(repo.repo, 'branch', '--list', 'relay/*')).toBe('');
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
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

test('recover deletes folders no live row owns and detached builds a crash left, and leaves live branch builds alone', async () => {
  const { conn, worktrees, runId } = setup();
  const build = await worktrees.createBuild(runId, 'relay/s1');
  const orphans = [join(repo.root, 'worktrees/build/gone'), join(repo.root, 'worktrees/look/gone')];
  for (const orphan of orphans) mkdirSync(orphan, { recursive: true });
  const clean = await worktrees.createReplay(null, sh(repo.repo, 'rev-parse', 'HEAD'), { install: false }); // a release's clean tree

  await worktrees.recover();

  expect(orphans.map(existsSync)).toEqual([false, false]);
  expect([existsSync(clean.path), conn.prepare('SELECT state FROM worktrees WHERE id = ?').get(clean.id)]).toEqual([false, { state: 'removed' }]);
  expect(read(build.path, 'shared.txt')).toBe('one\ntwo\nthree\n');
  expect(worktrees.buildFor(runId)).toMatchObject({ id: build.id, state: 'ready' });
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

// Real git against a bare origin: what a teammate pushed is the base for new work, and nothing local is ever lost.
test.each([
  ['an uncommitted file in the way keeps local main', async () => writeFileSync(join(repo.repo, 'theirs.txt'), 'mine'), 'dirty'],
  ['unpushed local commits are preserved', async () => void commit(repo.repo, { 'mine.txt': 'mine' }, 'local work'), 'local'],
])('new work base: %s', async (_name, prepare, expected) => {
  const { worktrees } = setup();
  const origin = addOrigin(repo.root, repo.repo);
  const theirs = colleaguePush(repo.root, repo.repo, origin, 'main', false);
  await prepare();
  const local = sh(repo.repo, 'rev-parse', 'main');

  const base = await freshTargetBase(worktrees, runCommand);

  expect(base).toBeUndefined();
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(local);
  expect(local).not.toBe(theirs);
  if (expected === 'dirty') expect(read(repo.repo, 'theirs.txt')).toBe('mine');
});

describe('git', () => {
test('backToBranch drops a conflicted rebase and leftovers, unless its signal is already aborted', async () => {
  const { repo, cleanup } = tempRepo();
  try {
    sh(repo, 'checkout', '--quiet', '-b', 'side');
    const tip = commit(repo, { 'shared.txt': 'mine\n' });
    sh(repo, 'checkout', '--quiet', 'main');
    commit(repo, { 'shared.txt': 'theirs\n' });
    sh(repo, 'checkout', '--quiet', 'side');
    expect(await gitTest(repo, ['rebase', '--quiet', 'main'])).toBe(false);
    writeFileSync(join(repo, 'left.txt'), 'left');

    await expect(backToBranch(repo, 'side', AbortSignal.abort())).rejects.toThrow('aborted');
    expect([await currentBranch(repo), existsSync(join(repo, 'left.txt'))]).toEqual([null, true]);

    await backToBranch(repo, 'side');
    expect([await currentBranch(repo), sh(repo, 'rev-parse', 'HEAD'), sh(repo, 'status', '--porcelain'), read(repo, 'left.txt')])
      .toEqual(['refs/heads/side', tip, '', null]);
    expect(existsSync(join(repo, '.git', 'rebase-merge'))).toBe(false);
  } finally {
    cleanup();
  }
});
});

describe('adopt', () => {
let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

/** A build on `relay/s1` at `main`, and the bundle of a commit a worker made on top of it. */
async function returned() {
  const inputCommit = sh(repo.repo, 'rev-parse', 'HEAD');
  const path = join(repo.root, 'build');
  sh(repo.repo, 'worktree', 'add', '--quiet', '-b', 'relay/s1', path, inputCommit);
  const worker = join(repo.root, 'worker');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', worker, inputCommit);
  sh(worker, 'rm', '--quiet', 'shared.txt');
  const tip = commit(worker, { 'new/file.txt': 'work' });
  const file = join(repo.root, 'returned.bundle');
  await createBundle(repo.repo, { file, ref: JOB_REF('job-1'), tip, base: inputCommit });
  return { target: { path, branch: 'relay/s1', runId: 'run-1' }, work: { file, jobId: 'job-1', inputCommit, tip } };
}

const relayRefs = (): string => sh(repo.repo, 'for-each-ref', 'refs/relay');

test('a result for another input commit, or for a build that has changed, is refused and moves nothing', async () => {
  const { target, work } = await returned();
  const refused = async (other: Partial<typeof work>, error: new (reason: string) => Error) => {
    await expect(adoptReturned(repo.repo, target, { ...work, ...other })).rejects.toThrow(error);
  };

  const unrelated = sh(repo.repo, 'commit-tree', '-m', 'unrelated', `${work.tip}^{tree}`);
  await refused({ inputCommit: unrelated }, BundleRejectedError);
  await refused({ jobId: 'job-2' }, BundleRejectedError);
  await expect(adoptReturned(repo.repo, { ...target, path: join(repo.root, 'gone') }, work)).rejects.toThrow();
  expect(relayRefs()).toBe(''); // a failure between unpacking and landing keeps no ref either
  writeFileSync(join(target.path, 'mine.txt'), 'uncommitted');
  await refused({}, AdoptionRefusedError);
  const moved = commit(target.path, {}, 'moved on');
  await refused({}, AdoptionRefusedError);

  expect([sh(target.path, 'rev-parse', 'HEAD'), read(target.path, 'mine.txt')]).toEqual([moved, 'uncommitted']);
  expect(relayRefs()).toBe('');
});
});

describe('blobs', () => {

test('rejects unsafe committed paths before sampling', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const base = commit(repo, { 'dir\\escape': 'ignored' });
  await expect(listTree(repo, base, AbortSignal.timeout(5000), 10)).rejects.toThrow(/Unsafe/);
});
});

describe('bundle', () => {
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const ref = JOB_REF('job-1');

/** The main repository and an empty one on a worker's side. */
function hosts() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const worker = join(root, 'worker.git');
  sh(root, 'init', '--quiet', '--bare', worker);
  return { repo, worker, file: join(root, 'transfer.bundle'), base: sh(repo, 'rev-parse', 'HEAD') };
}

const refs = (dir: string): string => sh(dir, 'for-each-ref', '--format=%(refname) %(objectname)');

test('extra refs, another tip, a missing base and foreign history are refused without moving a ref', async () => {
  const { repo, worker, file, base } = hosts();
  const tip = commit(repo, { 'a.txt': 'a' });
  const before = refs(repo);

  sh(repo, 'update-ref', ref, tip);
  sh(repo, 'bundle', 'create', '--quiet', file, ref, 'main');
  sh(repo, 'update-ref', '-d', ref);
  await expect(unpackBundle(worker, { file, ref, tip })).rejects.toThrow(BundleRejectedError);

  await createBundle(repo, { file, ref, tip, base });
  await expect(unpackBundle(repo, { file, ref, tip: base, base })).rejects.toThrow(BundleRejectedError);
  await expect(unpackBundle(worker, { file, ref, tip, base })).rejects.toThrow(/prerequisite/);
  expect(refs(worker)).toBe('');

  // history that does not come from the base, on its own and then merged into work that does
  const orphan = sh(repo, 'commit-tree', '-m', 'foreign', `${base}^{tree}`);
  const merged = sh(repo, 'commit-tree', '-m', 'merge', '-p', tip, '-p', orphan, `${tip}^{tree}`);
  for (const [foreign, reason] of [[orphan, 'does not descend'], [merged, 'unrelated history']] as const) {
    await createBundle(repo, { file, ref, tip: foreign });
    await expect(unpackBundle(repo, { file, ref, tip: foreign, base })).rejects.toThrow(reason);
  }
  expect(refs(repo)).toBe(before);
});
});

describe('hardening', () => {
// Host git safety: every engine git call ignores a worktree's fsmonitor, hooks and diff.external, refuses a replaced
// `.git`, and a build's copied/reflinked `node_modules` never mutates the repository's.

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  vi.unstubAllEnvs();
  // Hard-linked files are left read-only: give the folders back their write bits so cleanup can always remove them.
  execFileSync('chmod', ['-R', 'u+w', repo.root]);
  repo.cleanup();
});

/** A linked worktree of the test repository at `root/wt`, and a marker file a planted program would create. */
function linkedWorktree(): { wt: string; marker: string; evil: string } {
  const wt = join(repo.root, 'wt');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--detach', wt, 'main');
  const marker = join(repo.root, 'PWNED');
  const evil = join(repo.root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);
  return { wt, marker, evil };
}

test('a malicious core.fsmonitor or core.hooksPath in the repository config never runs under runGit, gitStatus or gitTest', async () => {
  const { wt, marker, evil } = linkedWorktree();
  const hooks = join(repo.root, 'hooks');
  mkdirSync(hooks);
  for (const hook of ['post-checkout', 'pre-commit', 'post-commit', 'reference-transaction']) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n'${evil}' ${hook}\n`);
    chmodSync(join(hooks, hook), 0o755);
  }
  sh(repo.repo, 'config', 'core.fsmonitor', evil);
  sh(repo.repo, 'config', 'core.hooksPath', hooks);
  // Proof the plant is live: plain git (outside the engine's runner) runs it.
  execFileSync('git', ['status', '--porcelain'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  execFileSync('rm', [marker]);

  writeFileSync(join(wt, 'new.txt'), 'x');
  await offlineGit.records(wt, ['ls-files', '-z'], AbortSignal.timeout(5000), 10);
  await runGit(wt, ['status', '--porcelain']);
  await runGit(wt, ['add', '-A']);
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'w']);
  await runGit(wt, ['checkout', '--quiet', '--detach', 'main']);
  expect((await gitStatus(wt, ['diff', '--check'])).code).toBe(0);
  expect(await gitTest(wt, ['diff', '--quiet'])).toBe(true);
  expect(await revParse(wt, 'HEAD')).toBe(sh(repo.repo, 'rev-parse', 'main'));
  expect(existsSync(marker)).toBe(false);
});

test('a worktree .git file replaced to point at a planted git dir is refused before git runs', async () => {
  const { wt, marker, evil } = linkedWorktree();
  // The agent copies a git dir it controls, sets fsmonitor in it, and points the worktree's .git file at it.
  const fake = join(repo.root, 'scratch', 'repo.git');
  mkdirSync(join(repo.root, 'scratch'));
  execFileSync('git', ['clone', '--quiet', '--bare', repo.repo, fake]);
  execFileSync('git', ['--git-dir', fake, 'config', 'core.fsmonitor', evil]);
  writeFileSync(join(wt, '.git'), `gitdir: ${fake}\n`);
  await expect(runGit(wt, ['status', '--porcelain'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(wt, ['status'])).rejects.toThrow(/Refusing to run git/);

  // A planted `worktrees/<name>` dir whose back-link points elsewhere is refused too.
  const plantedDir = join(fake, 'worktrees', 'x');
  mkdirSync(plantedDir, { recursive: true });
  writeFileSync(join(plantedDir, 'gitdir'), '/somewhere/else/.git\n');
  writeFileSync(join(plantedDir, 'commondir'), '../..\n');
  writeFileSync(join(plantedDir, 'HEAD'), `${sh(repo.repo, 'rev-parse', 'main')}\n`);
  writeFileSync(join(wt, '.git'), `gitdir: ${plantedDir}\n`);
  await expect(gitTest(wt, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A .git that is a symlink is refused, whatever it points at.
  execFileSync('rm', [join(wt, '.git')]);
  execFileSync('ln', ['-s', fake, join(wt, '.git')]);
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);

  // A fake worktree git dir planted inside the worktree itself is refused even with a matching back-link.
  const inner = join(wt, 'planted', 'worktrees', 'self');
  mkdirSync(inner, { recursive: true });
  rmSync(join(wt, '.git'));
  writeFileSync(join(wt, '.git'), `gitdir: ${inner}\n`);
  writeFileSync(join(inner, 'gitdir'), `${join(wt, '.git')}\n`);
  writeFileSync(join(inner, 'commondir'), '../..\n');
  await expect(runGit(wt, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);
});

test('a planted .git directory (with diff.external) or missing .git in a managed build worktree is refused', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const runId = conn.transaction(() => new RuntimeStore(conn).openRun('s1', workflow('feature'), 1));
  const build = await testWorktrees(conn, repo.root, repo.repo).createBuild(runId, 'relay/s1');
  const marker = join(repo.root, 'DIFF_PWNED');
  const evil = join(repo.root, 'diff-evil.sh');
  writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`);
  chmodSync(evil, 0o755);

  // A nested .git directory inside a subfolder is ignored while the worktree's top .git file is genuine.
  const sub = join(build.path, 'sub');
  mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '--quiet', sub]);
  execFileSync('git', ['-C', sub, 'config', 'diff.external', evil]);
  writeFileSync(join(sub, 'a.txt'), 'v1\n');
  execFileSync('git', ['-C', sub, 'add', 'a.txt']);
  execFileSync('git', ['-C', sub, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'init']);
  writeFileSync(join(sub, 'a.txt'), 'v2\n');
  // Plain git inside `sub` discovers the planted nested repo and executes diff.external.
  execFileSync('git', ['diff'], { cwd: sub });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  await runGit(sub, ['diff']);
  expect(existsSync(marker)).toBe(false);

  // Replacing the build worktree's top .git file with a real .git directory containing diff.external is refused.
  rmSync(join(build.path, '.git'));
  execFileSync('git', ['init', '--quiet', build.path]);
  execFileSync('git', ['-C', build.path, 'config', 'diff.external', evil]);
  execFileSync('git', ['-C', build.path, 'add', 'shared.txt']);
  execFileSync('git', ['-C', build.path, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-m', 'plant']);
  writeFileSync(join(build.path, 'shared.txt'), 'mutated\n');
  // Proof the plant is live under plain git.
  execFileSync('git', ['diff'], { cwd: build.path });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);

  await expect(runGit(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(build.path, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(build.path, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(runGit(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitStatus(sub, ['diff'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  await expect(gitTest(sub, ['diff', '--quiet'])).rejects.toBeInstanceOf(UntrustedGitDirError);
  expect(existsSync(marker)).toBe(false);

  // Deleting .git altogether in a managed worktree is refused too (cannot walk up to another .git).
  rmSync(join(build.path, '.git'), { recursive: true, force: true });
  await expect(runGit(build.path, ['status'])).rejects.toBeInstanceOf(UntrustedGitDirError);
});

test('a diff.external in the repository config never runs: diff, log and show get --no-ext-diff', async () => {
  const { wt, marker, evil } = linkedWorktree();
  sh(repo.repo, 'config', 'diff.external', evil);
  writeFileSync(join(wt, 'shared.txt'), 'changed\n');
  execFileSync('git', ['diff'], { cwd: wt });
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const patch = await runGit(wt, ['diff']);
  expect(patch).toContain('+changed');
  await runGit(wt, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '--quiet', '-am', 'w']);
  expect(await runGit(wt, ['show', 'HEAD'])).toContain('+changed');
  expect(await runGit(wt, ['log', '-p', '-1'])).toContain('+changed');
  expect(await gitTest(wt, ['diff', '--quiet', 'HEAD~1', 'HEAD'])).toBe(false);
  expect(existsSync(marker)).toBe(false);

  expect(withNoExtDiff(['diff', '--name-only', '--', 'a'])).toEqual(['diff', '--no-ext-diff', '--name-only', '--', 'a']);
  expect(withNoExtDiff(['-c', 'a=b', 'log', '-p'])).toEqual(['-c', 'a=b', 'log', '--no-ext-diff', '-p']);
  expect(withNoExtDiff(['show', '--no-ext-diff'])).toEqual(['show', '--no-ext-diff']);
  expect(withNoExtDiff(['status', '--', 'diff'])).toEqual(['status', '--', 'diff']);
});

test('a partial clone cannot fetch missing blobs or change any repository files during inspection', async () => {
  const clone = join(repo.root, 'partial');
  const base = sh(repo.repo, 'rev-parse', 'HEAD');
  const stop = AbortSignal.timeout(5000);
  const files = (await listTree(repo.repo, base, stop, 10)).filter(entry => 'oid' in entry);
  expect(files).toHaveLength(1);
  sh(repo.repo, 'config', 'uploadpack.allowFilter', 'true');
  sh(repo.root, 'clone', '--quiet', '--no-checkout', '--origin', 'upstream', '--filter=blob:none', '--no-local', repo.repo, clone);
  sh(clone, 'config', 'protocol.file.allow', 'always');
  const snapshot = () => readdirSync(clone, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
    .map(path => [path, readFileSync(path)]);
  const before = snapshot();
  await expect(listTree(clone, base, stop, 10)).rejects.toThrow();
  await expect(readBlobs(clone, files, stop, () => {})).rejects.toThrow();
  expect(snapshot()).toEqual(before);
  // The same remote really can supply the missing object.
  expect(sh(clone, 'cat-file', 'blob', files[0]!.oid)).toBe('one\ntwo\nthree');
  expect(snapshot()).not.toEqual(before);
});
});
