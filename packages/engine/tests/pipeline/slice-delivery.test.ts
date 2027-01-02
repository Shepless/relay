import { playbookCardKey, type RpcInput, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, EngineeringStandardsStore, openProjectDatabase, OwnersStore, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DISPATCH, mockRunner, toolTokenOf } from '../_helpers/acp';
import { pipelineFacts, waitUntil } from '../_helpers/assembled';
import { commit, tempRepo, testWorktrees } from '../_helpers/git';
import { addSlice, idleMergeQueue, MINUTE, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { subscription } from '../_helpers/routing';
import { seedPrimaryLead } from '../_helpers/views';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { promptAssembler } from '../../src/files/prompt';
import { ensureRecordIndex, recentRecords } from '../../src/files/record-index';
import { MergeQueue } from '../../src/git/merge-queue';
import { GUIDE_INDEX } from '../../src/guardrails/guides';
import { AbTestRunner } from '../../src/pipeline/abtest-runner';
import { type CoordinatorOptions, PipelineCoordinator } from '../../src/pipeline/coordinator';
import { writeMove } from '../../src/pipeline/fsm';
import { jobInputs, MissingInputError } from '../../src/pipeline/job-inputs';
import { COALESCE_WAIT_MS, MergeCoalesce, RUNNING_NEIGHBOURS, STEP_DURATIONS } from '../../src/pipeline/merge-coalesce';
import { PlaybookRunner } from '../../src/pipeline/playbook-runner';
import { JobCaller } from '../../src/pipeline/remote';
import { type StepAdapter, type StepAdapters, type StepResult, WorkflowRunner } from '../../src/pipeline/runner';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { buildSliceTask } from '../../src/pipeline/slice-prompt';
import { composeTools } from '../../src/tools/actions';
import { keepRecord } from '../../src/tools/records';
import { ToolServer } from '../../src/tools/server';
import { verdictTool } from '../../src/tools/verdict';
import type { Snapshots } from '../../src/views/session';

describe('quick-task', () => {
type Quick = Omit<Extract<RpcInput<'pipeline.build'>, { target: 'quick' }>, 'target'>;

/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
function engine(quick: Workflow = workflow('quick')) {
  const conn = openProjectDatabase(':memory:', () => 1);
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    snapshots: () => ({ workflows: { workflows: [quick], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const start = (input: Quick) => pipeline.handlers['pipeline.build']({ target: 'quick', ...input });
  const all = (sql: string) => conn.prepare(sql).all() as Record<string, unknown>[];
  return { conn, start, all, pipeline };
}

test('merge-queue-mandatory-guard: retrying a quick request queues it once and guardrails still apply without commands', async ({ onTestFinished }) => {
  const { start, all, conn, pipeline } = engine();
  const input = { intent: ' **Fix** the typo in the header\n\nIt says "Recieve". ', fileHints: ['src/header.ts'], requestKey: 'typo-1' };
  const first = await start(input);
  expect(first.notice).toMatch(/no check command.*safeguards still run/);
  expect(await start(input)).toEqual(first);
  expect(all('SELECT id, milestone_id, title, state, workflow_slug, slice_kind, spec_markdown FROM slices')).toEqual([{
    id: first.queued[0], milestone_id: null, title: 'Fix the typo in the header', state: 'queued', workflow_slug: 'quick', slice_kind: 'bugfix',
    spec_markdown: input.intent.trim(),
  }]);
  expect(all('SELECT * FROM acceptance_checks')).toEqual([]);
  expect(all("SELECT data_json ->> '$.notice' AS notice FROM pipeline_events WHERE kind = 'queued'")).toEqual([{ notice: first.notice }]);
  await expect(start({ ...input, intent: 'Something else' })).rejects.toThrow('already used');
  const task = await buildSliceTask(conn, undefined, { id: first.queued[0] as string, title: 'T', plan: input.intent }, 'none', 'Build it');
  expect(task).toContain('Files named with this task (start there):\n- src/header.ts');

  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  onTestFinished(() => conn.db.close());
  const file = 'migrations/001_init.sql';
  commit(repo.repo, { [file]: 'original' });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const merge = new MergeQueue({ conn, worktrees, retest: () => { throw new Error('No commands configured'); } });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge });
  const id = first.queued[0]!;
  runner.start(id, workflow('quick'));
  const build = await worktrees.createBuild(String(runtimeRow(conn, id).run_id), 'quick/header');
  commit(build.path, { [file]: 'changed' });
  expect(await runner.run(id)).toEqual({ status: 'held' });
  expect(sliceRow(conn, id).hold).toMatchObject({ code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check' } } });
  expect(runtimeRow(conn, id).check_repairs).toBe(2);
  expect(all("SELECT last_error, findings_json FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid LIMIT 1"))
    .toEqual([{ last_error: expect.stringContaining(file), findings_json: '["migration"]' }]);

  await pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: id });
  expect(sliceRow(conn, id)).toMatchObject({ step: 'merge', hold: null });
  expect(runtimeRow(conn, id)).toMatchObject({ check_repairs: 0, settled_check_json: '[]', run_id: build.runId });
  commit(build.path, { [file]: 'original', 'header.txt': 'Receive' });
  expect(await runner.run(id)).toEqual({ status: 'done' });
});

test.each([
  ['## Fix **the** `header`', undefined, 'Fix the header'],
  ['- Fix it\n\nmore', '   ', 'Fix it'],
  ['Fix it', ' **Correct** the header spelling ', 'Correct the header spelling'],
  ['Fix it', 'word '.repeat(20), `${'word '.repeat(14).trim()}…`],
])('titles %j with title %j as %j', async (intent, title, expected) => {
  const { start, all } = engine();
  await start({ intent, ...(title === undefined ? {} : { title }) });
  expect(all('SELECT title FROM slices')).toEqual([{ title: expected }]);
});

test('a task that cannot be queued is not left behind', async () => {
  const { start, all, conn } = engine();
  // The queued event is written after the task is inserted: its failure takes the task with it.
  conn.db.exec("CREATE TRIGGER no_queue BEFORE INSERT ON pipeline_events BEGIN SELECT RAISE(ABORT, 'queue failed'); END");
  await expect(start({ intent: 'Fix it' })).rejects.toThrow('queue failed');
  expect(all('SELECT id FROM slices')).toEqual([]);
});

test.each([
  [{ intent: '   ' }, 'needs an intent'],
  [{ intent: 'é'.repeat(751) }, 'at most 1500 bytes'],
  [{ intent: 'x', fileHints: ['src/../../secret'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['/etc/passwd'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['C:\\temp\\a'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['\\\\host\\share'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['a\u0000b'] }, 'relative path'],
  [{ intent: 'x', fileHints: Array.from({ length: 13 }, () => 'a') }, 'at most 12 files'],
  [{ intent: 'x', fileHints: ['a'.repeat(1_025)] }, 'at most 1024 bytes'],
] as [Quick, string][])('refuses %j', async (input, why) => {
  const { start, all } = engine();
  await expect(start(input)).rejects.toThrow(why);
  expect(all('SELECT id FROM slices')).toEqual([]);
});

test.each([
  ['its merge step is off', workflow('quick', {}, { merge: { enabled: false } })],
  ['it is not a delivery workflow', workflow('research', { slug: 'quick' })],
])('a custom quick workflow is refused when %s', async (_, quick) => {
  const { start, all } = engine(quick);
  await expect(start({ intent: 'Fix it' })).rejects.toThrow('merging turned on');
  expect(all('SELECT id FROM slices')).toEqual([]);
});
});

describe('promote-quick', () => {
/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
async function queuedTask() {
  const conn = openProjectDatabase(':memory:', () => 1);
  const removed: string[] = [];
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    worktrees: { removeForRun: async (runId: string) => void removed.push(runId) },
    settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const [id] = (await pipeline.handlers['pipeline.build']({ target: 'quick', intent: 'Fix the header' })).queued;
  const sliceId = id as NonNullable<typeof id>;
  const roadmap = new RoadmapStore(conn);
  const revision = roadmap.attachRecord('slices', sliceId, 1, 'designs/a.html', 'Use it');
  const one = (sql: string) => conn.prepare(sql).get() as Record<string, unknown>;
  const promote = (more: { revision?: number; stopIfActive?: boolean; milestoneTitle?: string } = {}) =>
    pipeline.handlers['roadmap.promote']({ sliceId, revision, ...more });
  /** As the engine leaves a task it is building. */
  const building = (): string => conn.transaction(() => {
    writeMove(conn, { sliceId, event: 'started', to: 'active', at: 2 });
    return new RuntimeStore(conn).openRun(sliceId, workflow('quick'), 2);
  });
  return { conn, pipeline, sliceId, revision, removed, one, promote, building };
}

test.each([['planned', {}], ['queued', { stopIfActive: true }]] as const)('a %s quick task moves into a new milestone with its id and attachments', async (from, more) => {
  const { pipeline, sliceId, promote, one } = await queuedTask();
  if (from === 'planned') await pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId, unqueue: true });
  const made = await promote({ ...more, milestoneTitle: 'Header rework' });
  expect(made).toMatchObject({ sliceId, revision: 3 });
  expect(one('SELECT id, code, title FROM milestones')).toEqual({ id: made.milestoneId, code: 'M1', title: 'Header rework' });
  expect(one('SELECT milestone_id, position, state, workflow_slug FROM slices')).toEqual({ milestone_id: made.milestoneId, position: 1, state: 'planned', workflow_slug: null });
  expect(one('SELECT slice_id, path FROM record_attachments')).toEqual({ slice_id: sliceId, path: 'designs/a.html' });
});

test('a building task is stopped only when confirmed, keeps its run history and waits for a plan', async () => {
  const { conn, pipeline, sliceId, removed, one, promote, building } = await queuedTask();
  const runId = building();
  await expect(promote()).rejects.toThrow('Stop before moving to a milestone');
  expect(removed).toEqual([]);
  expect(one('SELECT state, milestone_id FROM slices')).toEqual({ state: 'active', milestone_id: null });

  const { milestoneId } = await promote({ stopIfActive: true });
  expect(removed).toEqual([runId]);
  expect(one('SELECT state, slice_id FROM runs')).toEqual({ state: 'stopped', slice_id: sliceId });
  expect(one('SELECT state, hold_code FROM slices')).toEqual({ state: 'planned', hold_code: null });
  const ready = () => Promise.all([{ target: 'ready' }, { target: 'ready', milestoneId }].map((input) => pipeline.handlers['pipeline.build'](input as { target: 'ready' })));
  expect(await ready()).toEqual([{ queued: [] }, { queued: [] }]);
  conn.prepare("INSERT INTO acceptance_checks (slice_id, position, check_key, text) VALUES (?, 1, 'done', 'Done')").run(sliceId);
  expect((await ready())[0]).toEqual({ queued: [sliceId] });
});

test('a held task also needs confirmation', async () => {
  const { conn, sliceId, promote, building, one } = await queuedTask();
  building();
  conn.transaction(() => writeMove(conn, { sliceId, event: 'stopped', at: 3, hold: { code: 'stopped', reason: 'Stopped by the owner' } }));
  await expect(promote()).rejects.toThrow('Stop before moving to a milestone');
  await promote({ stopIfActive: true });
  expect(one('SELECT hold_code FROM slices')).toEqual({ hold_code: null });
});

test.each([
  ['a building', 'is active', null],
  ['a stopped (held) planned', 'Stop before archiving', "UPDATE slices SET state = 'planned', hold_code = 'stopped', hold_message = 'Stopped by the owner', hold_since = 3"],
] as const)('archiving %s task puts it back only when confirmed, removes its workspace, keeps its run and leaves it archived', async (_, why, hold) => {
  const { conn, pipeline, sliceId, removed, one, building } = await queuedTask();
  const runId = building();
  if (hold) conn.prepare(hold).run();
  const archive = (stopIfActive?: boolean) => pipeline.handlers['roadmap.archiveSlice']({ sliceId, archived: true, ...(stopIfActive === undefined ? {} : { stopIfActive }) });
  await expect(archive()).rejects.toThrow(why);
  expect(removed).toEqual([]);
  await archive(true);
  expect(removed).toEqual([runId]);
  expect(one('SELECT state, archived_at IS NOT NULL AS archived FROM slices')).toEqual({ state: 'planned', archived: 1 });
  expect(one('SELECT state FROM runs')).toEqual({ state: 'stopped' });
});

test.each([
  ['a stale revision', {}, { revision: 1 }, 'at revision'],
  ['a completed task', { state: 'completed' }, {}, 'Quick task is already finished'],
  ['a released task', { state: 'released' }, {}, 'Quick task is already finished'],
])('refuses %s without stopping or moving anything', async (_, set, more, why) => {
  const { conn, removed, one, promote, building } = await queuedTask();
  building();
  if ('state' in set) conn.prepare('UPDATE slices SET state = ?').run(set.state);
  await expect(promote({ stopIfActive: true, ...more })).rejects.toThrow(new RegExp(why, 'i'));
  expect(removed).toEqual([]);
  expect(one('SELECT milestone_id FROM slices')).toEqual({ milestone_id: null });
  expect(one('SELECT count(*) AS n FROM milestones')).toEqual({ n: 0 });
});
});

describe('merge-coalesce', () => {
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
});

describe('handover-routing', () => {
// Ongoing work follows the chat that owns it now: a handover moves `runs.lead_session_id` and `slices.queued_by_session_id`
// and copies the live cards, and every later write by the background runners lands in the successor.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const [OLD, NEW, OTHER] = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000c'];
const [OPUS, GPT] = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }] as const;
const SLICE = '00000000-0000-4000-8000-000000000001';

function addChat(conn: SqlConnection, id: string, updatedAt: number, primary = false): void {
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, ?, 'claude', ?, 'open', 1, ?)").run(id, primary ? 'Lead' : 'Chat', Number(primary), updatedAt);
}

/** What the handover's cutover does to `OLD`'s work, then another chat opens, newer than the successor. */
function handOver(conn: SqlConnection): void {
  conn.transaction(() => {
    conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at) VALUES (?, 'r', 'preparing', 2)").run(OLD);
    conn.prepare("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 3, archived_at = 3 WHERE id = ?").run(OLD);
    addChat(conn, NEW, 2, true);
    conn.prepare('UPDATE runs SET lead_session_id = ? WHERE lead_session_id = ?').run(NEW, OLD);
    conn.prepare('UPDATE slices SET queued_by_session_id = ? WHERE queued_by_session_id = ?').run(NEW, OLD);
    conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT ?, item_key, ordinal, kind, payload_json, created_at, updated_at FROM items WHERE session_id = ? AND kind = 'notice'`).run(NEW, OLD);
  });
  addChat(conn, OTHER, 99);
}

/** The chats holding card `key`, each with the state it shows. */
const cards = (conn: SqlConnection, key: string): Record<string, string> => Object.fromEntries(
  (conn.prepare("SELECT session_id AS chat, payload_json AS payload FROM items WHERE item_key = ?").all(key) as { chat: string; payload: string }[])
    .map(({ chat, payload }) => [chat, (JSON.parse((JSON.parse(payload) as { text: string }).text) as { state: string }).state]),
);
const mailedChats = (conn: SqlConnection): string[] => (conn.prepare('SELECT recipient_session_id AS chat FROM agent_mail ORDER BY id').all() as { chat: string }[]).map((row) => row.chat);
const ended = (conn: SqlConnection, runId: string) => () => conn.prepare('SELECT 1 FROM runs WHERE id = ? AND ended_at IS NOT NULL').get(runId) !== undefined;
const parked = (conn: SqlConnection, runId: string) => () => conn.prepare("SELECT 1 FROM runs WHERE id = ? AND state = 'awaiting_gate'").get(runId) !== undefined;

/** A runner that awaits `turn` with its Relay tool token on every prompt. */
const scripted = (turn: (token: string, prompt: string) => Promise<unknown>) => () => {
  let token = '';
  return mockRunner(7, {
    notification: () => undefined,
    request: async (method, params) => {
      if (method === 'session/new') {
        token = toolTokenOf((params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0]?.env);
        return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
      }
      if (method !== 'session/prompt') return {};
      await turn(token, (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
      return { stopReason: 'end_turn' };
    },
  }).child;
};

const snapshots = (flow: Workflow) => () => ({
  workflows: { workflows: [flow], catalog: [OPUS, GPT].map((slot) => ({ ...slot, available: true })) },
  quota: { subscriptions: [subscription('claude', 0), subscription('codex', 0)] }, agents: null, config: null,
});

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-handover-'));
  const conn = testProject();
  addChat(conn, OLD, 1, true);
  cleanups.push(() => { conn.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const deliver = async () => {
    expect(mailedChats(conn)).toEqual([]);
    const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
    vi.useFakeTimers();
    try {
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      await dispatcher.drain();
      vi.useRealTimers();
    }
    return mailedChats(conn);
  };
  return { dir, conn, blobs, deliver };
}

const step = (step_name: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  step_name, step_type: 'agent', role: 'researcher', adapter: null, enabled: true, models: [OPUS], max_retries: 0, timeout_ms: 60_000, idle_timeout_ms: null, output: 'none', ...extra,
});
const gate = step('approve', { step_type: 'gate', role: null, adapter: 'owner-gate', models: [] });

/** A playbook runner whose step `name` calls `onStep(name)` in its turn; `artifact` keeps records as Lead's tools do. */
function playbooks(steps: WorkflowStep[], onStep: (name: string, keep: (action: string, args: object) => Promise<unknown>) => Promise<unknown> | void) {
  const { dir, conn, blobs, deliver } = project();
  const recordsDir = join(dir, 'records');
  const keep = (type: 'report' | 'design') => async (args: Readonly<Record<string, unknown>>) =>
    ({ path: await keepRecord(conn, recordsDir, type, String(args.title), String(args.markdown ?? args.html)) });
  const server = new ToolServer(composeTools({}, { artifact: { write_report: keep('report'), save_design: keep('design') } }));
  const flow: Workflow = { ...workflow('research'), id: 'wf-pb', slug: 'pb', title: 'Probe', steps };
  const runner = new PlaybookRunner({
    conn, blobs, recordsDir, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { project: { repoDir: dir }, removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token, prompt) => onStep(/Do step "([^"]+)"/.exec(prompt)![1]!, (action, args) => server.call(token, 'artifact', { action, ...args }))),
  });
  cleanups.push(() => runner.close());
  return { conn, recordsDir, runner, deliver };
}

test('a running playbook, its gate, a revision and its outcome all follow a handover, on one card in the successor', async () => {
  let handed = false;
  const h = playbooks([step('draft'), gate, step('finish')], (name) => {
    if (name === 'draft' && !handed) { handed = true; handOver(h.conn); }
  });
  const { runId } = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, false, 'Again', true);
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));

  // the old chat's card stays as it was at the handover
  expect(cards(h.conn, playbookCardKey(runId))).toEqual({ [OLD]: 'running', [NEW]: 'completed' });
  expect(await h.deliver()).toEqual([NEW]);
});

test('owner-run and triggered playbooks gated at a handover settle in the successor, reporting only the completed run and keeping their trigger', async () => {
  const h = playbooks([gate], () => undefined);
  h.conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at)
    VALUES ('t1', 'pb', 'Go', 'release_shipped', 1, 1)`);
  const owned = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'owner' }).runId;
  const triggered = h.runner.runTriggered({ slug: 'pb', objective: 'Go', triggerId: 't1' as never, onInserted: () => undefined }).runId;
  await waitUntil(() => parked(h.conn, owned)() && parked(h.conn, triggered)());
  handOver(h.conn);
  await h.runner.resolveGate(owned, true);
  await h.runner.resolveGate(triggered, false);
  await waitUntil(ended(h.conn, owned));

  expect([cards(h.conn, playbookCardKey(owned))[NEW], cards(h.conn, playbookCardKey(triggered))[NEW]]).toEqual(['completed', 'stopped']);
  expect(Object.keys(cards(h.conn, playbookCardKey(owned)))).toEqual([OLD, NEW]);
  expect(await h.deliver()).toEqual([NEW]);
  expect(h.conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain(owned);
  expect(h.conn.prepare('SELECT trigger_id AS trigger, lead_session_id AS chat FROM runs WHERE id = ?').get(triggered)).toEqual({ trigger: 't1', chat: NEW });
});

test('playbook reports and designs are indexed as they are saved, and a failed write leaves the index to be repaired', async () => {
  const seen: unknown[] = [];
  const paths = (): string[] => (h.conn.prepare('SELECT path FROM saved_record ORDER BY path').all() as { path: string }[]).map((row) => row.path);
  const dirty = (): unknown => (h.conn.prepare('SELECT dirty FROM record_index_state').get() as { dirty: number }).dirty;
  const h = playbooks([step('save')], async (_name, keep) => {
    await ensureRecordIndex(h.conn, h.recordsDir);
    await keep('write_report', { title: 'Notes', markdown: '# Notes' });
    await keep('save_design', { title: 'Mock', html: '<p>Mock</p>' });
    seen.push(paths(), dirty());
    // the next report cannot be written: its folder is now a file
    rmSync(join(h.recordsDir, 'reports'), { recursive: true });
    writeFileSync(join(h.recordsDir, 'reports'), '');
    await keep('write_report', { title: 'Lost', markdown: '# Lost' });
    seen.push(dirty());
  });
  const { runId } = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'owner' });
  await waitUntil(ended(h.conn, runId));

  expect(seen).toEqual([['designs/mock.html', 'reports/notes.md'], 0, 1]);
  expect((await recentRecords(h.conn, h.recordsDir, 'design', 3)).map((record) => record.path)).toEqual(['designs/mock.html']);
  expect([paths(), dirty()]).toEqual([['designs/mock.html'], 0]);
});

/** An A/B runner reviewing landed slice `SLICE`; `onTurn` runs in the replay's turn and `onSave` as `apply` saves the workflow. */
function abTests(onTurn: (conn: SqlConnection) => void, onSave: (conn: SqlConnection) => Promise<void>, replayError?: Error) {
  const { dir, conn, blobs, deliver } = project();
  const flow = workflow('feature');
  conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, slice_kind, landed_from, landed_to, created_at, updated_at)
    VALUES (?, 'm1', 'Slice', 1, 'completed', 'feature', 'a', 'b', 1, 1)`).run(SLICE);
  const server = new ToolServer({ verdict: verdictTool(conn, () => 5) });
  const runner = new AbTestRunner({
    conn, blobs, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { createReplay: () => replayError ? Promise.reject(replayError) : Promise.resolve({ id: 'w1', path: dir }), remove: () => Promise.resolve(), removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token) => {
      onTurn(conn);
      await server.call(token, 'verdict', { verdict: 'approve', summary: 'Fine.', findings: [] });
    }),
    bridge: { host: async (name: string) => {
      if (name === 'global.workflows.list') return { workflows: [{ workflow: flow }] };
      await onSave(conn);
      return { ok: true };
    } } as never,
    projectId: 'p1',
  });
  cleanups.push(() => runner.close());
  const start = async (): Promise<string> =>
    ((await runner.handle({ op: 'start', sessionId: OLD as never, workflowSlug: 'feature', stepName: 'review', challenger: GPT, sliceIds: [SLICE as never], initiatedBy: 'lead' })) as { runId: string }).runId;
  return { conn, runner, deliver, start };
}

test('an A/B trial handed over mid-replay ends and mails in the successor', async () => {
  const h = abTests(handOver, () => Promise.resolve());
  const runId = await h.start();
  await waitUntil(ended(h.conn, runId));

  expect(cards(h.conn, `abtest:${runId}`)).toEqual({ [OLD]: 'running', [NEW]: 'completed' });
  expect(await h.deliver()).toEqual([NEW]);
  const body = h.conn.prepare('SELECT body FROM agent_mail').get()?.body;
  expect(body).toContain(runId);
  expect(body).toContain('Challenger: 1 passed');
});

test('a handover while an A/B decision is being applied records it in the successor, the apply lock still held', async () => {
  let second: Promise<unknown> | undefined;
  let runId = '';
  const h = abTests(() => undefined, async (conn) => {
    handOver(conn);
    second = expect(h.runner.handle({ op: 'apply', runId: runId as never, target: 'keep' })).rejects.toThrow('being settled now');
  });
  runId = await h.start();
  await waitUntil(ended(h.conn, runId));
  await h.runner.handle({ op: 'apply', runId: runId as never, target: 'global' });
  await second;

  const decided = (chat: string): unknown => h.conn.prepare("SELECT json_extract(json_extract(payload_json, '$.text'), '$.decision.target') AS target FROM items WHERE session_id = ? AND item_key = ?").get(chat, `abtest:${runId}`);
  expect([decided(OLD), decided(NEW)]).toEqual([{ target: null }, { target: 'global' }]);
  expect(await h.deliver()).toEqual([NEW]);
});

test('an unreplayable A/B run reports one failure to the primary after handover', async () => {
  const h = abTests(() => undefined, () => Promise.resolve(), new Error('Missing commit'));
  const finished = new Promise<void>(resolve => {
    const stop = h.conn.onChange(({ table }) => {
      if (table === 'domain_events') { stop(); resolve(); }
    });
  });
  const runId = await h.start();
  await finished;
  expect(pipelineFacts(h.conn)).toEqual([{ kind: 'abtest.failed', subject: runId, scope: null }]);
  handOver(h.conn);
  expect(await h.deliver()).toEqual([NEW]);
  expect(h.conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain(`(run ${runId}) failed: No trial could be replayed`);
});

test('owner cancellation of a Lead-started A/B run stops the card without a scorecard', async () => {
  const h = abTests(() => undefined, () => Promise.resolve());
  const runId = await h.start();
  await h.runner.stop(runId, 'owner');
  expect(cards(h.conn, `abtest:${runId}`)).toEqual({ [OLD]: 'stopped' });
  expect(pipelineFacts(h.conn)).toEqual([]);
  expect(mailedChats(h.conn)).toEqual([]);
});
});

describe('job-inputs', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project() {
  const root = mkdtempSync(join(tmpdir(), 'relay-job-inputs-'));
  dirs.push(root);
  const dataDir = join(root, 'data');
  const recordsDir = join(dataDir, 'records');
  const repoDir = join(root, 'repo');
  const worktreeDir = join(dataDir, 'worktrees', 'build', 'r1');
  const jobDir = join(root, 'job');
  const write = (file: string, text: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };
  write(join(recordsDir, 'designs', 'home.html'), '<p>home</p>');
  write(join(recordsDir, 'docs', 'rules.md'), '---\nsummary: The rules\n---\n\nBody');
  write(join(dataDir, 'uploads', 'the brief.pdf'), 'pdf');
  const log = write(join(repoDir, '.git', 'worktrees', 'r1', 'relay-checks', 'check.log'), 'boom');
  mkdirSync(worktreeDir, { recursive: true });
  const inputs = jobInputs({ recordsDir, repoDir, worktreeDir, jobDir });
  const staged = (name: string): string => readFileSync(join(jobDir, name), 'utf8');
  return { dataDir, recordsDir, repoDir, worktreeDir, jobDir, log, inputs, staged };
}

test('a remote prompt names staged copies of its records, docs and logs, and no path on this computer', async () => {
  const { dataDir, recordsDir, repoDir, worktreeDir, log, inputs, staged } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  for (const path of ['designs/home.html', 'uploads/the brief.pdf']) {
    conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', ?, '', 1)").run(path);
  }
  const plan = `Match ${recordsDir}/designs/home.html. Edit ${worktreeDir}/src/a.ts:12, then run in ${repoDir}.`;
  const task = await buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan }, 'build', `Full log: ${log}`, inputs);
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'build', job: 'Build', paths: ['src/a.ts'], protectedPatterns: ['compile('], pureRoots: [],
  }], new Map([['build', new Map([['compile(', 0]])]]));
  new EngineeringStandardsStore(conn, 'project').save(0, [{ do: `Edit ${worktreeDir}/src/a.ts:12`, dont: `Copy ${repoDir}/old.ts` }]);
  const assemble = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 1, rows: [{ do: `Read ${recordsDir}/designs/home.html`, dont: 'Guess.' }] }),
  });
  const text = await assemble({ sessionId: 'x', instructions: 'Role', task, inputs });

  expect(text).toContain('| Read ../inputs/1-home.html | Guess. |\n| Edit src/a.ts:12 | Copy old.ts |');
  expect(text).toContain(GUIDE_INDEX);
  expect(text).toContain('- `Build` — `src/a.ts`');
  expect(text).not.toContain(dataDir);
  expect(text).not.toContain(repoDir);
  expect(text).toContain('- Design: ../inputs/1-home.html (from slice)');
  expect(text).toContain('- Upload: ../inputs/2-the-brief.pdf (from slice)');
  expect(text).toContain('Match ../inputs/1-home.html. Edit src/a.ts:12, then run in ..');
  expect(text).toContain('Full log: ../inputs/4-check.log');
  expect(text).toContain('# Project docs (read when relevant)\n\n- ../inputs/3-rules.md — The rules');
  expect(inputs.staged().toSorted()).toEqual(['1-home.html', '2-the-brief.pdf', '3-rules.md', '4-check.log']);
  expect(staged('1-home.html')).toBe('<p>home</p>');
  expect(staged('4-check.log')).toBe('boom');

  const unsafe = promptAssembler(conn, {
    recordsDir, readHost: async () => ({ rev: 2, rows: [{ do: `Read ${dataDir}/project.db`, dont: 'Guess.' }] }),
  });
  await expect(unsafe({ sessionId: 'x', instructions: 'Role', task, inputs })).rejects.toThrow(MissingInputError);
});

test('a path is known by where it starts and ends, and files added at once are numbered in the order asked', async () => {
  const { recordsDir, repoDir, inputs } = project();
  const [home, brief] = await Promise.all([inputs.add('designs/home.html'), inputs.add('uploads/the brief.pdf')]);
  expect([home, brief]).toEqual(['../inputs/1-home.html', '../inputs/2-the-brief.pdf']);
  const page = `${recordsDir}/designs/home.html`;
  for (const [text, expected] of [
    [`${page}:3-9, ${page}:12:5.`, `${home}:3-9, ${home}:12:5.`],
    [`${page}#top,${page}`, `${home}#top,${home}`],
    [`see packages${repoDir}/foo.ts`, `see packages${repoDir}/foo.ts`],
    [`file://${repoDir}/foo.ts -I${repoDir}/lib "a\\n${repoDir}/b.ts"`, 'file://foo.ts -Ilib "a\\nb.ts"'],
  ] as const) expect(await inputs.rewrite(text)).toBe(expected);
});

test('an input that cannot be staged fails the prompt, so the step stays local', async () => {
  const { dataDir, recordsDir, repoDir, inputs } = project();
  const conn = testProject();
  addSlice(conn, 's1');
  conn.prepare("INSERT INTO record_attachments (slice_id, path, note, created_at) VALUES ('s1', 'reports/gone.md', '', 1)").run();
  await expect(buildSliceTask(conn, recordsDir, { id: 's1', title: 'T', plan: 'P' }, 'build', 'Go', inputs)).rejects.toThrow(MissingInputError);
  for (const path of [`${recordsDir}/reports/gone.md`, `${dataDir}/project.db`, `${repoDir}/.git/gone.log`]) {
    await expect(inputs.rewrite(`Read ${path}`)).rejects.toThrow(MissingInputError);
  }
  // A file that passed the check but cannot be copied (here a folder has its place).
  const late = project();
  mkdirSync(join(late.jobDir, '1-home.html'), { recursive: true });
  await expect(late.inputs.add('designs/home.html')).rejects.toThrow(MissingInputError);
});

test('job-input-binding scopes the starting commit to the authenticated caller, even on the same dispatch', async () => {
  const server = new ToolServer({ task_done: (_, caller) => JobCaller.inputOf(caller) });
  const input = { inputCommit: 'a'.repeat(40), localPath: null };
  const job = new JobCaller('worker', DISPATCH, { preTurnHead: input.inputCommit, path: 'host' }, true);
  const lookup = (token: string) => server.call(token, 'task_done', { task: 1 });
  const token = server.grant(job);
  expect(await lookup(token)).toEqual({ ok: true, value: input });
  expect(await lookup(server.grant({ ...job }))).toEqual({ ok: true, value: undefined });
  job.expire();
  expect(await lookup(token)).toEqual({ ok: true, value: undefined });
});
});

describe('slice-mail', () => {
const docs = workflow('docs', { usesWorktree: false });
const gate = workflow('feature').steps.find((step) => step.step_name === 'human_gate')!;
/** Docs whose last step is the owner's gate. */
const gateLast: Workflow = { ...docs, id: 'wf-gate-last', slug: 'gate-last', steps: [docs.steps[0]!, { ...gate, enabled: true }] };
const reviewed = workflow('bugfix', { usesWorktree: false });
const empty: Workflow = { ...docs, id: 'wf-empty', slug: 'empty', steps: [] };

const BLOCKED: StepResult = { outcome: 'failed', summary: 'blocked', hold: { code: 'needs_decision', reason: 'Which way?' } };

const open: PipelineCoordinator[] = [];
afterEach(async () => {
  for (const pipeline of open.splice(0)) await pipeline.close();
  vi.restoreAllMocks();
});

function harness(script: Parameters<typeof scriptedAdapters>[0] = {}, slug = 'docs', adapters?: CoordinatorOptions['steps']) {
  const conn = testProject();
  addSlice(conn, 's1', 'planned');
  conn.prepare("UPDATE slices SET workflow_slug = ? WHERE id = 's1'").run(slug);
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  // Before the fixture's full quota window resets.
  const clock = testClock(1_000);
  const snapshots = {
    workflows: { workflows: [docs, gateLast, empty, reviewed], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters ?? scriptedAdapters(script).adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: idleMergeQueue(),
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
  });
  open.push(pipeline);
  const mail = () => (conn.prepare('SELECT body FROM agent_mail ORDER BY id').all() as { body: string }[]).map(({ body }) => body);
  const build = () => pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as never, leadSessionId: 'lead' as never });
  const stop = (actor?: 'lead') => pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: 's1' as never, ...(actor ? { actor } : {}) });
  const reaches = async (done: () => boolean) => {
    for (let turn = 0; turn < 100 && !done(); turn++) await new Promise(resolve => setImmediate(resolve));
    expect(done()).toBe(true);
  };
  const held = () => reaches(() => sliceRow(conn, 's1').hold !== null);
  return { conn, pipeline, clock, snapshots, mail, build, stop, reaches, held };
}

describe('only closing results reach the Lead outbox', () => {
  test.each([
    ['completion', {}, 'docs', true],
    ['a step that needs a decision', { build: [BLOCKED] }, 'docs', false],
    ['an owner gate', {}, 'gate-last', false],
    ['a queued slice that cannot start', {}, 'empty', false],
  ])('%s stays settled across another drive', async (_case, script, slug, completed) => {
    const h = harness(script, slug);
    await h.build();
    if (completed) await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    else await h.held();
    h.pipeline.carryOn();
    (h.pipeline as unknown as { drive(id: string): void }).drive('s1');

    await h.pipeline.close();
    expect(h.mail()).toEqual(completed ? [expect.stringContaining('completed in')] : []);
    expect(h.conn.prepare("SELECT listener FROM event_deliveries WHERE listener = 'lead'").all()).toHaveLength(completed ? 1 : 0);
  });

  test('a slice whose next step has no quota left stays in its batch until recovery', async () => {
    const steps = scriptedAdapters().adapters;
    const h = harness({}, 'bugfix', {
      ...steps,
      agent: { run: (context) => {
        if (context.step.step_name === 'build') h.snapshots.quota = { subscriptions: [subscription('claude', 100)] } as never;
        return steps.agent.run(context);
      } },
    });
    await h.build();
    await h.held();

    expect(sliceRow(h.conn, 's1').hold?.code).toBe('quota');
    expect(h.mail()).toHaveLength(0);
    expect(h.conn.prepare('SELECT batch_id FROM slices').get()?.batch_id).toBeTruthy();
    h.snapshots.quota = { subscriptions: [subscription('claude', 0)] } as never;
    h.pipeline.resume();
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toHaveLength(1);
  });

  test('a report that cannot be written rolls the completion back with it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness();
    h.conn.db.exec("CREATE TRIGGER no_mail BEFORE INSERT ON agent_mail BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await h.build();
    await h.reaches(() => logged.mock.calls.length > 0);

    expect(sliceRow(h.conn, 's1').state).toBe('active');
    expect(h.conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE to_state = 'completed'").get()).toEqual({ n: 0 });
    expect(h.conn.prepare('SELECT kind FROM domain_events').all()).toEqual([]);
    expect(h.conn.prepare('SELECT batch_id FROM slices').get()?.batch_id).toBeTruthy();
    expect(h.mail()).toEqual([]);
  });

  test('repeated holds stay quiet and acceptance reports completion once', async () => {
    const h = harness({ build: [BLOCKED, BLOCKED] });
    await h.build();
    await h.held();
    h.clock.add(1);
    await h.pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: 's1' as never });
    await h.held();
    expect(h.mail()).toEqual([]);

    await h.pipeline.handlers['pipeline.resolve']({ of: 'held', settle: 'accept', sliceId: 's1' as never } as never);
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toEqual([expect.stringContaining('completed')]);
  });

  test.each([undefined, 'lead'] as const)('a single stop by %s stays quiet', async (actor) => {
    const h = harness({ build: ['hang'] });
    await h.build();
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'active');
    await h.stop(actor);

    expect(h.mail()).toHaveLength(0);
  });

  test.each([true, false])('a final gate reports only a completed milestone (approve %s)', async (approve) => {
    const h = harness({}, 'gate-last');
    await h.build();
    await h.held();
    h.clock.add(125_000);
    await h.pipeline.handlers['pipeline.resolve']({ of: 'gate', sliceId: 's1' as never, approve });
    await h.pipeline.close();

    expect(h.mail()).toEqual(approve ? ['Slice "Slice s1" completed in 2m 5s.\nMilestone "Engine" is complete: 1 slice(s) done.'] : []);
  });
});
});
