import type { SqlConnection } from '@relay-v3/storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../pipeline/fixture';
import { addOrigin, colleaguePush, commit, fakeGitHub, sh, tempRepo, testWorktrees } from './fixture';
import { MergeQueue, type Worktree, type WorkflowRunner } from '../index';
import { fetchRemoteBranch } from './merge-queue';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

const PR_BRANCH = 'relay/slice-orig';
const prView = (state: string): string => JSON.stringify({ number: 7, url: 'https://github.com/o/r/pull/7', state, headRefName: PR_BRANCH, baseRefName: 'main', mergeCommit: null, headRefOid: 'abc' });

interface Setup {
  readonly conn: SqlConnection;
  readonly runner: WorkflowRunner;
  readonly origin: string;
  readonly calls: string[];
  readonly retested: number[];
  readonly build: Worktree;
}

/** A pull request branch on origin, and a fix slice linked to it (or to its milestone) whose build starts from the branch as fetched. */
async function setup(state = 'OPEN', link: 'slice' | 'milestone' = 'slice'): Promise<Setup> {
  const origin = addOrigin(repo.root, repo.repo);
  sh(repo.repo, 'checkout', '--quiet', '-b', PR_BRANCH);
  commit(repo.repo, { 'pr.txt': 'pr work' }, 'pr work');
  sh(repo.repo, 'push', '--quiet', 'origin', PR_BRANCH);
  sh(repo.repo, 'checkout', '--quiet', 'main');
  const conn = testProject();
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request' WHERE id = 1; INSERT INTO project_checks (position, command) VALUES (0, 'true')");
  addSlice(conn, 'fix');
  conn.prepare(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, pr_number, pr_branch, updated_at)
    VALUES ('l1', 'github', 'o/r', 'pr_fix', '7', 'o/r#7', 'https://github.com/o/r/pull/7', 'PR 7', ?, ?, 7, ?, 1)`).run('fix', link === 'milestone' ? 'm1' : null, PR_BRANCH);
  const { run, calls } = fakeGitHub((args) => (args.startsWith('pr view 7') ? { ok: true, stdout: prView(state) } : undefined));
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const retested: number[] = [];
  const queue = new MergeQueue({ conn, worktrees, run, retest: () => (retested.push(1), Promise.resolve({ passed: true, summary: 'passed' })) });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  runner.start('fix', workflow('feature'));
  const base = await fetchRemoteBranch(worktrees, run, PR_BRANCH);
  const build = await worktrees.createBuild(String(runtimeRow(conn, 'fix').run_id), 'relay/fix', base ?? undefined);
  return { conn, runner, origin, calls, retested, build };
}

const fixOf = (conn: SqlConnection): unknown => conn.prepare("SELECT pr_number AS number, pr_state AS state, pr_pushed_sha AS pushed FROM slices WHERE id = 'fix'").get();

test.each(['slice', 'milestone'] as const)('pr-fix-same-branch: a fix for a %s pull request is pushed onto that branch without force, and recorded only afterwards', async (link) => {
  const { conn, runner, origin, calls, build } = await setup('OPEN', link);
  const before = sh(origin, 'rev-parse', PR_BRANCH);
  const tip = commit(build.path, { 'fix.txt': 'fix' }, 'fix');
  expect(sh(build.path, 'rev-parse', 'HEAD~1')).toBe(before);
  expect(fixOf(conn)).toEqual({ number: null, state: null, pushed: null });

  expect(await runner.run('fix')).toEqual({ status: 'done' });

  expect(sh(origin, 'rev-parse', PR_BRANCH)).toBe(tip);
  expect(calls.filter((call) => call.startsWith('git push'))).toEqual([`git push --porcelain origin ${tip}:refs/heads/${PR_BRANCH}`]);
  expect(fixOf(conn)).toEqual({ number: 7, state: 'open', pushed: tip });
  expect(conn.prepare("SELECT pr_pushed_sha AS pushed FROM milestones WHERE id = 'm1'").get()).toEqual({ pushed: link === 'milestone' ? tip : null });
});

test('pr-fix-colleague-push-safe: a colleague’s commit pushed during the build is kept, the fix replayed onto it and checked again', async () => {
  const { conn, runner, origin, retested, build } = await setup();
  const fix = commit(build.path, { 'fix.txt': 'fix' }, 'fix');
  const theirs = colleaguePush(repo.root, repo.repo, origin, PR_BRANCH);

  expect(await runner.run('fix')).toEqual({ status: 'done' });

  const tip = sh(origin, 'rev-parse', PR_BRANCH);
  expect(sh(origin, 'log', '-3', '--format=%s', PR_BRANCH)).toBe('fix\ncolleague work\npr work');
  expect(sh(origin, 'merge-base', '--is-ancestor', theirs, tip)).toBe('');
  expect(tip).not.toBe(fix);
  expect(retested).toHaveLength(1);
  expect(fixOf(conn)).toMatchObject({ number: 7, state: 'open', pushed: tip });
});

test('pr-fix-colleague-push-safe: a conflict-fix merge commit is brought up to date by merging, so its own commits stay intact', async () => {
  const { runner, origin, build } = await setup();
  commit(repo.repo, { 'm.txt': 'main moved' }, 'main moved');
  sh(build.path, 'merge', '--no-ff', '--no-edit', '--quiet', 'main');
  const mergeTip = sh(build.path, 'rev-parse', 'HEAD');
  colleaguePush(repo.root, repo.repo, origin, PR_BRANCH);

  expect(await runner.run('fix')).toEqual({ status: 'done' });

  const tip = sh(origin, 'rev-parse', PR_BRANCH);
  expect(sh(origin, 'merge-base', '--is-ancestor', mergeTip, tip)).toBe('');
  expect(sh(origin, 'rev-list', '--merges', '--count', `${mergeTip}..${tip}`)).toBe('1');
});

test('pr-fix-closed-holds: a pull request already merged or closed is never pushed to; the slice holds and records no pull request', async () => {
  const { conn, runner, origin, calls, build } = await setup('MERGED');
  commit(build.path, { 'fix.txt': 'fix' }, 'fix');
  const before = sh(origin, 'rev-parse', PR_BRANCH);

  expect(await runner.run('fix')).toMatchObject({ status: 'held' });

  expect(sliceRow(conn, 'fix').hold).toMatchObject({ code: 'owner_requested', reason: 'Pull request #7 is already merged or closed.' });
  expect(calls.filter((call) => call.startsWith('git push'))).toEqual([]);
  expect(sh(origin, 'rev-parse', PR_BRANCH)).toBe(before);
  expect(fixOf(conn)).toEqual({ number: null, state: null, pushed: null });
});
