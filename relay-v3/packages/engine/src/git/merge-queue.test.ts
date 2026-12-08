import { openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addSlice, drive, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../pipeline/fixture';
import { commit, read, sh, tempRepo, testWorktrees } from './fixture';
import type { StepAdapter } from '../pipeline/runner';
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

/** What a re-test ran on: the build's branch and the files its tree held. */
interface Retested {
  readonly branch: string | null;
  readonly files: string[];
}

/** A merge queue on `conn` whose re-test answers from `answers` (then passes), recording every re-test and landing. */
function testQueue(conn: SqlConnection, worktrees: Worktrees, answers: boolean[] = []): { queue: MergeQueue; landed: Landed[]; retested: Retested[] } {
  const landed: Landed[] = [];
  const retested: Retested[] = [];
  const retest = (worktree: Worktree): Promise<boolean> => {
    retested.push({ branch: worktree.branch, files: sh(worktree.path, 'ls-files').split('\n') });
    return Promise.resolve(answers.shift() ?? true);
  };
  const queue = new MergeQueue({ conn, worktrees, retest });
  queue.on('landed', (event) => landed.push(event));
  return { queue, landed, retested };
}

const lastError = (conn: SqlConnection, sliceId: string): unknown =>
  conn.prepare(`SELECT d.last_error AS error FROM step_dispatches AS d JOIN pipeline_runtime AS p ON p.run_id = d.run_id
    WHERE p.slice_id = ? AND d.step_name = 'merge' ORDER BY d.rowid DESC LIMIT 1`).get(sliceId);

test('the merge queue keeps FIFO order across a crash, gives way on a conflict, releases every position and never polls', async () => {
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
  const { queue, landed, retested } = testQueue(after, testWorktrees(after, repo.root, repo.repo));
  const runner = testRunner(after, { ...scriptedAdapters().adapters, merge: queue }, clock);
  const timers = [vi.spyOn(globalThis, 'setInterval'), vi.spyOn(globalThis, 'setTimeout')];
  const woken: string[] = [];
  queue.on('wake', (sliceId) => woken.push(sliceId));
  queue.resume();
  for (let next = 0; next < woken.length; next += 1) await runner.run(woken[next]!);

  expect(woken).toEqual(['s1', 's2', 's3']);
  expect(landed.map((event) => [event.sliceId, event.retested])).toEqual([['s1', false], ['s3', true]]);
  expect(retested).toEqual([{ branch: 'relay/s3', files: ['s3.txt', 'shared.txt'] }]);
  expect(sliceRow(after, 's2')).toMatchObject({ state: 'active', step: 'merge', hold: null });
  expect(runtimeRow(after, 's2')).toMatchObject({ next_retry_at: expect.any(Number) });
  expect(lastError(after, 's2')).toEqual({ error: expect.stringContaining('Gave way in the merge queue') });
  expect(after.prepare('SELECT count(*) AS n FROM pipeline_runtime WHERE merge_queue_seq IS NOT NULL').get()).toEqual({ n: 0 });
  expect([read(repo.repo, 'shared.txt'), read(repo.repo, 's3.txt')]).toEqual(['one\nONE\nthree\n', 'three']);
  for (const timer of timers) expect(timer).not.toHaveBeenCalled();
  after.db.close();
});

test('a tested build lands by fast-forward with no re-test, and one behind a moved main is rebased and re-tested first', async () => {
  const conn = testProject();
  const clock = testClock();
  // The repository is not on main: main moves by its ref alone, and nothing checked out is touched.
  sh(repo.repo, 'checkout', '--quiet', '--detach');
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const { queue, landed, retested } = testQueue(conn, worktrees, [false]);
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge: queue }, clock);
  await startBuilds(conn, runner, worktrees, { s1: { 'a.txt': 'a' }, s2: { 'b.txt': 'b' } });
  const s1Tip = sh(String(worktrees.buildFor(String(runtimeRow(conn, 's1').run_id))?.path), 'rev-parse', 'HEAD');

  expect(await drive(runner, clock, 's1')).toEqual({ status: 'done' });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(s1Tip);
  expect(retested).toEqual([]);

  // main moved: the first re-test fails and nothing lands; the retry rebases again, passes and lands.
  expect(await runner.run('s2')).toMatchObject({ status: 'waiting' });
  expect(sh(repo.repo, 'rev-parse', 'main')).toBe(s1Tip);
  expect(await drive(runner, clock, 's2')).toEqual({ status: 'done' });
  const rebased = { branch: 'relay/s2', files: ['a.txt', 'b.txt', 'shared.txt'] };
  expect(retested).toEqual([rebased, rebased]);
  expect(landed.map(({ sliceId, retested: again, paths }) => ({ sliceId, again, paths })))
    .toEqual([{ sliceId: 's1', again: false, paths: ['a.txt'] }, { sliceId: 's2', again: true, paths: ['b.txt'] }]);
  expect(sh(repo.repo, 'rev-parse', 'main~1')).toBe(s1Tip);
  expect(read(repo.repo, 'a.txt')).toBeNull();
  expect(conn.prepare("SELECT count(*) AS n FROM worktrees WHERE kind = 'build' AND removed_at IS NULL").get()).toEqual({ n: 0 });
});
