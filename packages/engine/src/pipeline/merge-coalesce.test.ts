import { afterEach, describe, expect, test, vi } from 'vitest';
import { subscription } from '../routing/fixture';
import type { Snapshots } from '../views/session';
import { PipelineCoordinator } from './coordinator';
import { idleMergeQueue, addSlice, MINUTE, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, workflow } from './fixture';
import { COALESCE_WAIT_MS, MergeCoalesce, RUNNING_NEIGHBOURS, STEP_DURATIONS } from './merge-coalesce';
import { WorkflowRunner, type StepAdapter, type StepAdapters, type StepResult } from './runner';

const FLOW = workflow('bugfix', { usesWorktree: false });
const GATED = workflow('feature', { usesWorktree: false }, { human_gate: { enabled: true } });
const MEDIAN = 10 * MINUTE;

type Conn = ReturnType<typeof testProject>;

/** `count` more finished `review` dispatches of the last week (`s1`'s own is one too), each taking `MEDIAN`, on a run of their own. */
function addSamples(conn: Conn, at: number, count = 3, slug: string = FLOW.slug): void {
  conn.db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('past', 'Past', '{}', 'completed', 1, 1)");
  for (let attempt = 1; attempt <= count; attempt += 1) {
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, workflow_slug, created_at, updated_at, ended_at)
      VALUES (?, 'past', 'review', 'review', ?, 'ended', 'succeeded', ?, ?, ?, ?)`).run(`past-${attempt}`, attempt, slug, at - MEDIAN, at, at);
  }
}

/** Every step passes, except that `s2`'s review runs until the test ends it. */
function heldReview(): { adapters: StepAdapters; end: (result?: StepResult) => void; merged: string[] } {
  const scripted = scriptedAdapters().adapters;
  const merged: string[] = [];
  let end: (result: StepResult) => void = () => undefined;
  const review: StepAdapter = {
    run: (context) => (context.sliceId === 's2' ? new Promise((resolve) => (end = resolve)) : scripted.review.run(context)),
  };
  const merge: StepAdapter = { run: (context) => (merged.push(context.sliceId), scripted.merge.run(context)) };
  return { adapters: { ...scripted, review, merge }, merged, end: (result = { outcome: 'succeeded', verdict: 'approve' }) => end(result) };
}

interface Setup {
  /** The neighbour's workflow. */
  readonly flow?: typeof FLOW;
  /** How long the neighbour's review has run when the head reaches its merge. */
  readonly elapsed?: number;
  readonly samples?: number;
  readonly retests?: boolean;
  /** Applied once both slices stand where they should. */
  readonly arrange?: (conn: Conn) => void;
}

/** `s1` at its merge step; `s2` in its review, started `elapsed` ago. */
async function lane({ flow = FLOW, elapsed = MEDIAN / 2, samples = 3, retests = true, arrange }: Setup = {}) {
  const conn = testProject();
  const clock = testClock(100 * MINUTE);
  const steps = heldReview();
  const awaitsSharedCheck = vi.fn(() => Promise.resolve(retests));
  const coalesce = new MergeCoalesce({ conn, now: clock.now, mergeQueue: { awaitsSharedCheck } });
  const runner = new WorkflowRunner({ conn, adapters: steps.adapters, replanStep: null, now: clock.now, beforeMerge: (rt) => coalesce.hold(rt) });
  addSamples(conn, clock.now(), samples, flow.slug);
  for (const sliceId of ['s1', 's2']) {
    addSlice(conn, sliceId);
    runner.start(sliceId, sliceId === 's2' ? flow : FLOW);
    await runner.advance(sliceId);
  }
  await runner.advance('s1');
  const neighbour = runner.advance('s2');
  clock.add(elapsed);
  arrange?.(conn);
  const mergeDispatches = (): number => (conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_type = 'merge'").get() as { n: number }).n;
  return { conn, clock, runner, coalesce, awaitsSharedCheck, mergeDispatches, ...steps, neighbour };
}

test.each<[string, Setup, boolean]>([
  ['the branch has not moved', { retests: false }, true],
  ['the lane is a pull request', { arrange: (conn) => conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request'") }, false],
  ['an owner gate comes before the neighbour\'s merge', { flow: GATED }, false],
  ['the neighbour is not yet halfway', { elapsed: MEDIAN / 2 - 1 }, false],
  ['too few durations are known', { samples: 1 }, false],
  ['the neighbour is on another branch', {
    arrange: (conn) => conn.db.exec(`UPDATE project_settings SET delivery_mode = 'milestone_branch';
      INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m2', 'Other', 2, 1, 1);
      UPDATE slices SET milestone_id = 'm2' WHERE id = 's2'`),
  }, false],
  ['another merge is already queued', {
    arrange: (conn) => {
      addSlice(conn, 's3', 'active');
      conn.db.exec("UPDATE pipeline_runtime SET merge_queue_seq = 1 WHERE slice_id = 's1'");
      conn.db.exec("INSERT INTO pipeline_runtime (slice_id, merge_queue_seq, updated_at) VALUES ('s3', 99, 1)");
    },
  }, false],
])('a merge is dispatched at once when %s', async (_case, setup, asksGit) => {
  const h = await lane(setup);

  expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
  expect(h.merged).toEqual(['s1']);
  // Git is read only once a neighbour is close.
  expect(h.awaitsSharedCheck).toHaveBeenCalledTimes(asksGit ? 1 : 0);
});

describe('a merge a neighbour is about to join', () => {
  test('waits with no dispatch open, on one deadline it never extends, and only once', async () => {
    const h = await lane();
    const until = h.clock.now() + COALESCE_WAIT_MS;

    expect(await h.runner.advance('s1')).toEqual({ status: 'waiting', until });
    h.clock.add(COALESCE_WAIT_MS - 1);
    expect(await h.runner.advance('s1')).toEqual({ status: 'waiting', until });
    expect(h.coalesce.released()).toEqual([]);
    expect([h.mergeDispatches(), h.merged]).toEqual([0, []]);

    h.clock.add(1);
    expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
    expect(h.merged).toEqual(['s1']);
    expect(h.awaitsSharedCheck).toHaveBeenCalledTimes(1);
  });

  test.each<[string, (h: Awaited<ReturnType<typeof lane>>) => Promise<unknown>]>([
    ['enters the merge queue', async (h) => (h.end(), await h.neighbour, h.runner.advance('s2'))],
    ['fails its step', async (h) => (h.end({ outcome: 'failed', summary: 'no' }), h.neighbour)],
    ['is interrupted', async h => {
      const review = h.conn.prepare("SELECT id FROM step_dispatches WHERE step_type = 'review' AND ended_at IS NULL").get();
      h.runner.interrupt(String(review?.['id']), 'Stopped by the owner');
      await h.neighbour;
      expect(runtimeRow(h.conn, 's2')).toMatchObject({ failure_count: 0, merge_queue_seq: null });
    }],
    ['is held', (h) => Promise.resolve(h.conn.db.exec("UPDATE slices SET hold_code = 'stopped', hold_message = 'Stopped', hold_since = 1 WHERE id = 's2'"))],
  ])('is released, once, when the neighbour %s', async (_case, leave) => {
    const h = await lane();
    await h.runner.advance('s1');

    await leave(h);

    expect(h.coalesce.released()).toEqual(['s1']);
    expect(h.coalesce.released()).toEqual([]);
    expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
  });
});

test('the coordinator merges a waiting slice as soon as its neighbour queues behind it, without the deadline passing', async () => {
  const conn = testProject();
  const clock = testClock(100 * MINUTE);
  const steps = heldReview();
  addSamples(conn, clock.now());
  const snapshots = {
    workflows: { workflows: [FLOW], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const asked = vi.fn(() => Promise.resolve(true));
  const pipeline = new PipelineCoordinator({
    conn, steps: steps.adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: { ...idleMergeQueue(), awaitsSharedCheck: asked },
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
  });
  const build = async (id: string): Promise<void> => {
    addSlice(conn, id, 'planned');
    conn.prepare('UPDATE slices SET workflow_slug = ? WHERE id = ?').run(FLOW.slug, id);
    await pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: id as never });
  };
  const reaches = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true), { interval: 1 });
  await build('s2');
  await reaches(() => sliceRow(conn, 's2').step === 'review');
  clock.add(MEDIAN / 2);
  await build('s1');
  await reaches(() => asked.mock.calls.length === 1);
  expect(steps.merged).toEqual([]);

  steps.end();

  await reaches(() => sliceRow(conn, 's1').state === 'completed');
  expect(steps.merged).toEqual(['s1']);
  await pipeline.close();
});

test('every read the check makes walks an index, over open dispatches or one step\'s week', () => {
  const conn = testProject();
  const plan = (sql: string, ...params: (string | number)[]): string =>
    (conn.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail).join('\n');

  const neighbours = plan(RUNNING_NEIGHBOURS, 's1');
  expect(neighbours).toContain('d USING INDEX step_dispatches_active');
  expect(neighbours).not.toMatch(/SCAN (r|s|p)\b/);
  expect(plan(STEP_DURATIONS, 'bugfix', 'review', 0)).toContain('SEARCH step_dispatches USING INDEX step_dispatches_step_time (created_at>?)');
});

afterEach(() => vi.restoreAllMocks());
