// `worker_read` reads any dispatch of the project read-only (a worker of any chat, a pipeline model, command or merge
// step); `task_done` ticks a slice's plan for its builder only.
import { BlobStore } from '@relay-v3/storage';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { tempRepo } from '../git/fixture';
import { addSlice, testProject } from '../pipeline/fixture';
import type { ToolCaller } from './server';
import { taskDoneTool } from './task-done';
import { recordDispatchHandoff } from '../pipeline/runtime';
import { projectHandlers } from '../views/project-handlers';
import { workerReadTool } from './worker-read';

const LEAD = '00000000-0000-4000-8000-00000000000f';
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000aa';
const WORKER_D = '00000000-0000-4000-8000-000000000d01';
const BUILD_D = '00000000-0000-4000-8000-000000000d02';
const TEST_D = '00000000-0000-4000-8000-000000000d03';
const MERGE_D = '00000000-0000-4000-8000-000000000d04';
const FAN_RUN = '00000000-0000-4000-8000-0000000000f1';
const LANE_A = '00000000-0000-4000-8000-000000000e01';
const LANE_B = '00000000-0000-4000-8000-000000000e02';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };
const builder = (dispatchId: string): ToolCaller => ({ role: 'worker', sessionId: 'sb', dispatchId: dispatchId as ToolCaller['dispatchId'] });

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** A project with a worker of another chat's, and a slice run's build (model), test (`command`) and merge dispatches. */
function setup() {
  const { root, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject(join(root, 'project.db'));
  cleanups.push(() => conn.db.close());
  const blobs = new BlobStore(join(root, 'blobs'));
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES
      ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1), ('${OTHER_CHAT}', 'Chat', 'claude', 'opus', 0, 'idle', 1, 1);
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rw', '${OTHER_CHAT}', 'Look', '{}', 'running', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rs', 's1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at) VALUES
      ('${WORKER_D}', 'rw', 'rw/t1', 'agent', 'build', 1, 'claude', 'sonnet', 'high', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, outcome, verdict,
      failure_kind, last_error, summary, findings_json, created_at, updated_at, ended_at) VALUES
      ('${BUILD_D}', 'rs', 'build', 'agent', 'build', 2, 'codex', 'gpt', 'medium', 'ended', 'failed', NULL, 'runner_error', 'Runner died', 'Half done', '[{"title":"x"}]', 1, 1, 2),
      ('${TEST_D}', 'rs', 'test', 'command', NULL, 1, NULL, NULL, NULL, 'ended', 'failed', NULL, 'tests_failed', 'Tests failed', NULL, NULL, 3, 3, 4),
      ('${MERGE_D}', 'rs', 'merge', 'merge', NULL, 1, NULL, NULL, NULL, 'ended', 'completed', NULL, NULL, NULL, NULL, NULL, 5, 5, 6);
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${FAN_RUN}', '${OTHER_CHAT}', 'Compare', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, config_json, state, outcome, created_at, updated_at, ended_at) VALUES
      ('${LANE_A}', '${FAN_RUN}', 'think', 'agent', 'plan', 1, 'claude', 'opus', '{"round":1,"lane":0}', 'ended', 'completed', 1, 1, 2),
      ('${LANE_B}', '${FAN_RUN}', 'think', 'agent', 'plan', 2, 'codex', 'gpt', '{"round":1,"lane":1}', 'running', NULL, 1, 1, NULL);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at) VALUES
      ('sw', 'Coder', 'claude', 'sonnet', '${WORKER_D}', '${OTHER_CHAT}', 'open', 1, 1), ('sb', 'Coder', 'codex', 'gpt', '${BUILD_D}', NULL, 'closed', 1, 1);
    INSERT INTO slice_checklist (slice_id, position, text, done) VALUES ('s1', 1, 'First', 0), ('s1', 2, 'Second', 0);`);
  const item = conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, 'assistant_message', ?4, 1, 1)`);
  for (let n = 1; n <= 260; n += 1) item.run('sb', `m${n}`, n, JSON.stringify({ text: `line ${n}` }));
  item.run('sw', 'm1', 1, JSON.stringify({ text: 'worker says hi' }));
  const big = blobs.put(`${'x'.repeat(10_000)}TAIL`).hash;
  const check = conn.prepare(`INSERT INTO check_runs (slice_id, dispatch_id, command, cwd, outcome, passed, failed, duration_ms, output_hash, cpu_ms, peak_rss_mb, lease_wait_ms, created_at)
    VALUES ('s1', ?, ?, ?, ?, 1, ?, 100, ?, 50, 300, 7, ?)`);
  for (let n = 1; n <= 22; n += 1) check.run(TEST_D, `npm test #${n}`, n === 22 ? 'ticket fetcher' : '.', 'failed', n, n === 22 ? big : null, 10 + n);
  check.run(MERGE_D, 'npm run check', '.', 'passed', 0, null, 40);
  return { conn, blobs, read: workerReadTool({ conn, blobs, pipeline: projectHandlers(conn, () => 1, blobs) }), taskDone: taskDoneTool(conn, () => 50) };
}

type Read = { kind: string; stepType: string; state: string; items: { ordinal: number }[]; more: { before: number } | null; checkRuns: Record<string, unknown>[] } & Record<string, unknown>;

test('worker_read reads a coordinated worker, even one another chat started', async () => {
  const { read } = setup();
  const worker = await read({ dispatchId: WORKER_D }, lead) as Read;
  expect(worker).toMatchObject({ kind: 'worker', runId: 'rw', sliceId: null, stepName: 'rw/t1', role: 'build', attempt: 1, state: 'running',
    route: { runner: 'claude', model: 'sonnet', effort: 'high' }, sessionId: 'sw', more: null, checkRuns: [] });
  expect(worker.items).toMatchObject([{ kind: 'assistant_message' }]);
});

test('worker_read reads a pipeline model step: its outcome, findings and a bounded page of its transcript', async () => {
  const { read } = setup();
  const step = await read({ dispatchId: BUILD_D }, lead) as Read;
  expect(step).toMatchObject({ kind: 'pipeline', runId: 'rs', sliceId: 's1', stepName: 'build', stepType: 'agent', attempt: 2, state: 'failed',
    route: { runner: 'codex', model: 'gpt', effort: 'medium' }, verdict: null, failureKind: 'runner_error', lastError: 'Runner died',
    summary: 'Half done', findings: [{ title: 'x' }], checkRuns: [] });
  expect(step.items.map((each) => each.ordinal)).toEqual(Array.from({ length: 50 }, (_, n) => 211 + n));
  expect(step.more).toEqual({ before: 211 });
});

test('worker_read caps limit at 200 and pages back through before', async () => {
  const { read } = setup();
  const capped = await read({ dispatchId: BUILD_D, limit: 1000 }, lead) as Read;
  expect(capped.items).toHaveLength(200);
  expect(capped.items[0]?.ordinal).toBe(61);
  expect(capped.more).toEqual({ before: 61 });
  const older = await read({ dispatchId: BUILD_D, limit: 200, before: 61 }, lead) as Read;
  expect(older.items.map((each) => each.ordinal)).toEqual(Array.from({ length: 60 }, (_, n) => n + 1));
  expect(older.more).toBeNull();
  await expect(read({ dispatchId: BUILD_D, limit: 0 }, lead)).rejects.toThrow('limit');
});

test('worker_read reads a command step\'s newest 20 check runs, each with its folder, and a 4 KB output tail, and a merge step\'s', async () => {
  const { read } = setup();
  const step = await read({ dispatchId: TEST_D }, lead) as Read;
  expect(step).toMatchObject({ kind: 'pipeline', stepType: 'command', route: null, failureKind: 'tests_failed', items: [], more: null });
  expect(step.checkRuns.map((run) => run.command)).toEqual(Array.from({ length: 20 }, (_, n) => `npm test #${22 - n}`));
  const [newest] = step.checkRuns;
  expect(newest).toMatchObject({ cwd: 'ticket fetcher', outcome: 'failed', failed: 22, durationMs: 100, cpuMs: 50, peakRssMb: 300, leaseWaitMs: 7, countsKnown: false });
  expect(newest?.outputTail).toHaveLength(4096);
  expect(String(newest?.outputTail).endsWith('TAIL')).toBe(true);
  expect(step.checkRuns[1]?.outputTail).toBeNull();
  expect(await read({ dispatchId: MERGE_D }, lead)).toMatchObject({ stepType: 'merge', state: 'completed', checkRuns: [{ command: 'npm run check', outcome: 'passed' }] });
  await expect(read({ dispatchId: '00000000-0000-4000-8000-000000000dff' }, lead)).rejects.toThrow('No dispatch');
});

test('worker_read adds the full handoff only when asked: inline, from its blob, or empty for a step from before handoffs', async () => {
  const { conn, blobs, read } = setup();
  const long = 'é'.repeat(1500);
  recordDispatchHandoff(conn, blobs, WORKER_D, { kind: 'plan', text: 'Do it', fromStep: null });
  recordDispatchHandoff(conn, blobs, BUILD_D, { kind: 'review_to_repair', text: long, fromStep: 'review' });
  expect(await read({ dispatchId: BUILD_D }, lead)).not.toHaveProperty('handoff');
  expect(await read({ dispatchId: WORKER_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: 'plan', text: 'Do it', fromStep: null } });
  expect(await read({ dispatchId: BUILD_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: 'review_to_repair', text: long, tokens: 375, fromStep: 'review' } });
  expect(await read({ dispatchId: TEST_D, includeHandoff: true }, lead)).toMatchObject({ handoff: { kind: null, text: '', tokens: 0 } });
});

test('task_done is shown to a slice\'s builder only, and ticks the task of the slice it builds', () => {
  const { conn, taskDone } = setup();
  expect(taskDone.shownTo?.(builder(WORKER_D))).toBe(false);
  expect(taskDone.shownTo?.(builder(BUILD_D))).toBe(true);
  expect(() => taskDone({ task: 1 }, builder(WORKER_D))).toThrow('This session builds no slice');
  expect(() => taskDone({ task: 9 }, builder(BUILD_D))).toThrow('no task 9');

  expect(taskDone({ task: 2 }, builder(BUILD_D))).toEqual({ ticked: 2 });
  expect(conn.prepare('SELECT position, done FROM slice_checklist ORDER BY position').all()).toEqual([{ position: 1, done: 0 }, { position: 2, done: 1 }]);
});

test('worker_read lists every lane of a run, and refuses a run id given with a dispatch id or an unknown run', async () => {
  const { read } = setup();
  expect(await read({ runId: FAN_RUN }, lead)).toEqual({ runId: FAN_RUN, dispatches: [
    { dispatchId: LANE_A, step: 'think', lane: 1, runner: 'claude', model: 'opus', state: 'completed' },
    { dispatchId: LANE_B, step: 'think', lane: 2, runner: 'codex', model: 'gpt', state: 'running' },
  ] });
  await expect(read({ runId: FAN_RUN, dispatchId: LANE_A }, lead)).rejects.toThrow('not both');
  await expect(read({}, lead)).rejects.toThrow('dispatchId is needed');
  await expect(read({ runId: '00000000-0000-4000-8000-0000000000f2' }, lead)).rejects.toThrow('That run has no dispatches');
});

test('another chat reads only the playbook runs it owns, never another chat\'s or a slice run\'s', async () => {
  const { conn, read } = setup();
  const chat: ToolCaller = { role: 'chat', sessionId: OTHER_CHAT, dispatchId: null };
  conn.db.exec(`UPDATE runs SET workflow_kind = 'thinking' WHERE id = '${FAN_RUN}'`);
  expect(await read({ runId: FAN_RUN }, chat)).toMatchObject({ runId: FAN_RUN });
  expect(await read({ dispatchId: LANE_A }, chat)).toMatchObject({ runId: FAN_RUN });
  for (const args of [{ dispatchId: BUILD_D }, { dispatchId: WORKER_D }]) {
    await expect(read(args, chat)).rejects.toThrow('runs it started');
  }
  await expect(read({ runId: FAN_RUN }, { ...chat, sessionId: LEAD })).rejects.toThrow('runs it started');
});
