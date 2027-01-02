import { WORKER_CHECK_FILES } from '@relay-v3/contract';
import { BlobStore, EfficiencyStore, OwnersStore, openProjectDatabase, writeSetup, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { firstSliceCommit } from '../pipeline/assembled.fixture';
import { addSlice, drive, idleMergeQueue, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../pipeline/fixture';
import { addOrigin, colleaguePush, commit, fakeGitHub, read, sh, tempRepo, testWorktrees } from './fixture';
import { serializePublication } from './milestone-branch';
import { runCommand, type RunCommand } from './github';
import { liveAdapters, type LiveDeps } from '../pipeline/adapters';
import { RemoteJobError, type RemoteJobs } from '../pipeline/remote-jobs';
import { workRailSource } from '../views/work-rail';
import type { LeaseClient } from '../views/session';
import { PipelineCoordinator } from '../pipeline/coordinator';
import type { StepAdapter, StepContext } from '../pipeline/runner';
import { MergeQueue, reconcileAfterRestart, type Landed, type Worktree, type WorkflowRunner, type Worktrees } from '../index';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

const FLOW = workflow('feature');

/** Starts each slice and gives its run a build worktree from main holding `files[slice]`, committed. */
async function startBuilds(conn: SqlConnection, runner: WorkflowRunner, worktrees: Worktrees, files: Record<string, Record<string, string>>): Promise<void> {
  for (const [sliceId, changes] of Object.entries(files)) {
    addSlice(conn, sliceId);
    runner.start(sliceId, FLOW);
    const build = await worktrees.createBuild(String(runtimeRow(conn, sliceId).run_id), `relay/${sliceId}`);
    commit(build.path, changes, sliceId);
  }
}

/** What a re-test ran on: the build's branch, the files its tree held and whether its ignored install was there. */
interface Retested {
  readonly branch: string | null;
  readonly files: string[];
  readonly installed: boolean;
}

/**
 * A merge queue on `conn` whose re-test answers from `answers` (then passes), recording every re-test;
 * `during` runs inside each re-test, as a shutdown arriving mid-test would.
 */
function testQueue(conn: SqlConnection, worktrees: Worktrees, answers: boolean[] = [], during?: (context: StepContext) => void, run?: RunCommand):
  { queue: MergeQueue; retested: Retested[] } {
  const retested: Retested[] = [];
  const retest = (worktree: Worktree, context: StepContext): Promise<{ passed: boolean; summary: string }> => {
    retested.push({ branch: worktree.branch, files: sh(worktree.path, 'ls-files').split('\n'), installed: existsSync(join(worktree.path, 'node_modules')) });
    during?.(context);
    const passed = answers.shift() ?? true;
    return Promise.resolve({ passed, summary: passed ? 'passed' : '1 test failed' });
  };
  const queue = new MergeQueue({ conn, worktrees, retest, ...(run ? { run } : {}) });
  return { queue, retested };
}

/**
 * Advances `sliceId` to its merge and records a merge check that passed on its build as it stands, as one held for the
 * owner's sign-off leaves it: the next merge lands exactly that tip as tested.
 */
async function checkedAtMerge(conn: SqlConnection, runner: WorkflowRunner, worktrees: Worktrees, sliceId: string): Promise<void> {
  while (sliceRow(conn, sliceId).step !== 'merge') await runner.advance(sliceId);
  const runId = String(runtimeRow(conn, sliceId).run_id);
  const tip = sh(String(worktrees.buildFor(runId)?.path), 'rev-parse', 'HEAD');
  conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, config_json, head_commit, created_at, updated_at, ended_at)
    VALUES (?, ?, 'merge', 'merge', 1, 'ended', 'failed', '{"checked":true}', ?, 1, 1, 1)`).run(randomUUID(), runId, tip);
}

const lastError = (conn: SqlConnection, sliceId: string): unknown =>
  conn.prepare(`SELECT d.last_error AS error FROM step_dispatches AS d JOIN pipeline_runtime AS p ON p.run_id = d.run_id
    WHERE p.slice_id = ? AND d.step_name = 'merge' ORDER BY d.rowid DESC LIMIT 1`).get(sliceId);

test('the merge queue keeps FIFO order across a crash, holds a conflict, releases every position and never polls', async () => {
  const path = join(repo.root, 'project.db');
  const clock = testClock();
  const before = testProject(path);
  let reachedMerge: () => void = () => undefined;
  const atMerge = new Promise<void>((resolve) => (reachedMerge = resolve));
  const hangs: StepAdapter = { run: () => (reachedMerge(), new Promise(() => {})) };
  const doomed = testRunner(before, { ...scriptedAdapters().adapters, merge: hangs }, clock);
  // s1 and s2 change the same line, so whichever lands second conflicts; s3 touches its own file.
  await startBuilds(before, doomed, testWorktrees(before, repo.root, repo.repo), {
    s1: { 'shared.txt': 'one\nONE\nthree\n' }, s2: { 'shared.txt': 'one\nTWO\nthree\n' }, s3: { 's3.txt': 'three' },
  });
  void doomed.run('s1');
  await atMerge;
  expect(await doomed.run('s2')).toEqual({ status: 'waiting', until: null });
  expect(await doomed.run('s3')).toEqual({ status: 'waiting', until: null });
  before.db.close();

  const after = openProjectDatabase(path);
  reconcileAfterRestart(after, clock.now());
  const trees = testWorktrees(after, repo.root, repo.repo);
  const events: import('./events').RepoEvent[] = [];
  trees.events.on(event => events.push(event));
  const { queue, retested } = testQueue(after, trees);
  const runner = testRunner(after, { ...scriptedAdapters().adapters, merge: queue }, clock);
  const timers = [vi.spyOn(globalThis, 'setInterval'), vi.spyOn(globalThis, 'setTimeout')];
  const woken: string[] = [];
  queue.setScheduler((sliceId) => woken.push(sliceId));
  queue.resume();
  for (let next = 0; next < woken.length; next += 1) await runner.run(woken[next]!);

  // s2 gave way at once (s3 landed meanwhile), had each of its three conflict resolutions (scripted here, so nothing changed), re-entering the queue after each.
  expect(woken).toEqual(['s1', 's2', 's3', 's2']);
  // No project check is set: s3 is rebased and lands with no check run on it, claiming none.
  expect(landings(after).map((row) => row.sliceId)).toEqual(['s1', 's3']);
  expect(retested).toEqual([]);
  // A conflict its resolutions did not fix: held for the owner, with the file it conflicted on.
  expect(sliceRow(after, 's2')).toMatchObject({ state: 'active', step: 'merge', hold: { code: 'merge_failed', detail: { files: ['shared.txt'] } } });
  expect(lastError(after, 's2')).toEqual({ error: expect.stringContaining('Gave way in the merge queue') });
  expect(runtimeRow(after, 's2')).toMatchObject({ conflict_resolutions: 3 });
  expect(after.prepare('SELECT count(*) AS n FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL').get()).toEqual({ n: 0 });
  expect([read(repo.repo, 'shared.txt'), read(repo.repo, 's3.txt')]).toEqual(['one\nONE\nthree\n', 'three']);
  const [intervals, timeouts] = timers;
  expect(intervals).not.toHaveBeenCalled();
  // Nothing polls: the only timers are the silence and safety limits of git calls and the guardrail check, 30 seconds or more.
  expect(timeouts!.mock.calls.filter(([, ms]) => ms !== 30_000 && (ms ?? 0) < 60_000)).toEqual([]);
  expect(events).toContainEqual({ type: 'branch.moved', branch: 'main' });
  expect(events).toContainEqual(expect.objectContaining({ type: 'worktree.changed' }));
  after.db.close();
});

test('a tested build lands by fast-forward with no re-test; one behind a moved main is rebased and re-tested, keeping its install', async () => {
  const conn = testProject();
  const clock = testClock();
  commit(repo.repo, { '.gitignore': 'node_modules/\n' }, 'ignore installs');
  // The repository is not on main: main moves by its ref alone, and nothing checked out is touched.
  sh(repo.repo, 'checkout', '--quiet', '--detach');
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees, [false]);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } });
  const s1Tip = sh(String(worktrees.buildFor(String(runtimeRow(conn, 's1').run_id))?.path), 'rev-parse', 'HEAD');
  const s2Path = String(worktrees.buildFor(String(runtimeRow(conn, 's2').run_id))?.path);
  mkdirSync(join(s2Path, 'node_modules'));
  writeFileSync(join(s2Path, 'node_modules', 'dep.js'), 'installed');
  setCheck(conn);
  // Whether a merge is worth holding back for a neighbour: only once it has to be tested again, on a local branch.
  const shares = (id: string): Promise<boolean> => queue.awaitsSharedCheck(id, String(runtimeRow(conn, id).run_id), 'merge');
  await checkedAtMerge(conn, runner, worktrees, 's1');
  expect(await shares('s1')).toBe(false);

  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(s1Tip);
  expect(retested).toEqual([]);
  expect(await shares('s2')).toBe(true);
  setSettings(conn, "delivery_mode = 'pull_request'");
  expect(await shares('s2')).toBe(false);
  setSettings(conn, "delivery_mode = 'direct'");

  // main moved: the first re-test fails and nothing lands; the one rerun, at once, rebases again, its install still there, and lands.
  expect(await runner.run('s2')).toEqual({ status: 'done' });
  expect(conn.prepare("SELECT outcome, last_error AS error FROM step_dispatches WHERE step_name = 'merge' AND run_id = ? ORDER BY rowid")
    .all(String(runtimeRow(conn, 's2').run_id))).toEqual([
    { outcome: 'failed', error: 'Checks failed when re-tested before merging: 1 test failed' }, { outcome: 'succeeded', error: null },
  ]);
  const rebased = { branch: 'relay/s2', files: ['.gitignore', 'a.txt', 'b.txt', 'shared.txt'], installed: true };
  expect(retested).toEqual([rebased, rebased]);
  expect(landings(conn).map(({ sliceId, paths }) => ({ sliceId, paths })))
    .toEqual([{ sliceId: 's1', paths: ['a.txt'] }, { sliceId: 's2', paths: ['b.txt'] }]);
  expect(sh(repo.repo, 'rev-parse', 'main~1')).toBe(s1Tip);
  expect(read(repo.repo, 'a.txt')).toBeNull();
  expect(conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'build' AND removed_at IS NULL").get()).toEqual({ n: 0 });
});

test('a build rebased by a merge recovery its check has not confirmed is re-tested, never fast-forwarded as tested', async () => {
  const conn = testProject();
  setCheck(conn);
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' } });
  const runId = String(runtimeRow(conn, 's1').run_id);
  // main has not moved, but the recovery's rollback ref is still there: the tree on the branch was never tested.
  sh(repo.repo, 'update-ref', `refs/relay/pre-resolve/${runId}`, 'main');

  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  expect(retested).toHaveLength(1);
});

test('a manual commit added to a slice branch after its check passed is re-tested before landing, even on an unmoved main', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' } });
  const runId = String(runtimeRow(conn, 's1').run_id);
  await checkedAtMerge(conn, runner, worktrees, 's1');
  commit(String(worktrees.buildFor(runId)?.path), { 'manual.txt': 'm' }, 'manual');

  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(retested.map(({ files }) => files.includes('manual.txt'))).toEqual([true]);
});

test('with a project check, a build its workflow never tested is checked before it lands, even on an unmoved main', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees, [false]);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  addSlice(conn, 's1');
  runner.start('s1', FLOW);
  const runId = String(runtimeRow(conn, 's1').run_id);
  commit((await worktrees.createBuild(runId, 'relay/s1')).path, { 'a.txt': 'a' }, 's1');
  const main = sh(repo.repo, 'rev-parse', 'main');
  while (sliceRow(conn, 's1').step !== 'merge') await runner.advance('s1');
  expect(await queue.awaitsSharedCheck('s1', runId, 'merge')).toBe(true);

  // The first check fails and nothing lands; the next passes.
  await runner.advance('s1');
  expect([sh(repo.repo, 'rev-parse', 'main'), retested.length]).toEqual([main, 1]);
  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(retested).toHaveLength(2);
});

/** The merge dispatch's `$.mergeCheck` and `$.mergePhase`, as the live views read them. */
const mergeMarks = (conn: SqlConnection, sliceId: string): { mergeCheck: unknown; mergePhase: unknown }[] =>
  conn.prepare(`SELECT json_extract(d.config_json, '$.mergeCheck') AS c, json_extract(d.config_json, '$.mergePhase') AS p FROM step_dispatches AS d
    JOIN pipeline_runtime AS r ON r.run_id = d.run_id WHERE r.slice_id = ? AND d.step_name = 'merge' ORDER BY d.rowid`).all(sliceId)
    .map((row) => { const { c, p } = row as { c: string | null; p: string | null }; return { mergeCheck: c && JSON.parse(c), mergePhase: p }; });

function landings(conn: SqlConnection): Landed[] {
  const rows = conn.prepare(`SELECT id AS sliceId, landed_branch AS branch, landed_from AS "from", landed_to AS "to", landed_paths_json AS paths
    FROM slices WHERE landed_branch IS NOT NULL ORDER BY id`).all() as (Omit<Landed, 'paths'> & { paths: string })[];
  return rows.map(row => ({ ...row, paths: JSON.parse(row.paths) as string[] }));
}

/**
 * Follows `conn`'s committed changes as the live views do: each merge dispatch's phases in order, and each slice change
 * with its queue position then and whether a merge dispatch of its run existed (`dispatched`) or was still open (`merging`).
 */
function watchMerges(conn: ReturnType<typeof testProject>) {
  const firstLanding = firstSliceCommit(conn, () => {
    const rows = landings(conn);
    return rows.length ? rows : undefined;
  });
  const phases = new Map<string, { sliceId: string; seen: unknown[] }>();
  const queue: { sliceId: string; queued: boolean; dispatched: boolean; merging: boolean }[] = [];
  conn.onChange(({ table, entityId }) => {
    if (table === 'step_dispatches') {
      const row = conn.prepare(`SELECT r.slice_id AS sliceId, json_extract(d.config_json, '$.mergePhase') AS phase FROM step_dispatches AS d
        JOIN pipeline_runtime AS r ON r.run_id = d.run_id WHERE d.id = ?`).get(entityId) as { sliceId: string; phase: string | null } | undefined;
      if (!row?.phase) return;
      const entry = phases.get(String(entityId)) ?? { sliceId: row.sliceId, seen: [] };
      if (entry.seen.at(-1) !== row.phase) entry.seen.push(row.phase);
      phases.set(String(entityId), entry);
    } else if (table === 'slices') {
      const row = conn.prepare(`SELECT r.merge_queue_seq IS NOT NULL AS queued, count(d.id) AS dispatched, count(d.id) FILTER (WHERE d.ended_at IS NULL) AS merging
        FROM pipeline_runtime AS r LEFT JOIN step_dispatches AS d ON d.run_id = r.run_id AND d.step_name = 'merge' WHERE r.slice_id = ?`).get(entityId) as
        { queued: number | null; dispatched: number; merging: number };
      queue.push({ sliceId: String(entityId), queued: row.queued === 1, dispatched: row.dispatched > 0, merging: row.merging > 0 });
    }
  });
  return {
    firstLanding,
    phasesOf: (sliceId: string): unknown[][] => [...phases.values()].filter((each) => each.sliceId === sliceId).map((each) => each.seen),
    /** Whether the slice was announced as it took its queue position (before any merge of it) and as it gave it up (mid-merge). */
    announced: (sliceId: string): { took: boolean; freed: boolean } => ({
      took: queue.some((each) => each.sliceId === sliceId && each.queued && !each.dispatched),
      freed: queue.some((each) => each.sliceId === sliceId && !each.queued && each.merging),
    }),
  };
}

test('merge-basis-recorded: a failing check records whether it ran on the build as built or after a rebase, and phases follow the merge', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const checked: { phase: unknown; head: string }[] = [];
  const { queue } = testQueue(conn, worktrees, [false, false], (context) => {
    const path = String(worktrees.buildFor(context.runId)?.path);
    checked.push({ phase: mergeMarks(conn, context.sliceId).at(-1)?.mergePhase, head: sh(path, 'rev-parse', 'HEAD') });
  });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  const startUntested = async (sliceId: string, file: string): Promise<string> => {
    addSlice(conn, sliceId);
    runner.start(sliceId, FLOW);
    const { path } = await worktrees.createBuild(String(runtimeRow(conn, sliceId).run_id), `relay/${sliceId}`);
    commit(path, { [file]: file }, sliceId);
    // A merge commit in the build: a rebase would flatten it, so a check of the build as built must run on it untouched.
    sh(path, 'checkout', '--quiet', '-b', `side-${sliceId}`);
    commit(path, { [`side-${file}`]: file }, 'side');
    sh(path, 'checkout', '--quiet', `relay/${sliceId}`);
    sh(path, 'merge', '--quiet', '--no-ff', '-m', 'merge side', `side-${sliceId}`);
    while (sliceRow(conn, sliceId).step !== 'merge') await runner.advance(sliceId);
    return sh(path, 'rev-parse', 'HEAD');
  };
  const failureKinds = (): unknown[] => conn.prepare("SELECT failure_kind AS kind FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid").all();
  const s1Tip = await startUntested('s1', 'a.txt');
  await runner.advance('s1');
  expect(mergeMarks(conn, 's1')).toEqual([{ mergeCheck: { basis: 'as_built' }, mergePhase: 'checking' }]);
  expect(checked.at(-1)).toMatchObject({ phase: 'checking', head: s1Tip });

  await startUntested('s2', 'b.txt');
  commit(repo.repo, { 'moved.txt': 'm' }, 'moved on');
  const moved = sh(repo.repo, 'rev-parse', 'main');
  await runner.advance('s2');
  expect(mergeMarks(conn, 's2')).toEqual([{ mergeCheck: { basis: 'rebased' }, mergePhase: 'rechecking' }]);
  // Checked on the build replayed onto the moved main.
  expect(checked.at(-1)?.phase).toBe('rechecking');
  expect(sh(repo.repo, 'merge-base', moved, checked.at(-1)!.head)).toBe(moved);
  expect(failureKinds()).toEqual([{ kind: 'tests_failed' }, { kind: 'tests_failed' }]);
});

test('merge-queue-mandatory-guard, checks-off-no-batch: empty commands still enforce guardrails and disabled checks skip the batch', async () => {
  const conn = testProject();
  const migration = 'migrations/001_init.sql';
  commit(repo.repo, { [migration]: 'original' });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees);
  const paused = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  addSlice(conn, 'guard');
  paused.start('guard', workflow('feature', { onFailure: 'pause_owner' }));
  const build = await worktrees.createBuild(String(runtimeRow(conn, 'guard').run_id), 'relay/guard');
  commit(build.path, { [migration]: 'edited' });
  const rail = workRailSource(conn);
  const live = firstSliceCommit(conn, () => rail.load().active.find(row => row.sliceId === 'guard' && row.checksOff));
  expect(await paused.run('guard')).toEqual({ status: 'held' });
  expect(live()).toMatchObject({ currentStep: 'merge', hold: null, checksOff: true });
  expect(rail.load().active.find(row => row.sliceId === 'guard')).toMatchObject({
    checksOff: true, hold: { code: 'merge_failed', reason: 'The build fails a guardrail. Fix it on the slice’s branch, then retry the merge.' },
  });
  expect(sliceRow(conn, 'guard').hold?.detail).toMatchObject({ lastError: expect.stringContaining(migration) });
  expect(retested).toEqual([]);

  setCheck(conn);
  const off = { ...FLOW, steps: FLOW.steps.map((step) => (step.step_type === 'merge' ? { ...step, checkBeforeMerge: false } : step)) };
  const { runner, go } = await lineUp(conn, worktrees, queue, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } }, { flows: { s2: off } });

  await go();
  expect(await runner.run('s2')).toEqual({ status: 'done' });

  expect(retested.map(({ files }) => files.includes('b.txt'))).toEqual([false]);
  expect(conn.prepare("SELECT summary FROM step_dispatches WHERE step_name = 'merge' AND outcome = 'succeeded' ORDER BY rowid").all())
    .toEqual([{ summary: 'Tested again and merged' }, { summary: 'Merged without checks' }]);
  expect(mergeMarks(conn, 's2').at(-1)?.mergeCheck).toEqual({ basis: 'rebased' });
});

test.each(['docs', 'approved', 'PR fix'])('merge-queue-mandatory-guard blocks %s before checks or publication', async route => {
  const conn = testProject();
  setCheck(conn);
  const migration = 'migrations/001_notes.md';
  const base = commit(repo.repo, { [migration]: 'original' });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const fix = route === 'PR fix';
  const origin = fix ? addOrigin(repo.root, repo.repo) : null;
  const { run } = fakeGitHub(args => args.startsWith('pr view 43') ? {
    ok: true, stdout: '{"baseRefName":"main","headRefName":"feature","headRefOid":"6c5b4a","mergeCommit":null,"number":43,"state":"OPEN","url":"https://github.com/octo/widgets/pull/43"}',
  } : undefined);
  const { queue, retested } = testQueue(conn, worktrees, [], undefined, run);
  const merge = route === 'docs' ? liveOn(conn, worktrees).steps.merge : queue;
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge });
  addSlice(conn, 's');
  runner.start('s', workflow(route === 'docs' ? 'docs' : 'feature', { onFailure: 'pause_owner' }, { merge: { checkBeforeMerge: !fix } }));
  const build = await worktrees.createBuild(String(runtimeRow(conn, 's').run_id), 'relay/s');
  const tip = commit(build.path, { [migration]: 'edit' });
  if (route === 'approved') await checkedAtMerge(conn, runner, worktrees, 's');
  if (origin) {
    sh(repo.repo, 'push', '--quiet', 'origin', 'main:feature');
    colleaguePush(repo.root, repo.repo, origin, 'feature');
    conn.db.exec(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, pr_number, pr_branch, updated_at)
      VALUES ('l1', 'github', 'octo/widgets', 'pr_fix', '43', '#43', 'https://github.com/octo/widgets/pull/43', 'PR', 's', 43, 'feature', 1)`);
  }
  expect(await runner.run('s')).toEqual({ status: 'held' });
  expect(lastError(conn, 's')).toEqual({ error: expect.stringContaining(migration) });
  expect(mergeMarks(conn, 's').at(-1)?.mergeCheck).toEqual({
    basis: fix ? 'rebased' : 'as_built', guardKeys: [expect.stringMatching(/^guard:migration:/)],
  });
  expect(retested).toEqual([]);
  expect(conn.prepare('SELECT command FROM check_runs').all()).toEqual([]);
  expect(sh(build.path, 'rev-parse', 'HEAD')).toBe(tip);
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(base);
  if (origin) expect(sh(origin, 'show', `feature:${migration}`)).toBe('original');
});

test('merge-queue-mandatory-guard rechecks a candidate when an earlier project writer changes owners during tests', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const base = await worktrees.mainHead();
  let save: Promise<void> | undefined;
  const { queue, retested } = testQueue(conn, worktrees, [], () => {
    save ??= serializePublication(conn, async () => {
      const owner = { id: 'db', job: 'Storage', paths: ['shared.txt'], protectedPatterns: ['connect('], pureRoots: [] };
      new OwnersStore(conn).saveApproved(0, await worktrees.mainHead(), [owner], new Map([['db', new Map([['connect(', 0]])]]));
    });
  });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue });
  addSlice(conn, 's');
  runner.start('s', workflow('feature', { onFailure: 'pause_owner' }));
  const build = await worktrees.createBuild(String(runtimeRow(conn, 's').run_id), 'relay/s');
  commit(build.path, { client: 'connect(db)' });
  expect(await runner.run('s')).toEqual({ status: 'held' });
  await save;
  expect(retested).toHaveLength(1);
  expect(lastError(conn, 's')).toEqual({ error: expect.stringContaining('outside: client:1') });
  expect(await worktrees.mainHead()).toBe(base);
  expect(sh(build.path, 'branch', '--show-current')).toBe('relay/s');
});

test('a build with no commits is refused, and a shutdown mid-merge keeps the slice its place in the queue', async () => {
  const conn = testProject();
  setCheck(conn);
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  // The re-test stops the engine under itself, as `close()` interrupts every dispatch in flight.
  const { queue } = testQueue(conn, worktrees, [false], (context) => runner.interrupt(context.dispatchId, 'The engine stopped'));
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } });
  addSlice(conn, 'empty');
  runner.start('empty', FLOW);
  await worktrees.createBuild(String(runtimeRow(conn, 'empty').run_id), 'relay/empty');
  const main = sh(repo.repo, 'rev-parse', 'main');

  await runner.run('empty');
  expect(lastError(conn, 'empty')).toEqual({ error: expect.stringContaining('an empty build is not merged') });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);

  await checkedAtMerge(conn, runner, worktrees, 's1');
  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  // The interrupted dispatch settles at once; wait for the queue's own run (cut short by the abort) to end first.
  const merging = vi.spyOn(queue, 'run');
  await runner.run('s2');
  await Promise.allSettled(merging.mock.results.map(({ value }) => value as unknown));
  expect(runtimeRow(conn, 's2')).toMatchObject({ merge_queue_seq: expect.any(Number) });
  expect(landings(conn).map(({ sliceId }) => sliceId)).toEqual(['s1']);
  expect(sh(worktrees.buildFor(String(runtimeRow(conn, 's2').run_id))!.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('relay/s2');
});

test('work left uncommitted in a build is tested before it lands, again after a failed run, under the slice\'s title', async () => {
  const conn = testProject();
  setCheck(conn);
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  // main never moves: only the trailing edit calls for a re-test, and the first one fails.
  const { queue, retested } = testQueue(conn, worktrees, [false]);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' } });
  conn.prepare("UPDATE slices SET title = '  Ship   clean commits ' WHERE id = 's1'").run();
  writeFileSync(join(worktrees.buildFor(String(runtimeRow(conn, 's1').run_id))!.path, 'pending.txt'), 'uncommitted\n');

  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  expect(retested.map(({ files }) => files.includes('pending.txt'))).toEqual([true, true]);
  expect(sh(repo.repo, 'log', '-1', '--format=%s', 'main')).toBe('Ship clean commits');
  expect(sh(repo.repo, 'log', '-1', '--format=%b', 'main').trim()).toBe('Slice: s1');
});

test('a re-test is kept as the merge dispatch\'s check run; a failing one is repaired on the rebased build twice then holds, one that did not run holds at once', async () => {
  const conn = testProject();
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const checkCommand = (command: string): unknown => conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(command);
  checkCommand('echo merge retest broke; exit 3');
  const live = liveAdapters({
    conn, worktrees, blobs: new BlobStore(join(repo.root, 'blobs')), now: clock.now, snapshots: () => ({ workflows: null, agents: null, quota: null, config: null }),
    deployment: () => Promise.reject(new Error('no release here')), spawn: () => { throw new Error('no runner here'); }, tools: undefined as never,
  });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: live.mergeQueue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' }, s3: { 'c.txt': 'c' } });
  await checkedAtMerge(conn, runner, worktrees, 's1');
  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

  // The code's fault: kept with its exit code, kind and output, repaired on the rebased build and re-tested twice (never rerun blind), then held with the real error.
  expect(await runner.run('s2')).toEqual({ status: 'held' });
  expect(sliceRow(conn, 's2').hold).toMatchObject({
    code: 'escalation_exhausted', reason: expect.stringContaining('same check failed three times'),
    detail: { attempts: 3, repeatedClass: { lane: 'check' }, lastError: expect.stringContaining('merge retest broke') },
  });
  // The check could not run (a missing tool): no retry can fix that, so the owner is asked at once.
  checkCommand('echo no such tool; exit 127');
  expect(await runner.run('s3')).toEqual({ status: 'held' });
  expect(sliceRow(conn, 's3').hold).toMatchObject({ code: 'check_did_not_run' });

  const merges = conn.prepare(`SELECT d.id FROM step_dispatches AS d JOIN pipeline_runtime AS p ON p.run_id = d.run_id
    WHERE p.slice_id IN ('s2', 's3') AND d.step_name = 'merge' ORDER BY d.rowid`).all() as { id: string }[];
  expect(conn.prepare(`SELECT slice_id AS sliceId, dispatch_id AS dispatchId, outcome, exit_code AS exitCode, classification,
    output_hash IS NOT NULL AS kept FROM check_runs ORDER BY id`).all()).toEqual([
    ...merges.slice(0, -1).map(({ id }) => ({ sliceId: 's2', dispatchId: id, outcome: 'failed', exitCode: 3, classification: 'tests_failed', kept: 1 })),
    { sliceId: 's3', dispatchId: merges.at(-1)?.id, outcome: 'failed', exitCode: 127, classification: 'did_not_run', kept: 1 },
  ]);
  // s2: the first merge and one after each of its 2 rebase repairs; s3: its one merge
  expect(merges).toHaveLength(3 + 1);
  expect(sh(repo.repo, 'ls-tree', '--name-only', 'main')).not.toContain('b.txt');
});

test('main is only fast-forwarded from where it was tested against, and a checkout in the way is named', async () => {
  const conn = testProject();
  setCheck(conn);
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  let moved = '';
  const { queue } = testQueue(conn, worktrees, [], () => {
    if (!moved) moved = commit(repo.repo, { 'c.txt': 'c' }, 'someone else');
  });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'shared.txt': 'one\nONE\nthree\n' }, s2: { 'b.txt': 'b' } });
  const main = sh(repo.repo, 'rev-parse', 'main');

  await checkedAtMerge(conn, runner, worktrees, 's1');
  // The repository has main checked out with an uncommitted edit the landing would overwrite.
  writeFileSync(join(repo.repo, 'shared.txt'), 'local edit\n');
  expect(await runner.run('s1')).toMatchObject({ status: 'waiting' });
  expect(lastError(conn, 's1')).toEqual({ error: expect.stringContaining('local changes in the way? commit or discard them') });
  expect([sh(repo.repo, 'rev-parse', 'main'), read(repo.repo, 'shared.txt')]).toEqual([main, 'local edit\n']);
  sh(repo.repo, 'checkout', '--', 'shared.txt');
  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });

  // main moves on while s2 is re-tested: it is not clobbered, and the merge runs again on the new main.
  expect(await drive(runner, clock, 's2')).toEqual({ status: 'done' });
  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE run_id = ? AND step_name = 'merge' ORDER BY rowid")
    .all(String(runtimeRow(conn, 's2').run_id))).toEqual([{ outcome: 'interrupted' }, { outcome: 'succeeded' }]);
  expect(sh(repo.repo, 'rev-parse', 'main~1')).toBe(moved);
  expect(landings(conn).map(({ sliceId }) => sliceId)).toEqual(['s1', 's2']);
});

test('a landing is kept on its slice, and its revert names what it landed, in a follow-up milestone once released', async () => {
  const conn = testProject();
  const clock = testClock();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  const pipeline = new PipelineCoordinator({
    conn, steps: scriptedAdapters().adapters, worktrees, mergeQueue: queue, settled: () => Promise.resolve(), now: clock.now,
    snapshots: () => ({ workflows: null, agents: null, quota: null, config: null }),
    release: { notes: () => Promise.resolve({ notes: '', version: '1' }), check: () => Promise.resolve(), publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) } },
  });
  const first = firstSliceCommit(conn, () => landings(conn)[0]);
  const from = sh(repo.repo, 'rev-parse', 'main');
  await startBuilds(conn, runner, worktrees, { s1: { 'src/a.txt': 'a' } });
  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  const to = sh(repo.repo, 'rev-parse', 'main');

  expect(first()).toEqual({ sliceId: 's1', branch: 'main', from, to, paths: ['src/a.txt'] });
  const revert = async (): Promise<{ milestone: string; spec: string }> => {
    const { sliceId } = await pipeline.handlers['pipeline.revert']({ sliceId: 's1' as never });
    return conn.prepare('SELECT m.title AS milestone, s.spec_markdown AS spec FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?')
      .get(sliceId) as { milestone: string; spec: string };
  };
  expect(await revert()).toEqual({ milestone: 'Engine', spec: expect.stringContaining(`${from}..${to}, changing:\n- src/a.txt`) });
  conn.prepare("UPDATE slices SET state = 'released' WHERE milestone_id = 'm1'").run();
  expect(await revert()).toMatchObject({ milestone: 'Follow-up: Engine' });
});

const slice = (conn: SqlConnection, id: string): unknown =>
  conn.prepare('SELECT delivery_branch AS branch, pr_number AS number, pr_url AS url, pr_state AS state, landed_branch AS landed FROM slices WHERE id = ?').get(id);
const setSettings = (conn: SqlConnection, set: string): unknown => conn.db.exec(`UPDATE project_settings SET ${set} WHERE id = 1`);

test('auto-push-merge-and-batch, auto-push-failure-safe: a direct merge records the target branch and pushes it to origin, unless off or there is none', async () => {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  const merge = async (sliceId: string, before?: () => void): Promise<string> => {
    await startBuilds(conn, runner, worktrees, { [sliceId]: { [`${sliceId}.txt`]: sliceId } });
    before?.();
    expect(await runner.run(sliceId)).toEqual({ status: 'done' });
    return (conn.prepare("SELECT summary FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid DESC LIMIT 1").get() as { summary: string }).summary;
  };

  // No project check is set: nothing is checked, so no landing claims a pass.
  expect(await merge('s1')).toBe('Merged without checks');
  expect(slice(conn, 's1')).toMatchObject({ landed: 'main', state: null, number: null });

  const origin = addOrigin(repo.root, repo.repo);
  expect(await merge('s2')).toBe('Merged without checks');
  const pushed = sh(repo.repo, 'rev-parse', 'main');
  expect(sh(origin, 'rev-parse', 'main')).toBe(pushed);

  setSettings(conn, 'auto_push = 0');
  expect(await merge('s3')).toBe('Merged without checks');
  expect(sh(origin, 'rev-parse', 'main')).toBe(pushed);

  // Someone else's commit on origin: the push is rejected, never forced, and the local merge stands.
  setSettings(conn, 'auto_push = 1');
  const theirs = colleaguePush(repo.root, repo.repo, origin, 'main');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  expect(await merge('s4')).toMatch(/^Merged without checks\. Warning: merged locally, but main could not be pushed to origin \(.*rejected/);
  expect([sh(origin, 'rev-parse', 'main'), read(repo.repo, 's4.txt'), sliceRow(conn, 's4').hold]).toEqual([theirs, 's4', null]);

  // main already holds the build (landed before a restart): settled without a check, and still says so.
  expect(await merge('s5', () => sh(repo.repo, 'merge', '--quiet', '--ff-only', 'relay/s5'))).toMatch(/^Merged without checks/);
});

test('pull_request mode pushes the slice, opens, edits and auto-merges its pull request, and moves main only to what GitHub merged at once', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'pull_request'");
  let existing = false;
  let autoReply: { ok: true; stdout: string } | { ok: false; reason: string } = { ok: true, stdout: '' };
  // GitHub's squash merge, as another clone pushing its result to origin's main.
  const github = join(repo.root, 'github');
  sh(repo.root, 'clone', '--quiet', origin, github);
  sh(github, 'config', 'user.name', 'GitHub');
  sh(github, 'config', 'user.email', 'github@relay.invalid');
  const fileByPull = { 9: 'c', 10: 'e', 11: 'f' };
  let number: keyof typeof fileByPull = 9;
  const { run: githubRun, calls } = fakeGitHub((args) => {
    if (args === `pr merge ${number} --squash --delete-branch`) {
      if (number === 9) commit(github, { 'teammate.txt': 'other work' }, 'Intervening change');
      const file = fileByPull[number];
      commit(github, { [`${file}.txt`]: file }, `${file} (#${number})`);
      sh(github, 'push', '--quiet', 'origin', 'main');
      if (number === 10) sh(repo.repo, 'pull', '--quiet', '--ff-only', 'origin', 'main');
      return { ok: true, stdout: '' };
    }
    if (args.startsWith(`pr view ${number} `)) {
      if (number === 11) return { ok: false, reason: 'HTTP 502' };
      const headRefName = number === 9 ? 'quick/slice-s3' : 'quick/slice-s5';
      return { ok: true, stdout: JSON.stringify({
        baseRefName: 'main', headRefName, headRefOid: sh(origin, 'rev-parse', headRefName),
        mergeCommit: { oid: sh(github, 'rev-parse', 'HEAD') }, number, state: 'MERGED', url: `https://github.com/o/r/pull/${number}`,
      }) };
    }
    if (args.startsWith('pr list')) return { ok: true, stdout: existing
      ? `[{"isCrossRepository":false,"number":${number},"url":"https://github.com/o/r/pull/${number}"}]` : '[]' };
    if (args.startsWith('pr create')) return { ok: true, stdout: 'https://github.com/o/r/pull/7\n' };
    if (args.includes('--auto')) return autoReply;
    return { ok: true, stdout: '' };
  });
  let interruptAt: string | undefined;
  let dispatch: ReturnType<WorkflowRunner['run']>;
  const run: RunCommand = async (...command) => {
    const reply = await githubRun(...command);
    if (interruptAt && command[1].join(' ').startsWith(interruptAt)) {
      runner.interrupt(openMerge(), 'The merge step timed out');
      await dispatch;
    }
    return reply;
  };
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees, [], undefined, run);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  const watched = watchMerges(conn);
  const openMerge = (): string => (conn.prepare("SELECT id FROM step_dispatches WHERE step_name = 'merge' AND ended_at IS NULL").get() as { id: string }).id;
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' }, s3: { 'c.txt': 'c' }, s4: { 'd.txt': 'd' } });
  const summaryOf = (sliceId: string): unknown => conn.prepare(`SELECT d.summary FROM step_dispatches AS d
    JOIN pipeline_runtime AS r ON r.run_id = d.run_id WHERE r.slice_id = ? AND d.step_name = 'merge' ORDER BY d.rowid DESC LIMIT 1`).get(sliceId);

  // Manual merge: the pull request is opened and stays open.
  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(slice(conn, 's1')).toEqual({ branch: 'quick/slice-s1', number: 7, url: 'https://github.com/o/r/pull/7', state: 'open', landed: null });
  // No project check is set: the open pull request says so, and its merge phases ran in order.
  expect(summaryOf('s1')).toEqual({ summary: 'Opened pull request #7; the project check was skipped' });
  expect(watched.phasesOf('s1')).toEqual([['pushing', 'opening_pr']]);
  expect(watched.announced('s1')).toEqual({ took: true, freed: true });
  expect(sh(origin, 'log', '-1', '--format=%s', 'quick/slice-s1')).toBe('s1');
  expect(conn.prepare("SELECT pr_pushed_sha AS sha FROM slices WHERE id = 's1'").get()).toEqual({ sha: sh(origin, 'rev-parse', 'quick/slice-s1') });
  expect(calls).toContain('git fetch origin main');
  expect(calls.some((call) => call.startsWith('gh pr create --head quick/slice-s1 --base main'))).toBe(true);

  // Auto-merge in a repository that refuses it: noted, not failed.
  setSettings(conn, "pr_merge_mode = 'auto'");
  autoReply = { ok: false, reason: 'Auto merge is not allowed for this repository' };
  expect(await runner.run('s2')).toEqual({ status: 'done' });
  expect(slice(conn, 's2')).toMatchObject({ number: 7, state: 'open', landed: null });

  // An open pull request is edited; nothing left to wait for merges it at once, which lands the slice on the target.
  existing = true;
  autoReply = { ok: false, reason: 'Pull request is in clean status' };
  const afterAuto = calls.length;
  expect(await runner.run('s3')).toEqual({ status: 'done' });
  expect(calls.slice(afterAuto).some((call) => call.startsWith('gh pr edit 9'))).toBe(true);
  expect(calls.slice(afterAuto)).toContain('gh pr merge 9 --squash --delete-branch');
  expect(slice(conn, 's3')).toMatchObject({ number: 9, state: 'merged', landed: 'main' });
  expect(summaryOf('s3')).toEqual({ summary: 'Merged without checks in pull request #9' });

  // Fetched and fast-forwarded (main is checked out, so its files follow), and recorded as where the slice landed.
  const merged = sh(github, 'rev-parse', 'HEAD');
  expect([sh(repo.repo, 'rev-parse', 'main'), read(repo.repo, 'c.txt')]).toEqual([merged, 'c']);
  expect(watched.firstLanding()).toEqual([{ sliceId: 's3', branch: 'main', from: sh(github, 'rev-parse', 'HEAD^'), to: merged, paths: ['c.txt'] }]);
  expect(sh(repo.repo, 'branch', '--list', 'quick/slice-*')).toBe('');
  expect(worktrees.buildFor(String(runtimeRow(conn, 's1').run_id))).toBeUndefined();

  // The target may already contain the squash when the queue fetches it.
  number = 10;
  await startBuilds(conn, runner, worktrees, { s5: { 'e.txt': 'e' } });
  const synced = firstSliceCommit(conn, () => landings(conn).find(row => row.sliceId === 's5'));
  expect(await runner.run('s5')).toEqual({ status: 'done' });
  expect(slice(conn, 's5')).toMatchObject({ number, state: 'merged', landed: 'main' });
  expect(synced()).toEqual({ sliceId: 's5', branch: 'main', from: merged, to: sh(github, 'rev-parse', 'HEAD'), paths: ['e.txt'] });

  // Even a successful fast-forward cannot prove which commit belongs to an unreadable PR.
  number = 11;
  await startBuilds(conn, runner, worktrees, { s6: { 'f.txt': 'f' } });
  expect(await runner.run('s6')).toEqual({ status: 'done' });
  expect(slice(conn, 's6')).toMatchObject({ number, state: 'open', landed: null });

  // Hold each response until the watchdog has closed the dispatch, including both list outcomes.
  const merging = vi.spyOn(queue, 'run');
  for (const [pending, found] of [['pr create', false], ['pr list', false], ['pr list', true], ['pr merge 7 --auto', false]] as const) {
    existing = found;
    interruptAt = pending;
    const before = calls.length;
    dispatch = runner.run('s4');
    await dispatch;
    await Promise.allSettled([merging.mock.results.at(-1)?.value as unknown]);
    expect.soft(calls.slice(before).at(-1)).toEqual(expect.stringContaining(`gh ${pending}`));
    expect(conn.prepare("SELECT pr_pushed_sha AS sha FROM slices WHERE id = 's4'").get()).toEqual({ sha: sh(origin, 'rev-parse', 'quick/slice-s4') });
  }
});

test('a pull request GitHub merges at once stays open while local changes keep its commits off the local target', async () => {
  addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'pull_request', pr_merge_mode = 'auto'");
  const main = sh(repo.repo, 'rev-parse', 'main');
  const { run } = fakeGitHub((args) => {
    if (args.startsWith('pr list')) return { ok: true, stdout: '[]' };
    if (args.startsWith('pr create')) return { ok: true, stdout: 'https://github.com/o/r/pull/7\n' };
    if (args.includes('--auto')) return { ok: false, reason: 'Pull request is in clean status' };
    sh(repo.repo, 'push', '--quiet', 'origin', 'origin/quick/slice-s1:main');
    return { ok: true, stdout: '' };
  });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees, [], undefined, run);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' } });
  writeFileSync(join(repo.repo, 'a.txt'), 'local edit');

  expect(await runner.run('s1')).toEqual({ status: 'done' });

  expect(slice(conn, 's1')).toMatchObject({ number: 7, state: 'open', landed: null });
  expect([sh(repo.repo, 'rev-parse', 'main'), landings(conn).filter((row) => row.branch === 'main')]).toEqual([main, []]);
});

test('re-delivering a slice refuses to overwrite a colleague’s commit on its pull request branch, even once fetched', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'pull_request'");
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees, [], undefined, fakeGitHub(() => undefined).run);
  const clock = testClock();
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' } });
  sh(repo.repo, 'push', '--quiet', 'origin', 'main:refs/heads/quick/slice-s1');
  conn.prepare("UPDATE slices SET pr_number = 7, pr_pushed_sha = ? WHERE id = 's1'").run(sh(origin, 'rev-parse', 'quick/slice-s1'));
  const theirs = colleaguePush(repo.root, repo.repo, origin, 'quick/slice-s1');

  await drive(runner, clock, 's1');

  expect(lastError(conn, 's1')).toEqual({ error: expect.stringContaining('changes Relay did not push') });
  expect(sh(origin, 'rev-parse', 'quick/slice-s1')).toBe(theirs);
});

test('pull_request mode rebases a build onto origin/main, re-tests it, and gives way on a conflict', async () => {
  const origin = addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setCheck(conn);
  setSettings(conn, "delivery_mode = 'pull_request'");
  const { run } = fakeGitHub((args) => (args.startsWith('pr list') ? { ok: true, stdout: '[]' } : { ok: true, stdout: 'https://github.com/o/r/pull/3\n' }));
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees, [], undefined, run);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'shared.txt': 'one\nTWO\nthree\n' } });
  // Someone else's work reaches origin/main only: the local main stays behind it.
  const other = join(repo.root, 'other');
  sh(repo.root, 'clone', '--quiet', origin, other);
  sh(other, 'config', 'user.name', 'Other');
  sh(other, 'config', 'user.email', 'other@relay.invalid');
  commit(other, { 'shared.txt': 'one\nOTHER\nthree\n' }, 'theirs');
  sh(other, 'push', '--quiet', 'origin', 'main');

  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(retested.map((r) => r.files)).toEqual([['a.txt', 'shared.txt']]);
  expect(sh(origin, 'log', '-2', '--format=%s', 'quick/slice-s1')).toBe('s1\ntheirs');
  expect(await runner.run('s2')).toMatchObject({ status: 'held' });
  expect(lastError(conn, 's2')).toEqual({ error: expect.stringContaining('Gave way in the merge queue') });
  expect(slice(conn, 's2')).toMatchObject({ number: null });
});

test('milestone_branch mode lands slices one after another on the milestone branch, its preview worktree following, and main stays put', async () => {
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'milestone_branch'");
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, retested } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } });
  const main = sh(repo.repo, 'rev-parse', 'main');
  await checkedAtMerge(conn, runner, worktrees, 's1');

  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(await runner.run('s2')).toEqual({ status: 'done' });
  const preview = (await worktrees.ensureMilestoneWorktree('m1', 'milestone-m1/engine', main)).path;
  expect(sh(repo.repo, 'log', '--format=%s', 'milestone-m1/engine', '-2')).toBe('s2\ns1');
  expect([read(preview, 'a.txt'), read(preview, 'b.txt')]).toEqual(['a', 'b']);
  // s2 was built before s1 reached the milestone branch, so it was rebased and tested on it.
  expect(retested.map((r) => r.files)).toEqual([['a.txt', 'b.txt', 'shared.txt']]);
  expect(conn.prepare("SELECT branch_name AS branch FROM milestones WHERE id = 'm1'").get()).toEqual({ branch: 'milestone-m1/engine' });
  expect(slice(conn, 's2')).toMatchObject({ landed: 'milestone-m1/engine' });
  expect([sh(repo.repo, 'rev-parse', 'main'), landings(conn).filter((row) => row.branch === 'main')]).toEqual([main, []]);
});

/** A committed build for a standalone quick task `q`: a slice in no milestone. */
async function startQuick(conn: SqlConnection, runner: WorkflowRunner, worktrees: Worktrees): Promise<void> {
  addSlice(conn, 'q');
  conn.prepare("UPDATE slices SET milestone_id = NULL, title = 'Fix the header', spec_markdown = 'Stop the header wrapping' WHERE id = 'q'").run();
  runner.start('q', FLOW);
  const build = await worktrees.createBuild(String(runtimeRow(conn, 'q').run_id), 'relay/q');
  writeFileSync(join(build.path, 'q.txt'), 'q');
}

test('a quick task merges straight onto the target branch in a direct project, under its own title', async () => {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startQuick(conn, runner, worktrees);

  expect(await runner.run('q')).toEqual({ status: 'done' });
  expect(sh(repo.repo, 'log', '-1', '--format=%s', 'main')).toBe('Fix the header');
  expect(landings(conn).map(({ sliceId }) => sliceId)).toEqual(['q']);
});

test.each(['pull_request', 'milestone_branch'])('a quick task in a %s project opens its own pull request, leaving the target branch alone', async (mode) => {
  addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setSettings(conn, `delivery_mode = '${mode}'`);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const bodies: (string | undefined)[] = [];
  const github = fakeGitHub((args) => ({ ok: true, stdout: args.startsWith('pr list') ? '[]' : 'https://github.com/o/r/pull/7\n' }));
  const run: RunCommand = (command, args, cwd, input) => (input === undefined ? undefined : bodies.push(input), github.run(command, args, cwd, input));
  const { queue } = testQueue(conn, worktrees, [], undefined, run);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startQuick(conn, runner, worktrees);
  const main = sh(repo.repo, 'rev-parse', 'main');

  expect(await runner.run('q')).toEqual({ status: 'done' });
  expect(github.calls).toContainEqual(expect.stringContaining('pr create --head quick/fix-the-header --base main --title Fix the header'));
  expect(bodies).toEqual(['Stop the header wrapping\n\nSlice: q\n\nOpened by Relay.']);
  expect(conn.prepare("SELECT pr_number AS pr, pr_state AS state FROM slices WHERE id = 'q'").get()).toEqual({ pr: 7, state: 'open' });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);
});

test('a pull request goes out on its build\'s human-friendly branch, and a retry keeps the branch saved on the slice, even an old relay/ one', async () => {
  addOrigin(repo.root, repo.repo);
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'pull_request'");
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const github = fakeGitHub((args) => ({ ok: true, stdout: args.startsWith('pr list') ? '[]' : 'https://github.com/o/r/pull/7\n' }));
  const { queue } = testQueue(conn, worktrees, [], undefined, github.run);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, testClock());
  await startQuick(conn, runner, worktrees);
  conn.prepare("UPDATE slices SET delivery_branch = 'relay/slice-q' WHERE id = 'q'").run();

  expect(await runner.run('q')).toEqual({ status: 'done' });
  expect(github.calls).toContainEqual(expect.stringContaining('pr create --head relay/slice-q --base main'));
  expect(conn.prepare("SELECT delivery_branch AS branch FROM slices WHERE id = 'q'").get()).toEqual({ branch: 'relay/slice-q' });

  // A milestone slice linked to a ticket, built (as `workplace` names it) on `M42/ENG-1/...`: its pull request uses that
  // very branch, never a `-2` copy picked past the build's own still-checked-out branch.
  conn.db.exec(`UPDATE milestones SET code = 'M42' WHERE id = 'm1'`);
  addSlice(conn, 's1');
  conn.db.exec(`INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, slice_id, milestone_id, updated_at)
    VALUES ('t1', 'jira', 'ENG', 'ticket', 'x1', 'ENG-1', 'u', 't', 's1', NULL, 1)`);
  runner.start('s1', FLOW);
  const build = await worktrees.createBuild(String(runtimeRow(conn, 's1').run_id), 'M42/ENG-1/slice-s1');
  commit(build.path, { 'a.txt': 'a' }, 's1');
  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(github.calls).toContainEqual(expect.stringContaining('pr create --head M42/ENG-1/slice-s1 --base main'));
  expect(conn.prepare("SELECT delivery_branch AS branch FROM slices WHERE id = 's1'").get()).toEqual({ branch: 'M42/ENG-1/slice-s1' });
});

test('a quick task that cannot open a pull request in a milestone_branch project holds with what to do', async () => {
  const conn = testProject();
  setSettings(conn, "delivery_mode = 'milestone_branch'");
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  // No origin remote, so the push fails.
  const { queue } = testQueue(conn, worktrees);
  const clock = testClock();
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startQuick(conn, runner, worktrees);
  const main = sh(repo.repo, 'rev-parse', 'main');

  await drive(runner, clock, 'q');
  expect(sliceRow(conn, 'q')).toMatchObject({ hold: { code: 'merge_failed' } });
  expect(lastError(conn, 'q')).toEqual({ error: expect.stringMatching(/needs its own pull request.*then retry\. Could not push/s) });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);
});

/**
 * Starts each slice on its workflow with a build holding its files, lines them all up at the merge step behind the first
 * before it merges, then lets the merge queue go. Main (or `lands`) moves on first, so the head has to be tested again.
 */
async function lineUp(
  conn: SqlConnection, worktrees: Worktrees, merge: StepAdapter, slices: Record<string, Record<string, string>>,
  { flows = {}, lands = repo.repo }: { flows?: Record<string, typeof FLOW>; lands?: string } = {},
) {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const gated: StepAdapter = { run: async (context) => (await opened, merge.run(context)) };
  const clock = testClock();
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: gated }, clock);
  for (const [sliceId, files] of Object.entries(slices)) {
    addSlice(conn, sliceId);
    if (sliceId.startsWith('q')) conn.prepare('UPDATE slices SET milestone_id = NULL WHERE id = ?').run(sliceId);
    runner.start(sliceId, flows[sliceId] ?? FLOW);
    commit((await worktrees.createBuild(String(runtimeRow(conn, sliceId).run_id), `relay/${sliceId}`)).path, files, sliceId);
  }
  commit(lands, { 'moved.txt': 'm' }, 'moved on');
  const [head, ...rest] = Object.keys(slices);
  while (sliceRow(conn, head!).step !== 'merge') await runner.advance(head!);
  const first = runner.advance(head!);
  for (const sliceId of rest) await runner.run(sliceId);
  return { runner, clock, go: () => (open(), first) };
}

const liveOn = (conn: SqlConnection, worktrees: Worktrees, remote: Pick<LiveDeps, 'remoteJobs' | 'leases'> = {}) => liveAdapters({
  ...remote, conn, worktrees, blobs: new BlobStore(join(repo.root, 'blobs')), now: () => 5, snapshots: () => ({ workflows: null, agents: null, quota: null, config: null }),
  deployment: () => Promise.reject(new Error('no release here')), spawn: () => { throw new Error('no runner here'); }, tools: undefined as never,
});
const setCheck = (conn: SqlConnection, command = 'true'): unknown => conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(command);
const merges = (conn: SqlConnection, sliceId: string): unknown[] => conn.prepare(`SELECT d.outcome FROM step_dispatches AS d JOIN pipeline_runtime AS p
  ON p.run_id = d.run_id WHERE p.slice_id = ? AND d.step_name = 'merge' ORDER BY d.rowid`).all(sliceId).map((row) => (row as { outcome: string }).outcome);

test.each(['direct', 'milestone_branch'])('slices queued on one %s lane merge in one check run, recorded once on the head', async (mode) => {
  const conn = testProject();
  setSettings(conn, `delivery_mode = '${mode}'`);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const preview = mode === 'direct' ? repo.repo : (await worktrees.ensureMilestoneWorktree('m1', 'milestone-m1/engine', sh(repo.repo, 'rev-parse', 'main'))).path;
  const branch = mode === 'direct' ? 'main' : 'milestone-m1/engine';
  if (mode === 'milestone_branch') conn.prepare("UPDATE milestones SET branch_name = ? WHERE id = 'm1'").run(branch);
  const seen = join(repo.root, 'checked');
  // Each setup logs the slice files its tree holds; the check copies that log, so it shows what had run by then.
  const setups = join(repo.root, 'setups');
  conn.transaction(() => writeSetup(conn, { workspaceCommand: `echo $(ls a.txt package-lock.json 2>/dev/null) >> '${setups}'` }));
  setCheck(conn, `cat "$RELAY_CHANGED_FILES" >> '${seen}' && cp '${setups}' '${setups}.at-check'`);
  const live = liveOn(conn, worktrees);
  // A quick task in a milestone-branch project goes by pull request, so it is never stacked onto the milestone's slices.
  const quick: Record<string, Record<string, string>> = mode === 'direct' ? {} : { q: { 'q.txt': 'q' } };
  const origin = addOrigin(repo.root, repo.repo);
  sh(origin, 'config', 'core.logAllRefUpdates', 'always');
  const watched = watchMerges(conn);
  const { runner, go } = await lineUp(conn, worktrees, live.steps.merge, { s1: { 'a.txt': 'a' }, s2: { 'package-lock.json': 'b' }, ...quick }, { lands: preview });
  // Both took their queue positions before any merge ran, and live views heard of each at once.
  expect([watched.announced('s1').took, watched.announced('s2').took]).toEqual([true, true]);

  await go();
  expect(await runner.run('s2')).toEqual({ status: 'done' });

  expect(read(repo.root, 'checked')!.split(/[\0\s]+/).filter(Boolean)).toEqual(['a.txt', 'package-lock.json']);
  // A follower changing a lockfile still joins; the stacked tree is set up exactly once, before its check, and never again.
  const stacked = (log: string): number => read(repo.root, log)!.split('\n').filter((line) => line === 'a.txt package-lock.json').length;
  expect([stacked('setups.at-check'), stacked('setups')]).toEqual([1, 1]);
  // The head's merge moves through each phase in order; s2, landed by it, settles with none and frees its place.
  expect(watched.phasesOf('s1')).toEqual([['rebasing', 'batch_checking', 'landing', 'pushing']]);
  expect(watched.phasesOf('s2')).toEqual([]);
  expect([watched.announced('s1').freed, watched.announced('s2').freed]).toEqual([true, true]);
  expect(sh(repo.repo, 'log', '--format=%s', '-3', branch)).toBe('s2\ns1\nmoved on');
  expect(conn.prepare('SELECT slice_id AS sliceId FROM check_runs').all()).toEqual([{ sliceId: 's1' }]);
  expect(new EfficiencyStore(conn).checkStats({ since: 0, until: 10 })).toMatchObject([{ phase: 'merge_retest', runs: 1 }]);
  // The first committed branch change already contains both contiguous ranges.
  const [to, middle, from] = sh(repo.repo, 'rev-list', '-3', branch).split('\n');
  expect(watched.firstLanding()).toEqual([
    { sliceId: 's1', branch, from, to: middle, paths: ['a.txt'] },
    { sliceId: 's2', branch, from: middle, to, paths: ['package-lock.json'] },
  ]);
  expect(conn.prepare("SELECT summary FROM step_dispatches WHERE step_name = 'merge' AND outcome = 'succeeded' ORDER BY rowid DESC LIMIT 1").get())
    .toEqual({ summary: expect.stringContaining('Merged in batch with Slice s1') });
  // One push for the whole batch; a milestone branch's is recorded, so its combined pull request may push over it.
  expect(sh(origin, 'reflog', 'show', '--format=%H', branch).split('\n')).toEqual([sh(repo.repo, 'rev-parse', branch)]);
  if (mode === 'milestone_branch') expect(conn.prepare("SELECT pr_pushed_sha AS sha FROM milestones WHERE id = 'm1'").get()).toEqual({ sha: sh(repo.repo, 'rev-parse', branch) });
  expect(sh(repo.repo, 'branch', '--list', 'relay/s*')).toBe('');
  if (mode === 'milestone_branch') expect([runtimeRow(conn, 'q').merge_queue_seq, read(preview, 'q.txt')]).toEqual([expect.any(Number), null]);
});

test.each(['before', 'after'])('auto-push-merge-and-batch: a batch cut off %s its landing was recorded is still pushed once the engine is back', async (when) => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const origin = addOrigin(repo.root, repo.repo);
  let reached: () => void = () => undefined;
  const pushing = new Promise<void>((resolve) => (reached = resolve));
  // The first engine dies in its push: that never returns.
  const dying: RunCommand = (command, args, cwd, input) => (args[0] === 'push' ? (reached(), new Promise(() => {})) : runCommand(command, args, cwd, input));
  const first = testQueue(conn, worktrees, [], undefined, dying).queue;
  const { clock, go } = await lineUp(conn, worktrees, first, { s1: { s1: '1' }, s2: { s2: '2' } });
  if (when === 'before') {
    const before = sh(repo.repo, 'rev-parse', 'main');
    const record = conn.transaction.bind(conn);
    const spy = vi.spyOn(conn, 'transaction').mockImplementation((work) => {
      if (sh(repo.repo, 'rev-parse', 'main') === before) return record(work);
      spy.mockRestore();
      throw new Error('engine died');
    });
    await go();
  } else {
    void go();
    await pushing;
  }
  expect(sh(origin, 'rev-parse', 'main')).not.toBe(sh(repo.repo, 'rev-parse', 'main'));

  reconcileAfterRestart(conn, clock.now());
  const { queue, retested } = testQueue(conn, worktrees);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  // A throw, standing in for the crash, costs s1 its place, so s2 is at the head then.
  const [head, next] = when === 'before' ? ['s2', 's1'] : ['s1', 's2'];
  expect(await drive(runner, clock, head!)).toEqual({ status: 'done' });
  expect(sh(origin, 'log', '--format=%s', '-2', 'main')).toBe('s2\ns1');
  expect(await drive(runner, clock, next!)).toEqual({ status: 'done' });
  expect(retested).toEqual([]);
});

test.each([1, 2])('remote-merge-retest-binding: a worker pass for %s slice(s) lands only if the build stayed on the tested commit', async (count) => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const jobsDir = join(repo.root, 'jobs');
  const workerId = randomUUID();
  const tested: string[] = [];
  const remoteJobs: RemoteJobs = {
    repoDir: repo.repo, jobsDir, receive: () => undefined,
    offerCapture: () => () => undefined, captureFor: () => undefined,
    open: () => { throw new Error('no AI turn here'); },
    run: ({ start }) => {
      const build = worktrees.buildFor(start.runId)!.path;
      // the build moves under the first run only
      if (tested.push(start.inputCommit) === 1) commit(build, { 'untested.txt': 'u' });
      const result = { passed: true, classification: 'passed', exitCode: 0, signal: null, output: '', summary: 'ok', counts: null, durationMs: 1 };
      writeFileSync(join(jobsDir, start.jobId, WORKER_CHECK_FILES.result), JSON.stringify({ ran: [{ check: { cwd: '.', command: 'true' }, result }], collided: false }));
      return Promise.resolve();
    },
  };
  const leases: LeaseClient = {
    requestLease: () => Promise.resolve({ granted: true, leaseId: 'remote', workerId, cancelled: new AbortController().signal }),
    renewLease: () => Promise.resolve('granted'), releaseLease: () => undefined,
  };
  const slices = Object.fromEntries(['s1', 's2'].slice(0, count).map((id) => [id, { [`${id}.txt`]: id }]));
  const { go } = await lineUp(conn, worktrees, liveOn(conn, worktrees, { remoteJobs, leases }).steps.merge, slices);

  await go();

  expect(tested).toEqual([tested[0], tested[0]]);
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(tested[0]);
  expect(conn.prepare('SELECT d.worker_id AS workerId FROM check_runs AS c JOIN step_dispatches AS d ON d.id = c.dispatch_id').all()).toEqual([{ workerId }]);
});

test.each([
  { other: ['LINT'], ran: ['lint'] },
  { other: ['unit'], ran: ['lint', 'unit'] },
])('batch-merge-check-names: a merge picking $other shares a check only with one picking the same', async ({ other, ran }) => {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const insert = conn.prepare('INSERT INTO project_checks (position, command, name) VALUES (?, ?, ?)');
  insert.run(0, 'true # lint', 'lint');
  insert.run(1, 'true # unit', 'unit');
  const flows = { s1: workflow('feature', {}, { merge: { checkNames: ['lint'] } }), s2: workflow('feature', {}, { merge: { checkNames: other } }) };
  const { runner, go } = await lineUp(conn, worktrees, liveOn(conn, worktrees).steps.merge, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } }, { flows });

  await go();
  expect(await runner.run('s2')).toEqual({ status: 'done' });

  // Matching picks run once for the pair; differing ones each run their own.
  expect(conn.prepare('SELECT command FROM check_runs ORDER BY id').all().map((row) => String(row['command']).slice(7))).toEqual(ran);
});

test('a batch led by a docs change still runs the project check when a follower changes a text file', async () => {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  setCheck(conn);
  const { go } = await lineUp(conn, worktrees, liveOn(conn, worktrees).steps.merge, { s1: { 'guide.md': 'a' }, s2: { 'notes.txt': 'b' } }, { flows: { s1: workflow('docs') } });

  await go();

  expect(conn.prepare('SELECT command FROM check_runs').all()).toEqual([{ command: 'true' }]);
});

test('a failed batch checks its slices one at a time, spends nothing on the innocent and batches the rest once the broken one fails', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const checked: string[] = [];
  const queue = new MergeQueue({
    conn, worktrees,
    retest: (worktree) => {
      const files = sh(worktree.path, 'ls-files').split('\n').filter((file) => /^s\d/.test(file));
      checked.push(files.join(' '));
      return Promise.resolve({ passed: !files.includes('s2'), summary: 'ran' });
    },
  });
  const { runner, go } = await lineUp(conn, worktrees, queue, { s1: { s1: '1' }, s2: { s2: '2' }, s3: { s3: '3' }, s4: { s4: '4' } });

  expect(await go()).toEqual({ status: 'progressed' });
  expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0, failure_count: 0, rebase_repairs: 0, next_retry_at: null, merge_queue_seq: expect.any(Number) });
  expect(await runner.run('s1')).toEqual({ status: 'done' });
  await runner.advance('s2');
  expect(runtimeRow(conn, 's2')).toMatchObject({ rebase_repairs: 1, merge_queue_seq: null });
  expect(await runner.run('s3')).toEqual({ status: 'done' });
  expect(await runner.run('s4')).toEqual({ status: 'done' });

  expect(checked).toEqual(['s1 s2 s3 s4', 's1', 's1 s2', 's1 s3 s4']);
  expect(merges(conn, 's1')).toEqual(['interrupted', 'succeeded']);
  expect(sh(repo.repo, 'log', '--format=%s', '-4', 'main')).toBe('s4\ns3\ns1\nmoved on');
});

test('a merge whose re-test loses its worker keeps its place to run again, and gives it up when a second loss holds it', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const queue = new MergeQueue({ conn, worktrees, retest: () => Promise.reject(new RemoteJobError('The worker was lost', true)) });
  const { runner, go } = await lineUp(conn, worktrees, queue, { s1: { s1: '1' }, s2: { s2: '2' } });
  const place = runtimeRow(conn, 's1').merge_queue_seq;

  expect(await go()).toEqual({ status: 'progressed' });
  expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0, failure_count: 0, merge_queue_seq: place });
  expect(await runner.run('s1')).toEqual({ status: 'held' });
  expect(runtimeRow(conn, 's1')).toMatchObject({ retry_count: 0, failure_count: 0, merge_queue_seq: null });
});

test('a batch whose check could not run holds its head at once, and one a slice was stopped during lands nothing untested', async () => {
  const conn = testProject();
  setCheck(conn);
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const checked: string[] = [];
  let during: () => Promise<unknown> = () => Promise.resolve();
  let broken = true;
  const tracked = new Map<string, Promise<unknown>>();
  let publishing: () => void = () => undefined;
  const queue = new MergeQueue({
    conn, worktrees,
    retest: async (worktree) => {
      checked.push(sh(worktree.path, 'ls-files').split('\n').filter((file) => /^s\d/.test(file)).join(' '));
      await during();
      return broken ? { passed: false, summary: 'no such tool', failureKind: 'did_not_run' } : { passed: true, summary: 'ran' };
    },
    track: (sliceId, call) => (tracked.set(sliceId, call), publishing(), call),
  });
  const pipeline = new PipelineCoordinator({
    conn, steps: scriptedAdapters().adapters, worktrees, mergeQueue: idleMergeQueue(), now: () => 5,
    settled: async (key) => void (await tracked.get(key!)),
    snapshots: () => ({ workflows: null, agents: null, quota: null, config: null }),
    release: { notes: () => Promise.resolve({ notes: '', version: '1' }), check: () => Promise.resolve(), publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) } },
  });
  const stop = (sliceId: string) => pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: sliceId as never });
  const { runner, go } = await lineUp(conn, worktrees, queue, { s1: { s1: '1' }, s2: { s2: '2' }, s3: { s3: '3' }, s4: { s4: '4' } });
  const main = sh(repo.repo, 'rev-parse', 'main');

  await go();
  expect(sliceRow(conn, 's1')).toMatchObject({ hold: { code: 'check_did_not_run' } });
  expect(runtimeRow(conn, 's1')).toMatchObject({ rebase_repairs: 0 });

  // s4 is stopped mid-check: the three that stay are a tree no check ran, so they are checked again as they are.
  broken = false;
  during = async () => ((during = () => Promise.resolve()), stop('s4'));
  expect(await runner.advance('s2')).toEqual({ status: 'progressed' });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(main);

  // A stop arriving while the branch moves waits for the landing, then holds a slice that is wholly on main.
  let stopping: Promise<unknown> = Promise.resolve();
  publishing = () => void (stopping = stop('s3'));
  expect(await runner.run('s2')).toEqual({ status: 'done' });
  await stopping;

  expect(checked).toEqual(['s1 s2 s3 s4', 's2 s3 s4', 's2 s3']);
  expect(sh(repo.repo, 'log', '--format=%s', '-3', 'main')).toBe('s3\ns2\nmoved on');
  expect(sliceRow(conn, 's3')).toMatchObject({ hold: { code: 'stopped' } });
  expect(conn.prepare("SELECT landed_branch AS branch FROM slices WHERE id = 's3'").get()).toEqual({ branch: 'main' });
});
