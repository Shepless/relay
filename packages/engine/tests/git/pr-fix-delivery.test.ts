import type { SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { readSliceDelivery } from '../../src/pipeline/delivery-target';
import { addOrigin, colleaguePush, commit, fakeGitHub, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { MergeQueue, type Worktree, type Worktrees, type WorkflowRunner } from '../../src/index';
import { laneKey } from '../../src/git/merge-batch';
import { fetchRemoteBranch } from '../../src/git/merge-queue';
import { landMilestoneBranch, syncOpenPrStates } from '../../src/git/milestone-branch';
import { commandRunner, listPullRequestsForSync, pushBranch, pushLeaseFor, repoOf, runCommand, upsertPullRequest, type RunCommand } from '../../src/git/github';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => repo.cleanup());

type Reply = Awaited<ReturnType<RunCommand>>;

/** A `RunCommand` that answers each call from `replies` in order and records what it was asked. */
function gh(...replies: Reply[]): { run: RunCommand; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const run: RunCommand = async (command, args) => {
    calls.push(args);
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
    return reply;
  };
  return { run, calls };
}
const out = (stdout: string): Reply => ({ ok: true, stdout });
const err = (reason: string): Reply => ({ ok: false, reason });

const PR_BRANCH = 'relay/slice-orig';
const PR_URL = 'https://github.com/o/r/pull/7';
const prRow = (state: string): Record<string, unknown> => ({ number: 7, url: PR_URL, state, headRefName: PR_BRANCH, baseRefName: 'main', mergeCommit: null, headRefOid: 'abc' });

interface Setup {
  readonly conn: SqlConnection;
  readonly worktrees: Worktrees;
  readonly run: RunCommand;
  readonly runner: WorkflowRunner;
  readonly origin: string;
  readonly calls: string[];
  readonly retested: number[];
  readonly build: Worktree;
  /** What `gh pr list --state all` reports for the pull request. */
  listed: string;
}

/**
 * A pull request branch on origin (opened for slice `orig`, or for milestone `m1`), and a fix slice linked to it whose build
 * starts from the branch as fetched. `duringRetest` runs inside each merge check, as a colleague's push would.
 */
async function setup(state = 'OPEN', link: 'slice' | 'milestone' = 'slice', duringRetest: (round: number) => void = () => undefined): Promise<Setup> {
  const origin = addOrigin(repo.root, repo.repo);
  sh(repo.repo, 'checkout', '--quiet', '-b', PR_BRANCH);
  const opened = commit(repo.repo, { 'pr.txt': 'pr work' }, 'pr work');
  sh(repo.repo, 'push', '--quiet', 'origin', PR_BRANCH);
  sh(repo.repo, 'checkout', '--quiet', 'main');
  const conn = testProject();
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request' WHERE id = 1; INSERT INTO project_checks (position, command) VALUES (0, 'true')");
  addSlice(conn, 'fix');
  if (link === 'milestone') conn.prepare("UPDATE milestones SET branch_name = ?, pr_number = 7, pr_url = ?, pr_state = 'open', pr_pushed_sha = ? WHERE id = 'm1'").run(PR_BRANCH, PR_URL, opened);
  else {
    addSlice(conn, 'orig', 'completed');
    conn.prepare("UPDATE slices SET delivery_branch = ?, pr_number = 7, pr_url = ?, pr_state = 'open', pr_pushed_sha = ? WHERE id = 'orig'").run(PR_BRANCH, PR_URL, opened);
  }
  conn.prepare(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, pr_number, pr_branch, updated_at)
    VALUES ('l1', 'github', 'o/r', 'pr_fix', '7', 'o/r#7', ?, 'PR 7', 'fix', ?, 7, ?, 1)`).run(PR_URL, link === 'milestone' ? 'm1' : null, PR_BRANCH);
  const answers: Record<string, string> = {
    'pr view 7': JSON.stringify(prRow(state)), 'auth status': '', 'pr list --state open': '[]', 'pr list --head': JSON.stringify([{ isCrossRepository: false, number: 7, url: PR_URL }]), 'pr edit 7': '',
  };
  const { run, calls } = fakeGitHub((args) => {
    if (args.startsWith('pr list --state all')) return { ok: true, stdout: made.listed };
    const key = Object.keys(answers).find((each) => args.startsWith(each));
    return key === undefined ? undefined : { ok: true, stdout: answers[key]! };
  });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const retested: number[] = [];
  const retest = () => (duringRetest(retested.push(1)), Promise.resolve({ passed: true, summary: 'passed' }));
  const queue = new MergeQueue({ conn, worktrees, run, retest });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  runner.start('fix', workflow('feature'));
  const base = await fetchRemoteBranch(worktrees, run, PR_BRANCH);
  const build = await worktrees.createBuild(String(runtimeRow(conn, 'fix').run_id), 'relay/fix', base ?? undefined);
  const made: Setup = { conn, worktrees, run, runner, origin, calls, retested, build, listed: '[]' };
  return made;
}

const fixOf = (conn: SqlConnection): unknown => conn.prepare("SELECT pr_number AS number, pr_state AS state, pr_pushed_sha AS pushed FROM slices WHERE id = 'fix'").get();
const milestoneOf = (conn: SqlConnection): unknown => conn.prepare("SELECT pr_state AS state, pr_pushed_sha AS pushed FROM milestones WHERE id = 'm1'").get();
const never = new AbortController().signal;

test.each(['slice', 'milestone'] as const)('pr-fix-same-branch: a fix for a %s pull request is pushed onto that branch without force, recorded afterwards, and settled with it', async (link) => {
  const made = await setup('OPEN', link);
  const { conn, runner, origin, calls, build } = made;
  const before = sh(origin, 'rev-parse', PR_BRANCH);
  const tip = commit(build.path, { 'fix.txt': 'fix' }, 'fix');
  expect(sh(build.path, 'rev-parse', 'HEAD~1')).toBe(before);
  expect(fixOf(conn)).toEqual({ number: null, state: null, pushed: null });

  expect(await runner.run('fix')).toEqual({ status: 'done' });

  expect(sh(origin, 'rev-parse', PR_BRANCH)).toBe(tip);
  expect(calls.filter((call) => call.startsWith('git push'))).toEqual([`git push --porcelain origin ${tip}:refs/heads/${PR_BRANCH}`]);
  expect(fixOf(conn)).toEqual({ number: 7, state: 'open', pushed: tip });
  if (link === 'milestone') {
    // The local milestone branch follows the fix, so the milestone's next push (leased on what Relay pushed) keeps it.
    expect([sh(repo.repo, 'rev-parse', PR_BRANCH), milestoneOf(conn)]).toEqual([tip, { state: 'open', pushed: tip }]);
    sh(repo.repo, 'checkout', '--quiet', PR_BRANCH);
    const later = commit(repo.repo, { 'later.txt': 'later' }, 'later milestone work');
    sh(repo.repo, 'checkout', '--quiet', 'main');
    expect(await landMilestoneBranch({ ...made, now: () => 1, retest: () => Promise.resolve({ passed: true, summary: '' }) }, 'm1', 'pull_request', never)).toMatchObject({ ok: true });
    expect(sh(origin, 'log', '-3', '--format=%s', PR_BRANCH)).toBe('later milestone work\nfix\npr work');
    expect(sh(origin, 'rev-parse', PR_BRANCH)).toBe(later);
  }

  made.listed = JSON.stringify([prRow('CLOSED')]);
  expect(await syncOpenPrStates({ ...made, now: () => 1 })).toMatchObject({ ok: true, settled: 2 });
  expect(fixOf(conn)).toMatchObject({ state: 'closed' });
  const original = link === 'milestone' ? milestoneOf(conn) : conn.prepare("SELECT pr_state AS state FROM slices WHERE id = 'orig'").get();
  expect(original).toMatchObject({ state: 'closed' });
});

test('pr-fix-colleague-push-safe: a colleague’s commit pushed during the build is fetched by Relay and kept, the fix replayed onto it and checked again', async () => {
  const { conn, runner, origin, calls, retested, build } = await setup();
  const fix = commit(build.path, { 'fix.txt': 'fix' }, 'fix');
  const theirs = colleaguePush(repo.root, repo.repo, origin, PR_BRANCH, false);

  expect(await runner.run('fix')).toEqual({ status: 'done' });

  const tip = sh(origin, 'rev-parse', PR_BRANCH);
  expect(sh(origin, 'log', '-3', '--format=%s', PR_BRANCH)).toBe('fix\ncolleague work\npr work');
  expect(sh(origin, 'merge-base', '--is-ancestor', theirs, tip)).toBe('');
  expect(tip).not.toBe(fix);
  expect(calls.some((call) => call.includes('--force'))).toBe(false);
  expect(retested).toHaveLength(1);
  expect(fixOf(conn)).toMatchObject({ number: 7, state: 'open', pushed: tip });
});

test('pr-fix-colleague-push-safe: merge-queue-mandatory-guard rechecks a remote-only rewind during tests', async () => {
  const migration = 'migrations/001_notes.md';
  commit(repo.repo, { [migration]: 'original' });
  const { conn, runner, origin, retested, build } = await setup('OPEN', 'slice', (round) => {
    if (round === 1) sh(origin, 'update-ref', `refs/heads/${PR_BRANCH}`, before);
  });
  const before = sh(origin, 'rev-parse', PR_BRANCH);
  commit(build.path, { [migration]: 'edited' });
  sh(build.path, 'push', '--quiet', 'origin', `HEAD:refs/heads/${PR_BRANCH}`);
  commit(build.path, { 'fix.txt': 'fix' }, 'fix');

  expect(await runner.run('fix')).toEqual({ status: 'held' });
  expect(sliceRow(conn, 'fix').hold?.detail).toMatchObject({ lastError: expect.stringContaining(migration) });
  expect(sh(origin, 'rev-parse', PR_BRANCH)).toBe(before);
  expect(retested).toHaveLength(1);
  expect(fixOf(conn)).toEqual({ number: null, state: null, pushed: null });
});

test('pr-fix-colleague-push-safe: a conflict-fix merge commit is brought up to date by merging, so its own commits stay intact', async () => {
  const { runner, origin, build } = await setup();
  commit(repo.repo, { 'm.txt': 'main moved' }, 'main moved');
  sh(build.path, 'merge', '--no-ff', '--no-edit', '--quiet', 'main');
  const mergeTip = sh(build.path, 'rev-parse', 'HEAD');
  colleaguePush(repo.root, repo.repo, origin, PR_BRANCH, false);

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

test('pr-fix-closed-holds: under local delivery a fix is on no local lane, so it is never stacked into a batch that lands without checking its pull request', () => {
  const conn = testProject();
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'milestone_branch' WHERE id = 1");
  addSlice(conn, 'plain');
  addSlice(conn, 'fix');
  conn.prepare(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
    VALUES ('l1', 'github', 'o/r', 'pr_fix', '7', 'o/r#7', ?, 'PR 7', 'fix', 7, ?, 1)`).run(PR_URL, PR_BRANCH);
  expect([laneKey(readSliceDelivery(conn, 'plain')), laneKey(readSliceDelivery(conn, 'fix'))]).toEqual(['milestone:m1', null]);
});

test('pushBranch creates a branch, moves it only from the commit expected, and never over someone else’s', async () => {
  const { root, repo, cleanup } = tempRepo();
  try {
    const origin = addOrigin(root, repo);
    const at = (): string => sh(origin, 'rev-parse', 'topic');
    const push = (tip: string, lease: Parameters<typeof pushBranch>[4]) => pushBranch(repo, runCommand, 'topic', tip, lease);
    const refusal = { ok: false, reason: expect.stringContaining('topic on origin is at') as string };
    const base = sh(repo, 'rev-parse', 'main');
    sh(repo, 'checkout', '--quiet', '-b', 'work');
    const first = commit(repo, { 'a.txt': 'a' });
    sh(repo, 'commit', '--quiet', '--amend', '-m', 'rebuilt');
    const rebuilt = sh(repo, 'rev-parse', 'HEAD');

    expect(await push(first, 'create')).toEqual({ ok: true, value: null });
    expect(await push(rebuilt, 'create')).toEqual(refusal);
    expect(await push(rebuilt, 'fast-forward')).toEqual(refusal);
    expect(await push(rebuilt, { expect: first })).toEqual({ ok: true, value: null });
    expect(at()).toBe(rebuilt);

    const theirs = colleaguePush(root, repo, origin, 'topic');
    expect(await push(first, { expect: rebuilt })).toEqual(refusal);
    expect(at()).toBe(theirs);

    // Deleted on origin, as GitHub does after a merge: nothing to overwrite, so it is created again.
    sh(origin, 'update-ref', '-d', 'refs/heads/topic');
    expect(await push(first, { expect: rebuilt })).toEqual({ ok: true, value: null });
    expect([at(), sh(origin, 'rev-parse', 'main')]).toEqual([first, base]);
  } finally {
    cleanup();
  }
  // A failure that is not a moved branch is reported in git’s own words; an unrecorded pull request is never forced.
  const { run } = gh(err('remote: permission denied'), out('abc123\trefs/heads/topic\n'));
  expect(await pushBranch('/r', run, 'topic', 'def456', { expect: 'abc123' })).toEqual({ ok: false, reason: 'remote: permission denied' });
  expect([pushLeaseFor('abc', 1), pushLeaseFor(null, 1), pushLeaseFor(null, null)]).toEqual([{ expect: 'abc' }, 'fast-forward', 'create']);
});

test('GitHub output Relay cannot read is refused, never acted on, and a same-named fork’s pull request is not taken as ours', async () => {
  const request = { head: 'b', base: 'main', title: 'T', body: '' };
  const listing = gh(out('not json'));
  expect(await upsertPullRequest('/r', listing.run, request)).toEqual({ ok: false, reason: 'The GitHub CLI listed open pull requests in a form Relay cannot read' });
  expect(listing.calls).toHaveLength(1);
  const fork = gh(out('[{"isCrossRepository":true,"number":7,"url":"https://github.com/octo/widgets/pull/7"}]'), out('https://github.com/octo/widgets/pull/43\n'));
  expect(await upsertPullRequest('/r', fork.run, request)).toMatchObject({ ok: true, value: { number: 43 } });
  expect(fork.calls.map((args) => args[1])).toEqual(['list', 'create']);
  expect((await listPullRequestsForSync('/r', gh(out('[{"number":1,"state":"DRAFT"}]')).run, [])).ok).toBe(false);
  expect(await repoOf('/r', gh(out('https://gitlab.com/o/r.git')).run)).toEqual({ ok: false, reason: 'The repository has no GitHub remote named origin' });
});

test('gh and git push are stopped for silence, never for being slow or printing a lot', async ({ onTestFinished }) => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-bin-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });
  const script = `#!/bin/sh
case "$*" in
  *big*) head -c 3000000 /dev/zero | tr '\\0' x ;;
  *slow*) for i in 1 2 3 4 5 6; do echo $i; sleep 0.1; done ;;
  *) exec sleep 30 ;;
esac
`;
  for (const name of ['gh', 'git']) writeFileSync(join(bin, name), script, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
  const run = commandRunner({ idleMs: 400, ceilingMs: 30_000 });

  const big = await run('gh', ['big'], bin);
  expect(big.ok && big.stdout.length).toBe(3_000_000);
  expect(await run('gh', ['slow'], bin)).toEqual({ ok: true, stdout: '1\n2\n3\n4\n5\n6\n' });
  expect(await run('git', ['push', 'slow'], bin)).toMatchObject({ ok: true });
  expect(await run('gh', ['hang'], bin)).toEqual({ ok: false, reason: 'gh hang was stopped: no progress for 0.4 seconds' });
  expect(await run('git', ['fetch', 'hang'], bin)).toEqual({ ok: false, reason: expect.stringContaining('was stopped: no progress') });
});
