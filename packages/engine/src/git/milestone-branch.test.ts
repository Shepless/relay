import { openProjectDatabase, OwnersStore, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Leased } from '../pipeline/containment';
import { addSlice, runtimeRow, scriptedAdapters, testProject, testRunner, workflow } from '../pipeline/fixture';
import { addOrigin, colleaguePush, commit, fakeGitHub, read, sh, tempRepo, testWorktrees } from './fixture';
import type { RunCommand } from './github';
import { MergeQueue } from './merge-queue';
import { ensureMilestoneBranch, fastForwardBranch, landMilestoneBranch, pushIfConfigured, serializePublication, syncOpenPrStates } from './milestone-branch';
import type { Worktree, Worktrees } from './worktrees';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

const BRANCH = 'milestone-m1/engine';
const never = new AbortController().signal;
const now = (): number => 7;

/** A project whose milestone `m1` has a branch holding one completed slice's commit. */
async function milestone(run: RunCommand, passes = true, workspaceCommand?: string): Promise<{ conn: SqlConnection; worktrees: Worktrees; deps: Parameters<typeof landMilestoneBranch>[0]; preview: string }> {
  const conn = testProject();
  if (workspaceCommand !== undefined) saveSetup(conn, workspaceCommand);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  addSlice(conn, 's1', 'completed');
  const { worktree } = await ensureMilestoneBranch(conn, worktrees, { id: 'm1', code: null, branchName: null });
  const tip = commit(worktree.path, { 'm.txt': 'm' }, 'milestone work');
  conn.prepare("UPDATE slices SET landed_branch = ?, landed_to = ? WHERE id = 's1'").run(BRANCH, tip);
  const retest = () => Promise.resolve({ passed: passes, summary: passes ? 'passed' : '1 test failed' });
  return { conn, worktrees, preview: worktree.path, deps: { conn, worktrees, run, now, retest } };
}

const transitions = (conn: SqlConnection) => conn.prepare('SELECT kind FROM domain_events ORDER BY sequence').all().map(row => row.kind);
const branchName = (conn: SqlConnection): unknown => conn.prepare("SELECT branch_name AS branch FROM milestones WHERE id = 'm1'").get();
const landedOf = (conn: SqlConnection): unknown => conn.prepare("SELECT landed_branch AS landed FROM slices WHERE id = 's1'").get();

test('a new milestone branch is named for its epic, else its code, and a saved name is kept; fast-forwards only from where it was', async () => {
  const conn = testProject();
  const names = testWorktrees(conn, repo.root, repo.repo);
  conn.db.exec("INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m2', 'M2', 'Names', 2, 1, 1), ('m3', 'M3', 'Kept', 3, 1, 1)");
  conn.db.exec("INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, milestone_id, updated_at) VALUES ('e1', 'github', 'o/r', 'issue', 'I_9', '#9', 'u', 't', 'm2', 1)");
  expect((await ensureMilestoneBranch(conn, names, { id: 'm2', code: 'M2', branchName: null })).branch).toBe('gh-9/names');
  expect((await ensureMilestoneBranch(conn, names, { id: 'm3', code: 'M3', branchName: 'relay/milestone-M3' })).branch).toBe('relay/milestone-M3');
  // A caller holding a stale row (branchName null) while a parallel first use already saved, or is still making, the
  // branch gets that branch, never a `-2` name picked past it that nothing ever created.
  expect((await ensureMilestoneBranch(conn, names, { id: 'm2', code: 'M2', branchName: null })).branch).toBe('gh-9/names');
  conn.db.exec("INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('m4', 'M4', 'Racing', 4, 1, 1)");
  await names.ensureMilestoneWorktree('m4', 'M4/racing', sh(repo.repo, 'rev-parse', 'main'));
  expect((await ensureMilestoneBranch(conn, names, { id: 'm4', code: 'M4', branchName: null })).branch).toBe('M4/racing');
  expect(conn.prepare("SELECT branch_name AS branch FROM milestones WHERE id = 'm4'").get()).toEqual({ branch: 'M4/racing' });
  const first = repo.repo;
  const from = sh(first, 'rev-parse', 'main');
  sh(first, 'checkout', '--quiet', '-b', 'side');
  const tip = commit(first, { 'x.txt': 'x' });
  expect(await fastForwardBranch(first, 'main', from, tip)).toBeNull();
  expect(sh(first, 'rev-parse', 'main')).toBe(tip);
  expect(await fastForwardBranch(first, 'main', from, tip)).toContain('main moved to');

  // A bare repository's HEAD names main but has no working tree: the ref moves on its own.
  const bare = join(repo.root, 'bare.git');
  sh(repo.root, 'clone', '--quiet', '--bare', first, bare);
  sh(bare, 'update-ref', 'refs/heads/main', from);
  expect(await fastForwardBranch(bare, 'main', from, tip)).toBeNull();
  expect(sh(bare, 'rev-parse', 'main')).toBe(tip);
});

test('direct-land-target-ready: landing directly refuses unfinished slices, fast-forwards the target, and tidies the branch away', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { conn, worktrees, deps } = await milestone(fakeGitHub(() => undefined).run);
  addSlice(conn, 's2', 'active');
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toEqual({ ok: false, reason: '1 slice(s) of the milestone are still queued or active' });
  conn.db.exec("UPDATE slices SET state = 'completed' WHERE id = 's2'");

  // As its slices' merges left it: pushed, and recorded.
  sh(repo.repo, 'push', '--quiet', 'origin', BRANCH);
  conn.prepare("UPDATE milestones SET pr_pushed_sha = ? WHERE id = 'm1'").run(sh(repo.repo, 'rev-parse', BRANCH));
  const from = sh(repo.repo, 'rev-parse', 'main');
  const landing = await landMilestoneBranch(deps, 'm1', 'direct', never);
  expect(landing).toMatchObject({ ok: true, mode: 'direct', from, paths: ['m.txt'], warning: '' });
  expect(sh(origin, 'rev-parse', 'main')).toBe(sh(repo.repo, 'rev-parse', 'main'));
  expect(sh(repo.repo, 'log', '-1', '--format=%s', 'main')).toBe('milestone work');
  expect(read(repo.repo, 'm.txt')).toBe('m');
  expect([sh(repo.repo, 'branch', '--list', BRANCH), sh(origin, 'branch', '--list', BRANCH)]).toEqual(['', '']);
  expect(await worktrees.ensureMilestoneWorktree('other', 'relay/milestone-other', from).then((w) => w.id)).toBe('milestone-other');
  expect([branchName(conn), landedOf(conn)]).toEqual([{ branch: null }, { landed: 'main' }]);
  // Its commits were rebased as they landed: each slice keeps the range the milestone landed as.
  expect(conn.prepare("SELECT landed_from AS f, landed_to AS t, landed_paths_json AS p FROM slices WHERE id = 's1'").get()).toEqual({ f: from, t: sh(repo.repo, 'rev-parse', 'main'), p: '["m.txt"]' });
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toEqual({ ok: false, reason: 'The milestone has no branch to land' });
  expect(transitions(conn)).toEqual(['milestone.landed', 'milestone.target_reached']);
  expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
});

test('auto-push-failure-safe: a direct landing stands when its push is rejected or off, and origin keeps the milestone branch', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { conn, deps } = await milestone(fakeGitHub(() => undefined).run);
  sh(repo.repo, 'push', '--quiet', 'origin', BRANCH);
  const tip = sh(repo.repo, 'rev-parse', BRANCH);
  conn.prepare("UPDATE milestones SET pr_pushed_sha = ? WHERE id = 'm1'").run(tip);
  const theirs = colleaguePush(repo.root, repo.repo, origin, 'main');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const rejected = { ok: true, warning: expect.stringMatching(/main could not be pushed to origin \(.*rejected/) };
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toMatchObject(rejected);
  expect([sh(repo.repo, 'rev-parse', 'main'), sh(origin, 'rev-parse', 'main'), sh(origin, 'rev-parse', BRANCH)]).toEqual([tip, theirs, tip]);

  // The same landing with the setting off does not even try.
  conn.db.exec('UPDATE project_settings SET auto_push = 0 WHERE id = 1');
  commit((await ensureMilestoneBranch(conn, deps.worktrees, { id: 'm1', code: null, branchName: null })).worktree.path, { 'n.txt': 'n' }, 'more');
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toMatchObject({ ok: true, warning: '' });
  expect(sh(origin, 'rev-parse', 'main')).toBe(theirs);

  // A branch that cannot be read is a warning too, never an error thrown after the landing.
  expect(await pushIfConfigured(repo.repo, 'gone', deps.run)).toEqual({ pushed: null, warning: expect.stringContaining('gone could not be pushed') });
});

test('landing directly rebases onto a moved target and tests again; a failing test or a conflict keeps the branch', async () => {
  const moved = await milestone(fakeGitHub(() => undefined).run, false);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  const tip = sh(repo.repo, 'rev-parse', BRANCH);
  expect(await landMilestoneBranch(moved.deps, 'm1', 'direct', never)).toEqual({ ok: false, reason: `Tests failed after rebasing ${BRANCH} onto main: 1 test failed` });
  expect([sh(repo.repo, 'rev-parse', BRANCH), sh(moved.preview, 'status', '--short')]).toEqual([tip, '']);

  const throwing = { ...moved.deps, retest: () => Promise.reject(new Error('aborted')) };
  await expect(landMilestoneBranch(throwing, 'm1', 'direct', never)).rejects.toThrow('aborted');
  expect([sh(moved.preview, 'symbolic-ref', 'HEAD'), sh(repo.repo, 'rev-parse', BRANCH)]).toEqual([`refs/heads/${BRANCH}`, tip]);

  // A preview worktree left detached refuses a fast-forward rather than advancing HEAD without the branch.
  sh(moved.preview, 'checkout', '--quiet', '--detach');
  const ahead = commit(repo.repo, { 'later.txt': 'l' }, 'later');
  expect(await fastForwardBranch(repo.repo, BRANCH, tip, ahead, moved.preview)).toContain(`${BRANCH} is not checked out in`);
  sh(repo.repo, 'reset', '--quiet', '--hard', 'HEAD~1');
  expect(sh(repo.repo, 'rev-parse', BRANCH)).toBe(tip);

  // The target moves during the retest: refused, but the branch was rebased, so its slice names the commits now on it.
  const outrun = { ...moved.deps, retest: () => (commit(repo.repo, { 'race.txt': 'r' }, 'raced'), Promise.resolve({ passed: true, summary: 'passed' })) };
  expect(await landMilestoneBranch(outrun, 'm1', 'direct', never)).toMatchObject({ ok: false, reason: expect.stringContaining('main moved to') });
  expect(moved.conn.prepare("SELECT landed_branch AS landed, landed_to AS t FROM slices WHERE id = 's1'").get()).toEqual({ landed: BRANCH, t: sh(repo.repo, 'rev-parse', BRANCH) });
  expect(sh(repo.repo, 'rev-parse', BRANCH)).not.toBe(tip);

  const passing = { ...moved.deps, retest: () => Promise.resolve({ passed: true, summary: 'passed' }) };
  expect(await landMilestoneBranch(passing, 'm1', 'direct', never)).toMatchObject({ ok: true, mode: 'direct' });
  expect(sh(repo.repo, 'log', '--format=%s', '-2', 'main')).toBe('milestone work\nraced');
});

test('a rebased landing sets the already set-up milestone worktree up again before testing it', async () => {
  commit(repo.repo, { '.gitignore': 'node_modules\nsetup.log\n', 'package.json': '{}' });
  mkdirSync(join(repo.repo, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(repo.repo, 'node_modules/dep/index.js'), 'dep');
  const moved = await milestone(fakeGitHub(() => undefined).run, true,
    'echo ran >> setup.log && mkdir -p node_modules/dep && cp "$PROJECT_ROOT/node_modules/dep/index.js" node_modules/dep/');
  const runs = (): number => (read(moved.preview, 'setup.log') ?? '').split('\n').filter(Boolean).length;
  // Brought up to date with its own work, the worktree is set up: asking again runs nothing.
  await moved.worktrees.prepareMilestoneWorktree({ path: moved.preview } as Worktree, never);
  const before = runs();
  await moved.worktrees.prepareMilestoneWorktree({ path: moved.preview } as Worktree, never);
  expect(runs()).toBe(before);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  let seen: unknown[] = [];
  const retest = () => {
    seen = [runs(), read(moved.preview, 'node_modules/dep/index.js'), existsSync(join(moved.preview, 'node_modules/node_modules'))];
    return Promise.resolve({ passed: true, summary: 'passed' });
  };
  expect(await landMilestoneBranch({ ...moved.deps, retest }, 'm1', 'direct', never)).toMatchObject({ ok: true });
  // The rebase moved it, so its setup ran once more before the test.
  expect(seen).toEqual([before + 1, 'dep', false]);
});

const saveSetup = (conn: SqlConnection, workspaceCommand: string): void => conn.transaction(() => writeSetup(conn, { workspaceCommand }));

test('an abort during the setup ends the landing at once and leaves the worktree on its branch', async () => {
  const { conn, deps, preview } = await milestone(fakeGitHub(() => undefined).run);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  const tip = sh(repo.repo, 'rev-parse', BRANCH);
  const started = join(repo.root, 'started');
  saveSetup(conn, `touch '${started}'; sleep 30`);
  const stop = new AbortController();
  const landing = landMilestoneBranch(deps, 'm1', 'direct', stop.signal).catch((error: unknown) => error);
  await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 4_000, interval: 5 });
  stop.abort(new Error('closing'));
  expect(await landing).toEqual(new Error('closing'));
  expect([sh(preview, 'symbolic-ref', 'HEAD'), sh(repo.repo, 'rev-parse', BRANCH)]).toEqual([`refs/heads/${BRANCH}`, tip]);
});

test('a landing waiting on a test lease for the setup install ends when aborted', async () => {
  const { conn, worktrees: { project }, deps, preview } = await milestone(fakeGitHub(() => undefined).run);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  saveSetup(conn, 'true');
  const stop = new AbortController();
  // Never granted: it ends only through the signal it is handed, which is aborted once the lease is asked for.
  const lease: Leased = (_work, signal) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('Could not acquire test lease (cancelled)')));
    stop.abort(new Error('closing'));
  });
  const worktrees = testWorktrees(conn, repo.root, project.repoDir, { lease });
  await expect(landMilestoneBranch({ ...deps, worktrees }, 'm1', 'direct', stop.signal)).rejects.toThrow('closing');
  expect(sh(preview, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${BRANCH}`);
});

test('landing refuses, keeping what landed on the branch meanwhile, when the branch moved during the retest', async () => {
  const moved = await milestone(fakeGitHub(() => undefined).run);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  let slice = '';
  const racing = {
    ...moved.deps,
    retest: () => {
      // A slice lands on the branch ref while the milestone worktree sits detached for the rebase.
      slice = sh(repo.repo, 'commit-tree', `${BRANCH}^{tree}`, '-p', BRANCH, '-m', 'late slice');
      sh(repo.repo, 'update-ref', `refs/heads/${BRANCH}`, slice);
      return Promise.resolve({ passed: true, summary: 'passed' });
    },
  };
  expect(await landMilestoneBranch(racing, 'm1', 'direct', never)).toMatchObject({ ok: false, reason: expect.stringContaining('moved to') });
  expect([sh(repo.repo, 'rev-parse', BRANCH), sh(moved.preview, 'symbolic-ref', 'HEAD')]).toEqual([slice, `refs/heads/${BRANCH}`]);
});

test('milestone-lock-narrow: other merges take the lock and can move the branch while the landing re-tests', async () => {
  const moved = await milestone(fakeGitHub(() => undefined).run);
  commit(repo.repo, { 'other.txt': 'o' }, 'someone else');
  let slice = '';
  const retest = async () => {
    // Would never resolve if the landing still held the lock.
    await serializePublication(moved.conn, async () => {
      const from = sh(repo.repo, 'rev-parse', BRANCH);
      slice = sh(repo.repo, 'commit-tree', `${BRANCH}^{tree}`, '-p', BRANCH, '-m', 'late slice');
      expect(await fastForwardBranch(repo.repo, BRANCH, from, slice, moved.preview)).toBeNull();
    });
    return { passed: true, summary: 'passed' };
  };
  expect(await landMilestoneBranch({ ...moved.deps, retest }, 'm1', 'direct', never)).toMatchObject({ ok: false, reason: expect.stringContaining('moved to') });
  expect([sh(repo.repo, 'rev-parse', BRANCH), sh(moved.preview, 'symbolic-ref', 'HEAD'), sh(moved.preview, 'status', '--porcelain')])
    .toEqual([slice, `refs/heads/${BRANCH}`, '']);
});

test('a conflicting milestone branch is refused and left as it was', async () => {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { worktree } = await ensureMilestoneBranch(conn, worktrees, { id: 'm1', code: null, branchName: null });
  const tip = commit(worktree.path, { 'shared.txt': 'one\nMINE\nthree\n' }, 'mine');
  commit(repo.repo, { 'shared.txt': 'one\nTHEIRS\nthree\n' }, 'theirs');
  const retest = () => Promise.resolve({ passed: true, summary: '' });
  const landing = await landMilestoneBranch({ conn, worktrees, run: fakeGitHub(() => undefined).run, now, retest }, 'm1', 'direct', never);
  expect(landing).toMatchObject({ ok: false, reason: expect.stringContaining(`${BRANCH} conflicts with main`) });
  expect(sh(repo.repo, 'rev-parse', BRANCH)).toBe(tip);
});

test('landing as a pull request pushes the branch and opens one combined pull request, edited on the next land', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  let open = '[]';
  const { run, calls } = fakeGitHub((args) => {
    if (args === 'auth status') return { ok: true, stdout: '' };
    if (args.startsWith('pr list --state open --json number,title,url')) return { ok: true, stdout: '[]' };
    if (args.startsWith('pr list --head')) return { ok: true, stdout: open };
    if (args.startsWith('pr create')) return { ok: true, stdout: 'https://github.com/o/r/pull/5\n' };
    return { ok: true, stdout: '' };
  });
  const { conn, deps, preview } = await milestone(run);
  const main = sh(repo.repo, 'rev-parse', 'main');
  commit(preview, { 'm.txt': '// compat: undated' });
  for (const mode of ['direct', 'pull_request'] as const) {
    expect(await landMilestoneBranch(deps, 'm1', mode, never)).toMatchObject({ ok: false, reason: expect.stringContaining('shim: m.txt') });
  }
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);
  expect(sh(origin, 'branch', '--list', BRANCH)).toBe('');
  commit(preview, { 'm.txt': 'm' }, 'milestone work');
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toEqual({ ok: true, mode: 'pull_request', pullRequest: { number: 5, url: 'https://github.com/o/r/pull/5' } });
  expect(sh(origin, 'log', '-1', '--format=%s', BRANCH)).toBe('milestone work');
  expect(conn.prepare("SELECT pr_number AS n, pr_state AS state FROM milestones WHERE id = 'm1'").get()).toEqual({ n: 5, state: 'open' });
  expect(branchName(conn)).toEqual({ branch: BRANCH });

  open = '[{"isCrossRepository":false,"number":5,"url":"https://github.com/o/r/pull/5"}]';
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: true });
  expect(calls.filter((call) => call.startsWith('gh pr edit 5'))).toHaveLength(1);
  const pushed = sh(origin, 'rev-parse', BRANCH);
  commit(preview, { 'later.txt': 'later' });
  const racing: RunCommand = async (...args) => {
    const result = await run(...args);
    if (args[0] === 'git' && args[1][0] === 'fetch') colleaguePush(repo.root, repo.repo, origin, 'main', false);
    return result;
  };
  expect(await landMilestoneBranch({ ...deps, run: racing }, 'm1', 'pull_request', never)).toMatchObject({ ok: false });
  expect(sh(origin, 'rev-parse', BRANCH)).toBe(pushed);
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: false, reason: expect.stringContaining('latest main') });
  expect(sh(origin, 'rev-parse', BRANCH)).toBe(pushed);

  sh(origin, 'update-ref', '-d', 'refs/heads/main');
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: false, reason: expect.stringContaining('Could not fetch main') });
  expect(sh(origin, 'rev-parse', BRANCH)).toBe(pushed);
  sh(origin, 'update-ref', 'refs/heads/main', main);
  commit(repo.repo, { 'migrations/001.sql': 'target only' });
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: false, reason: expect.stringContaining('latest main') });
  expect(sh(origin, 'rev-parse', BRANCH)).toBe(pushed);

  const invalid = commit(preview, { 'later.txt': '// legacy-shim: undated' });
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toMatchObject({ ok: false, reason: expect.stringContaining('shim: later.txt') });
  expect([sh(preview, 'symbolic-ref', 'HEAD'), sh(repo.repo, 'rev-parse', BRANCH)]).toEqual([`refs/heads/${BRANCH}`, invalid]);
});

test('a pull request with no recorded push is not forced, records what it pushes, and then never overwrites a colleague', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { run } = fakeGitHub((args) => ({ ok: true, stdout: args.startsWith('pr create') ? 'https://github.com/o/r/pull/5\n' : '[]' }));
  const { conn, deps, preview } = await milestone(run);
  const pushed = (): unknown => conn.prepare("SELECT pr_pushed_sha AS sha FROM milestones WHERE id = 'm1'").get();
  sh(repo.repo, 'push', '--quiet', 'origin', BRANCH);
  conn.db.exec("UPDATE milestones SET pr_number = 5, pr_state = 'open' WHERE id = 'm1'");
  const tip = commit(preview, { 'n.txt': 'n' }, 'more work');

  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: true });
  expect([pushed(), sh(origin, 'rev-parse', BRANCH)]).toEqual([{ sha: tip }, tip]);

  const theirs = colleaguePush(repo.root, repo.repo, origin, BRANCH);
  commit(preview, { 'o.txt': 'o' }, 'even more work');
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toEqual({ ok: false, reason: expect.stringContaining('changes Relay did not push') });
  expect([pushed(), sh(origin, 'rev-parse', BRANCH)]).toEqual([{ sha: tip }, theirs]);
});

test('landing as a pull request is refused where GitHub is not available', async () => {
  const { deps } = await milestone(fakeGitHub(() => ({ ok: false, reason: 'gh: not logged in' })).run);
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toEqual({ ok: false, reason: 'gh: not logged in' });
});

test('serialized-pr-reconcile: a sync settles merged and closed pull requests, tidies a merged milestone, and asks GitHub nothing when none are open', async () => {
  addOrigin(repo.root, repo.repo);
  const none = fakeGitHub(() => undefined);
  const { conn, worktrees, deps } = await milestone(none.run);
  expect(await syncOpenPrStates(deps)).toEqual({ ok: true, settled: 0, merged: { sliceIds: [], milestoneIds: [] }, waiting: [] });
  expect(none.calls).toEqual([]);

  addSlice(conn, 's2', 'completed');
  addSlice(conn, 's3', 'completed');
  conn.db.exec(`UPDATE slices SET pr_number = 11, pr_state = 'open' WHERE id = 's2';
    UPDATE slices SET pr_number = 12, pr_state = 'open' WHERE id = 's3';
    UPDATE milestones SET pr_number = 13, pr_state = 'open' WHERE id = 'm1'`);
  const mergeCommit = { oid: sh(repo.repo, 'rev-parse', 'main') };
  const row = (number: number, state: string) => ({ number, url: `u${number}`, state, headRefName: number === 13 ? BRANCH : `h${number}`, headRefOid: mergeCommit.oid, baseRefName: 'main', mergeCommit: state === 'MERGED' ? mergeCommit : null });
  const github = fakeGitHub((args) => (args.startsWith('pr list --state all') ? { ok: true, stdout: JSON.stringify([row(11, 'MERGED'), row(12, 'CLOSED'), row(13, 'OPEN')]) } : undefined));
  addSlice(conn, 'closeFix', 'completed');
  conn.db.exec("UPDATE slices SET pr_number = 12, pr_state = 'open' WHERE id = 'closeFix'");
  // Replace one owner while the list is in flight. Its stale close must not touch the new link.
  const raced: RunCommand = (...args) => {
    if (args[0] === 'gh') conn.db.exec("UPDATE slices SET pr_number = 99 WHERE id = 's3'");
    return github.run(...args);
  };
  expect(await syncOpenPrStates({ ...deps, run: raced })).toMatchObject({
    ok: true, settled: 1, merged: { sliceIds: ['s2'] }, waiting: expect.arrayContaining([{ id: 'closeFix', reason: expect.any(String) }, { id: 's3', reason: expect.any(String) }]),
  });
  expect(conn.prepare("SELECT pr_number, pr_state FROM slices WHERE id = 's3'").get()).toEqual({ pr_number: 99, pr_state: 'open' });
  expect(transitions(conn)).toEqual(['pr.merged']);
  conn.db.exec("UPDATE slices SET pr_number = 12 WHERE id = 's3'");
  expect(await syncOpenPrStates({ ...deps, run: github.run })).toEqual({ ok: true, settled: 2, merged: { sliceIds: [], milestoneIds: [] }, waiting: [] });
  expect(transitions(conn)).toEqual(['pr.merged', 'pr.closed']);
  expect(conn.prepare("SELECT id, pr_state AS state, landed_branch AS landed FROM slices WHERE id IN ('s2', 's3') ORDER BY id").all()).toEqual([
    { id: 's2', state: 'merged', landed: 'main' }, { id: 's3', state: 'closed', landed: null },
  ]);
  expect(branchName(conn)).toEqual({ branch: BRANCH });

  // A merged head that is neither here nor on origin may lack slices of the branch: nothing is settled until it can be read.
  const mergedAt = (headRefOid: string) => fakeGitHub((args) => (args.startsWith('pr list --state all') ? { ok: true, stdout: JSON.stringify([{ ...row(13, 'MERGED'), headRefOid }]) } : undefined));
  expect(await syncOpenPrStates({ conn, worktrees, run: mergedAt('f'.repeat(40)).run, now })).toEqual({ ok: true, settled: 0, merged: { sliceIds: [], milestoneIds: [] }, waiting: [{ id: 'm1', reason: 'Pull request #13 is merged on GitHub, but the commits it merged could not be fetched' }] });
  expect([branchName(conn), landedOf(conn)]).toEqual([{ branch: BRANCH }, { landed: BRANCH }]);

  const tip = sh(repo.repo, 'rev-parse', BRANCH);
  const merged = mergedAt(tip);
  const changeTarget: RunCommand = (...args) => {
    if (args[0] === 'gh') conn.db.exec("UPDATE project_settings SET target_branch = 'elsewhere'");
    return merged.run(...args);
  };
  expect(await syncOpenPrStates({ ...deps, run: changeTarget })).toMatchObject({ settled: 0, waiting: [{ id: 'm1' }] });
  expect(sh(repo.repo, 'rev-parse', BRANCH)).toBe(tip);
  conn.db.exec("UPDATE project_settings SET target_branch = 'main'");
  addSlice(conn, 'fix', 'completed');
  conn.prepare("UPDATE slices SET pr_number = 13, pr_state = 'open', delivery_branch = ?, pr_pushed_sha = ? WHERE id = 'fix'").run(BRANCH, tip);
  const staleOwner: RunCommand = (...args) => {
    if (args[0] === 'gh') conn.prepare("UPDATE milestones SET pr_pushed_sha = ? WHERE id = 'm1'").run(tip);
    return merged.run(...args);
  };
  expect(await syncOpenPrStates({ ...deps, run: staleOwner })).toMatchObject({ settled: 0, waiting: [{ id: 'fix' }, { id: 'm1' }] });
  expect(transitions(conn)).toEqual(['pr.merged', 'pr.closed']);
  const refresh = () => syncOpenPrStates({ ...deps, run: merged.run });
  expect(await Promise.all([refresh(), refresh()])).toEqual([
    { ok: true, settled: 2, merged: { sliceIds: ['fix'], milestoneIds: ['m1'] }, waiting: [] },
    { ok: true, settled: 0, merged: { sliceIds: [], milestoneIds: [] }, waiting: [] },
  ]);
  expect(transitions(conn)).toEqual(['pr.merged', 'pr.closed', 'pr.merged']);
  expect([branchName(conn), landedOf(conn), sh(repo.repo, 'branch', '--list', BRANCH)]).toEqual([{ branch: null }, { landed: 'main' }, '']);

  conn.db.exec("UPDATE slices SET pr_state = 'open' WHERE id = 's3'");
  expect(await syncOpenPrStates({ conn, worktrees, run: fakeGitHub(() => ({ ok: false, reason: 'offline' })).run, now })).toEqual({ ok: false, reason: 'offline' });
});

test('milestone-guard-reconcile: only merged slices lower debt, later work stays on the milestone until direct landing', async () => {
  const base = commit(repo.repo, { 's1.txt': 'open()', 's2.txt': 'open()' });
  const origin = addOrigin(repo.root, repo.repo);
  let head = '';
  const github = fakeGitHub((args) => {
    if (args === 'auth status') return { ok: true, stdout: '' };
    if (args.startsWith('pr list --state all')) return { ok: true, stdout: JSON.stringify([{ number: 5, url: 'u5', state: 'MERGED', headRefName: BRANCH, headRefOid: head, baseRefName: 'main', mergeCommit: { oid: head } }]) };
    if (args.startsWith('pr list')) return { ok: true, stdout: '[]' };
    return args.startsWith('pr create') ? { ok: true, stdout: 'https://github.com/o/r/pull/5\n' } : undefined;
  });
  const db = join(repo.root, 'project.db');
  const conn = testProject(db);
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'milestone_branch', release_policy = 'auto_on_milestone' WHERE id = 1");
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const retest = () => Promise.resolve({ passed: true, summary: 'passed' });
  const deps = { conn, worktrees, run: github.run, now, retest };
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: new MergeQueue({ conn, worktrees, retest }) });
  /** Builds a slice from main in two commits and lands it on the milestone branch through the merge queue; returns the branch's tip. */
  const land = async (sliceId: string): Promise<string> => {
    addSlice(conn, sliceId);
    runner.start(sliceId, workflow('feature'));
    const build = await worktrees.createBuild(String(runtimeRow(conn, sliceId).run_id), `relay/${sliceId}`);
    commit(build.path, { [`${sliceId}.txt`]: 'draft' }, `${sliceId} draft`);
    commit(build.path, { [`${sliceId}.txt`]: sliceId }, sliceId);
    expect(await runner.run(sliceId)).toEqual({ status: 'done' });
    return sh(repo.repo, 'rev-parse', BRANCH);
  };
  const owners = new OwnersStore(conn);
  const initial = owners.saveApproved(0, base, [{ id: 'io', job: 'Storage', paths: ['shared.txt'], protectedPatterns: ['open('], pureRoots: [] }],
    new Map([['io', new Map([['open(', 2]])]]));
  head = await land('s1');
  expect(await landMilestoneBranch(deps, 'm1', 'pull_request', never)).toMatchObject({ ok: true });
  const later = await land('s2');
  expect(owners.read()).toEqual(initial);
  const { path: preview } = await worktrees.ensureMilestoneWorktree('m1', BRANCH, head);
  sh(origin, 'update-ref', 'refs/heads/main', head);

  expect(await syncOpenPrStates({ conn, worktrees, run: github.run, now })).toEqual({ ok: true, settled: 1, merged: { sliceIds: [], milestoneIds: ['m1'] }, waiting: [] });

  expect(owners.read()).toMatchObject({ base: head, rows: [{ counts: [{ current: 1, ceiling: 1 }] }] });
  expect([sh(repo.repo, 'rev-parse', BRANCH), read(preview, 's2.txt'), branchName(conn)]).toEqual([later, 's2', { branch: BRANCH }]);
  expect(conn.prepare('SELECT id, landed_branch AS landed, landed_from AS f, landed_to AS t FROM slices ORDER BY id').all()).toEqual([
    { id: 's1', landed: 'main', f: sh(repo.repo, 'rev-parse', `${head}^`), t: head }, { id: 's2', landed: BRANCH, f: head, t: later },
  ]);
  expect(conn.prepare("SELECT pr_state AS state FROM milestones WHERE id = 'm1'").get()).toEqual({ state: 'merged' });
  const merged = ['slice.completed', 'milestone.completed', 'slice.completed', 'milestone.completed', 'pr.merged'];
  expect(transitions(conn)).toEqual(merged);
  expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
  await worktrees.removeMilestoneWorktree('m1');
  expect(sh(repo.repo, 'branch', '--list', BRANCH)).toBe('');
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toMatchObject({ ok: false, reason: expect.stringContaining('Cannot verify') });
  expect(sh(repo.repo, 'branch', '--list', BRANCH)).toBe('');
  expect(conn.prepare("SELECT landed_branch FROM slices WHERE id = 's2'").get()).toEqual({ landed_branch: BRANCH });
  expect(transitions(conn)).toEqual(merged);
  expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
  sh(repo.repo, 'branch', BRANCH, later);
  // What is left still lands. Stop after the commit, before any driver prepares the release.
  expect(await landMilestoneBranch(deps, 'm1', 'direct', never)).toMatchObject({ ok: true, paths: ['s2.txt'] });
  expect(owners.read()).toMatchObject({ base: later, rows: [{ counts: [{ current: 0, ceiling: 0 }] }] });
  conn.db.close();
  const live = openProjectDatabase(db);
  try {
    expect(await syncOpenPrStates({ ...deps, conn: live, worktrees: testWorktrees(live, repo.root, repo.repo) })).toMatchObject({ settled: 0 });
    expect(transitions(live)).toEqual([...merged, 'milestone.landed', 'milestone.target_reached']);
    expect(live.prepare(`SELECT r.state, count(s.id) AS members FROM releases r LEFT JOIN slices s ON s.release_id = r.id
      GROUP BY r.id`).all()).toEqual([{ state: 'pending', members: 2 }]);
  } finally { live.db.close(); }
});

test('a sync looks up a tracked pull request older than the list, and keeps the one it cannot look up open, saying why', async () => {
  addOrigin(repo.root, repo.repo);
  const { conn, worktrees } = await milestone(fakeGitHub(() => undefined).run);
  addSlice(conn, 's2', 'completed');
  addSlice(conn, 's3', 'completed');
  conn.db.exec("UPDATE slices SET pr_number = 3, pr_state = 'open' WHERE id = 's2'; UPDATE slices SET pr_number = 4, pr_state = 'open' WHERE id = 's3'");
  const old = { number: 3, url: 'u3', state: 'CLOSED', headRefName: 'h3', baseRefName: 'main', mergeCommit: null };
  const github = fakeGitHub((args) => {
    if (args.startsWith('pr list --state all')) return { ok: true, stdout: '[]' };
    if (args.startsWith('pr view 3 ')) return { ok: true, stdout: JSON.stringify(old) };
    return args.startsWith('pr view 4 ') ? { ok: false, reason: 'HTTP 502' } : undefined;
  });
  expect(await syncOpenPrStates({ conn, worktrees, run: github.run, now })).toEqual({
    ok: true, settled: 1, merged: { sliceIds: [], milestoneIds: [] }, waiting: [{ id: 's3', reason: 'Pull request #4 could not be looked up on GitHub: HTTP 502' }],
  });
  expect(conn.prepare("SELECT id, pr_state AS state FROM slices WHERE id IN ('s2', 's3') ORDER BY id").all()).toEqual([{ id: 's2', state: 'closed' }, { id: 's3', state: 'open' }]);
});

test('a sync asked to always fast-forward brings a target left behind up to origin with no pull request open', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { deps } = await milestone(fakeGitHub(() => undefined).run);
  const remote = commit(repo.repo, { 'a.txt': 'open()' }, 'merged on GitHub');
  sh(repo.repo, 'push', '--quiet', 'origin', 'main');
  sh(repo.repo, 'reset', '--hard', '--quiet', 'HEAD^');
  expect(sh(origin, 'rev-parse', 'main')).toBe(remote);

  await syncOpenPrStates(deps);
  expect(sh(repo.repo, 'rev-parse', 'main')).not.toBe(remote);
  await syncOpenPrStates(deps, true);
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(remote);

  const owners = new OwnersStore(deps.conn);
  owners.saveApproved(0, remote, [{ id: 'io', job: 'Storage', paths: ['shared.txt'], protectedPatterns: ['open('], pureRoots: [] }],
    new Map([['io', new Map([['open(', 1]])]]));
  const advanced = commit(repo.repo, { 'a.txt': 'a' });
  sh(repo.repo, 'push', '--quiet', 'origin', 'main');
  expect(await syncOpenPrStates(deps, true)).toMatchObject({ ok: true });
  expect(owners.read()).toMatchObject({ base: advanced, rows: [{ counts: [{ current: 0, ceiling: 0 }] }] });
});

test('a merged pull request fast-forwards the local target (checked out or not), is recorded as where its slice landed, and names what merged', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { conn, worktrees } = await milestone(fakeGitHub(() => undefined).run);
  const clone = join(repo.root, 'clone');
  sh(repo.root, 'clone', '--quiet', origin, clone);
  sh(clone, 'config', 'user.name', 'GitHub');
  sh(clone, 'config', 'user.email', 'github@relay.invalid');
  const syncMerged = async (sliceId: string, number: number, file: string): Promise<{ result: unknown; from: string; to: string }> => {
    addSlice(conn, sliceId, 'completed');
    conn.db.exec(`UPDATE slices SET pr_number = ${number}, pr_state = 'open' WHERE id = '${sliceId}'`);
    const from = sh(repo.repo, 'rev-parse', 'main');
    const to = commit(clone, { [file]: file }, `squash ${file}`);
    sh(clone, 'push', '--quiet', 'origin', 'main');
    const list = JSON.stringify([20, number].map(n => ({
      number: n, url: `u${n}`, state: 'MERGED', headRefName: `h${n}`, headRefOid: to, baseRefName: 'main', mergeCommit: { oid: to },
    })));
    const github = fakeGitHub((args) => (args.startsWith('pr list --state all') ? { ok: true, stdout: list } : undefined));
    return { result: await syncOpenPrStates({ conn, worktrees, run: github.run, now }), from, to };
  };
  const landed = (id: string): unknown => conn.prepare('SELECT landed_from AS f, landed_to AS t, landed_paths_json AS p FROM slices WHERE id = ?').get(id);

  // main checked out in the repository: merged with its files.
  const first = await syncMerged('s2', 21, 'a.txt');
  expect(first.result).toEqual({ ok: true, settled: 1, merged: { sliceIds: ['s2'], milestoneIds: [] }, waiting: [] });
  expect([sh(repo.repo, 'rev-parse', 'main'), read(repo.repo, 'a.txt'), landed('s2')]).toEqual([first.to, 'a.txt', { f: first.from, t: first.to, p: '["a.txt"]' }]);

  // Not checked out anywhere: only the ref moves.
  sh(repo.repo, 'checkout', '--quiet', '-b', 'elsewhere');
  // A previously pushed commit pruned after a rewrite must not block the next PR.
  addSlice(conn, 'pruned', 'completed');
  conn.prepare("UPDATE slices SET pr_number = 20, pr_state = 'open', pr_pushed_sha = ? WHERE id = 'pruned'").run('e'.repeat(40));
  const second = await syncMerged('s3', 22, 'b.txt');
  expect(second.result).toEqual({
    ok: true, settled: 1, merged: { sliceIds: ['s3'], milestoneIds: [] },
    waiting: [{ id: 'pruned', reason: expect.stringContaining('pushed slice') }],
  });
  expect(conn.prepare("SELECT pr_state FROM slices WHERE id = 'pruned'").get()).toEqual({ pr_state: 'open' });
  expect([sh(repo.repo, 'rev-parse', 'main'), landed('s3')]).toEqual([second.to, { f: second.from, t: second.to, p: '["b.txt"]' }]);
});

test('a merged pull request stays open until the local target holds its merge commit, then settles', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const { conn, worktrees } = await milestone(fakeGitHub(() => undefined).run);
  addSlice(conn, 's2', 'completed');
  conn.db.exec(`UPDATE slices SET pr_number = 31, pr_state = 'open' WHERE id = 's2';
    UPDATE milestones SET pr_number = 32, pr_state = 'open' WHERE id = 'm1'`);
  const from = sh(repo.repo, 'rev-parse', 'main');
  const to = commit(repo.repo, { 'shared.txt': 'merged' }, 'merged on GitHub');
  sh(repo.repo, 'push', '--quiet', 'origin', 'main');
  sh(repo.repo, 'reset', '--hard', '--quiet', from);
  const headRefOid = sh(repo.repo, 'rev-parse', BRANCH);
  const row = (number: number) => ({ number, url: `u${number}`, state: 'MERGED', headRefName: number === 32 ? BRANCH : `h${number}`, headRefOid, baseRefName: 'main', mergeCommit: { oid: to } });
  const github = fakeGitHub((args) => (args.startsWith('pr list --state all') ? { ok: true, stdout: JSON.stringify([row(31), row(32)]) } : undefined));
  const sync = () => syncOpenPrStates({ conn, worktrees, run: github.run, now });
  const state = () => [
    conn.prepare("SELECT pr_state AS state, landed_branch AS landed, landed_from AS f FROM slices WHERE id = 's2'").get(),
    conn.prepare("SELECT pr_state AS state, branch_name AS branch FROM milestones WHERE id = 'm1'").get(),
    landedOf(conn),
  ];
  const unsettled = [{ state: 'open', landed: null, f: null }, { state: 'open', branch: BRANCH }, { landed: BRANCH }];
  const waitingFor = (why: string) => ({
    ok: true, settled: 0, merged: { sliceIds: [], milestoneIds: [] },
    waiting: [['s2', 31], ['m1', 32]].map(([id, number]) => ({
      id, reason: expect.stringContaining(`Pull request #${number} is merged on GitHub, but local main does not hold its merge commit yet. ${why}`) as string,
    })),
  });

  // The fetch fails.
  sh(repo.repo, 'remote', 'set-url', 'origin', join(repo.root, 'gone'));
  expect(await sync()).toEqual(waitingFor('Could not fetch main from origin'));
  expect(state()).toEqual(unsettled);

  // Fetched, but local changes block the fast-forward.
  sh(repo.repo, 'remote', 'set-url', 'origin', origin);
  writeFileSync(join(repo.repo, 'shared.txt'), 'local edit');
  expect(await sync()).toEqual(waitingFor('Could not fast-forward main'));
  expect(state()).toEqual(unsettled);

  // Fetched, but local main has commits of its own.
  sh(repo.repo, 'checkout', '--quiet', '--', 'shared.txt');
  commit(repo.repo, { 'own.txt': 'own' }, 'local only');
  expect(await sync()).toEqual(waitingFor('Local main has diverged from origin/main'));
  expect(state()).toEqual(unsettled);

  sh(repo.repo, 'reset', '--hard', '--quiet', from);
  conn.db.exec(`UPDATE project_settings SET release_policy = 'auto_on_milestone';
    CREATE TRIGGER reject_train BEFORE INSERT ON releases BEGIN SELECT raise(ABORT, 'no train'); END`);
  expect(await sync()).toMatchObject({ ok: false, reason: expect.stringContaining('no train') });
  expect(state()).toEqual(unsettled);
  expect(transitions(conn)).toEqual([]);
  expect(sh(repo.repo, 'rev-parse', BRANCH)).toBe(headRefOid);
  conn.db.exec('DROP TRIGGER reject_train');
  expect(await sync()).toEqual({ ok: true, settled: 2, merged: { sliceIds: ['s2'], milestoneIds: ['m1'] }, waiting: [] });
  expect(transitions(conn)).toEqual(['pr.merged', 'pr.merged', 'milestone.target_reached']);
  expect(conn.prepare('SELECT state FROM releases').all()).toEqual([{ state: 'pending' }]);
  expect(state()).toEqual([{ state: 'merged', landed: 'main', f: from }, { state: 'merged', branch: null }, { landed: 'main' }]);
});
