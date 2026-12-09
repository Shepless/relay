// A coordinated worker whose turn ends blank after Relay blocked one of its tool calls fails, and Lead is told so;
// one that recovers with a reply, or reports, still completes. Real `project.db`, real ACP sessions over an in-memory runner.
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { tempRepo, testWorktrees } from '../git/fixture';
import { addSlice, testProject } from '../pipeline/fixture';
import type { Snapshots } from '../views/session';
import { coordTools } from './coord-tools';
import { AGENT_WORK_ROOT, type SandboxHostState } from '../sandbox/launch';
import { ToolServer, type ToolCaller, type ToolHandler } from './server';

const LEAD = '00000000-0000-4000-8000-00000000000f';
const lead: ToolCaller = { role: 'lead', readOnly: false, sessionId: LEAD, dispatchId: null };
const CODER = { name: 'Coder', role: 'build', readOnly: false, instructions: 'You write code.', tools: [], knowledgePacks: [] };
const SNAPSHOTS: Snapshots = { workflows: null, config: null, quota: null, agents: [CODER] };
const REASON = 'Turn ended with no reply after Relay blocked a tool call';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What the worker does after its edit is refused: ends silent, writes whitespace only, writes a reply, or reports done. */
type Then = 'blank' | 'whitespace' | 'reply' | 'report';

/** Lead's coordination tools over a runner that tries an edit (refused: a review worker only looks), then does `then`. */
function setup(then: Then, sandbox?: () => SandboxHostState | null) {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1)`);
  let arrived: () => void = () => undefined;
  const mailed = new Promise<void>((resolve) => (arrived = resolve));
  const plans: unknown[] = [];
  const spawn = (...args: unknown[]) => {
    plans.push(args[5]);
    let token = '';
    const live = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: {} };
        if (method === 'session/new') {
          const { env } = (params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0] ?? { env: [] };
          token = toolTokenOf(env);
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt') return {};
        await live.peer.request('session/request_permission', {
          sessionId: 'thread-1', toolCall: { toolCallId: 'e1', kind: 'edit', title: 'Edit a.ts' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        });
        if (then === 'whitespace') live.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' \n\t ' } } });
        if (then === 'reply') live.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looked: it is fine.' } } });
        if (then === 'report') await server.call(token, 'report_done', { outcome: 'succeeded', summary: 'Reviewed, no change needed' });
        await new Promise((resolve) => setImmediate(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const tools = coordTools({
    conn, blobs: new BlobStore(join(root, 'blobs')), repoDir: repo, worktrees: testWorktrees(conn, root, repo), spawn,
    tools: { get server(): ToolServer { return server; }, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => SNAPSHOTS, onMail: () => arrived(), now: () => 50, ...(sandbox ? { sandbox } : {}),
  });
  const server = new ToolServer(tools.handlers);
  cleanups.push(() => tools.drain());
  return { conn, tools: tools.handlers, mailed, drain: () => tools.drain(), plans };
}

const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, lead));

/** Starts one review worker on a fresh run and waits for Lead's mail and for the worker to have settled. */
async function runWorker(then: Then, sandbox?: () => SandboxHostState | null) {
  const { conn, tools, mailed, drain, plans } = setup(then, sandbox);
  const { runId } = await call(tools, 'run_create', { objective: 'Review' }) as { runId: string };
  const { taskId } = await call(tools, 'task_create', { runId, title: 'Review', spec: 'Review it', role: 'review' }) as { taskId: string };
  const { dispatchId } = await call(tools, 'worker_start', { taskId, agent: 'Coder' }) as { dispatchId: string };
  await mailed;
  await drain(); // waits for the worker's runner to have gone and its turn settled
  const dispatch = conn.prepare('SELECT outcome, last_error AS error FROM step_dispatches WHERE id = ?').get(dispatchId) as { outcome: string; error: string | null };
  const task = conn.prepare("SELECT json_extract(pipeline_json, '$.tasks[0].state') AS state FROM runs WHERE id = ?").get(runId) as { state: string };
  const blocked = conn.prepare("SELECT count(*) AS n FROM items AS i JOIN turns AS t ON t.id = i.turn_id WHERE t.dispatch_id = ? AND json_extract(i.payload_json, '$.relayBlockedReason') IS NOT NULL").get(dispatchId) as { n: number };
  const { messages } = await call(tools, 'inbox') as { messages: { kind: string; body: string }[] };
  return { dispatch, task: task.state, blocked: blocked.n, messages, plans };
}

test('a coordinated look-only worker is launched under Landlock when the host allows it, and never on a fallback host', async () => {
  const host = (unrestricted: boolean): SandboxHostState => ({
    status: unrestricted ? { mode: 'os-landlock', landlockAbi: 4, unrestrictedExecute: true, reasons: [] } : { mode: 'fallback', landlockAbi: 4, unrestrictedExecute: false, reasons: ['x'] },
    helper: '/usr/local/bin/relay-sandbox', optionB: false, agentWorkRoot: AGENT_WORK_ROOT, agentGid: null,
  });
  const held = await runWorker('report', () => host(true));
  expect(held.plans).toEqual([expect.objectContaining({ helper: '/usr/local/bin/relay-sandbox', optionB: false, config: expect.objectContaining({ readOnly: expect.arrayContaining(['/']) }) })]);
  const fallback = await runWorker('report', () => host(false));
  expect(fallback.plans).toEqual([null]);
});

test('a worker whose turn ends blank after Relay blocked a tool call fails, and Lead is mailed why', async () => {
  for (const then of ['blank', 'whitespace'] as const) {
    const { dispatch, task, blocked, messages } = await runWorker(then);
    expect(blocked).toBe(1);
    expect(dispatch).toEqual({ outcome: 'failed', error: REASON });
    expect(task).toBe('failed');
    expect(messages).toMatchObject([{ kind: 'report', body: expect.stringContaining(`failed: ${REASON}`) }]);
  }
});

test('a worker that replies after a blocked tool call, or reports done, still completes', async () => {
  for (const then of ['reply', 'report'] as const) {
    const { dispatch, task, blocked, messages } = await runWorker(then);
    expect(blocked).toBe(1);
    expect(dispatch).toEqual({ outcome: 'succeeded', error: null });
    expect(task).toBe('completed');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain('completed');
    expect(messages[0]?.body).not.toContain(REASON);
  }
});

// worker_read: Lead reads any dispatch of the project, read-only; worker_stop and send stay with a worker's own chat.
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000aa';
const WORKER_D = '00000000-0000-4000-8000-000000000d01';
const BUILD_D = '00000000-0000-4000-8000-000000000d02';
const TEST_D = '00000000-0000-4000-8000-000000000d03';
const MERGE_D = '00000000-0000-4000-8000-000000000d04';

/** A project with a worker of another chat's, and a slice run's build (model), test (`command`) and merge dispatches. */
function readSetup() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = testProject(join(root, 'project.db'));
  cleanups.push(() => conn.db.close());
  const blobs = new BlobStore(join(root, 'blobs'));
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES
      ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1), ('${OTHER_CHAT}', 'Lead', 'claude', 'opus', 0, 'idle', 1, 1);
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rw', '${OTHER_CHAT}', 'Look', '{}', 'running', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rs', 's1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, created_at, updated_at) VALUES
      ('${WORKER_D}', 'rw', 'rw/t1', 'agent', 'build', 1, 'claude', 'sonnet', 'high', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, runner_kind, model_id, effort, state, outcome, verdict,
      failure_kind, last_error, summary, findings_json, created_at, updated_at, ended_at) VALUES
      ('${BUILD_D}', 'rs', 'build', 'agent', 'build', 2, 'codex', 'gpt', 'medium', 'ended', 'failed', NULL, 'runner_error', 'Runner died', 'Half done', '[{"title":"x"}]', 1, 1, 2),
      ('${TEST_D}', 'rs', 'test', 'command', NULL, 1, NULL, NULL, NULL, 'ended', 'failed', NULL, 'tests_failed', 'Tests failed', NULL, NULL, 3, 3, 4),
      ('${MERGE_D}', 'rs', 'merge', 'merge', NULL, 1, NULL, NULL, NULL, 'ended', 'completed', NULL, NULL, NULL, NULL, NULL, 5, 5, 6);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at) VALUES
      ('sw', 'Coder', 'claude', 'sonnet', '${WORKER_D}', '${OTHER_CHAT}', 'open', 1, 1), ('sb', 'Coder', 'codex', 'gpt', '${BUILD_D}', NULL, 'closed', 1, 1);`);
  const item = conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, 'assistant_message', ?4, 1, 1)`);
  for (let n = 1; n <= 260; n += 1) item.run('sb', `m${n}`, n, JSON.stringify({ text: `line ${n}` }));
  item.run('sw', 'm1', 1, JSON.stringify({ text: 'worker says hi' }));
  const big = blobs.put(`${'x'.repeat(10_000)}TAIL`).hash;
  const check = conn.prepare(`INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, passed, failed, duration_ms, output_hash, cpu_ms, peak_rss_mb, lease_wait_ms, created_at)
    VALUES ('s1', ?, ?, ?, 1, ?, 100, ?, 50, 300, 7, ?)`);
  for (let n = 1; n <= 7; n += 1) check.run(TEST_D, `npm test #${n}`, 'failed', n, n === 7 ? big : null, 10 + n);
  check.run(MERGE_D, 'npm run check', 'passed', 0, null, 30);
  const tools = coordTools({
    conn, blobs, repoDir: repo, worktrees: testWorktrees(conn, root, repo), spawn: () => { throw new Error('no runner here'); },
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => SNAPSHOTS, onMail: () => undefined, now: () => 50,
  });
  cleanups.push(() => tools.drain());
  return { conn, tools: tools.handlers };
}

type Read = { kind: string; stepType: string; state: string; items: { ordinal: number }[]; more: { before: number } | null; checkRuns: Record<string, unknown>[] } & Record<string, unknown>;

test('worker_read reads a coordinated worker, even one another chat started', async () => {
  const { tools } = readSetup();
  const read = await call(tools, 'worker_read', { dispatchId: WORKER_D }) as Read;
  expect(read).toMatchObject({ kind: 'worker', runId: 'rw', sliceId: null, stepName: 'rw/t1', role: 'build', attempt: 1, state: 'running',
    route: { runner: 'claude', model: 'sonnet', effort: 'high' }, sessionId: 'sw', more: null, checkRuns: [] });
  expect(read.items).toMatchObject([{ kind: 'assistant_message' }]);
});

test('worker_read reads a pipeline model step: its outcome, findings and a bounded page of its transcript', async () => {
  const { tools } = readSetup();
  const read = await call(tools, 'worker_read', { dispatchId: BUILD_D }) as Read;
  expect(read).toMatchObject({ kind: 'pipeline', runId: 'rs', sliceId: 's1', stepName: 'build', stepType: 'agent', attempt: 2, state: 'failed',
    route: { runner: 'codex', model: 'gpt', effort: 'medium' }, verdict: null, failureKind: 'runner_error', lastError: 'Runner died',
    summary: 'Half done', findings: [{ title: 'x' }], checkRuns: [] });
  expect(read.items.map((item) => item.ordinal)).toEqual(Array.from({ length: 50 }, (_, n) => 211 + n));
  expect(read.more).toEqual({ before: 211 });
});

test('worker_read caps limit at 200 and pages back through before', async () => {
  const { tools } = readSetup();
  const capped = await call(tools, 'worker_read', { dispatchId: BUILD_D, limit: 1000 }) as Read;
  expect(capped.items).toHaveLength(200);
  expect(capped.items[0]?.ordinal).toBe(61);
  expect(capped.more).toEqual({ before: 61 });
  const older = await call(tools, 'worker_read', { dispatchId: BUILD_D, limit: 200, before: 61 }) as Read;
  expect(older.items.map((item) => item.ordinal)).toEqual(Array.from({ length: 60 }, (_, n) => n + 1));
  expect(older.more).toBeNull();
  await expect(call(tools, 'worker_read', { dispatchId: BUILD_D, limit: 0 })).rejects.toThrow('limit');
});

test('worker_read reads a command step\'s newest 5 check runs with a 4 KB output tail, and a merge step\'s', async () => {
  const { tools } = readSetup();
  const read = await call(tools, 'worker_read', { dispatchId: TEST_D }) as Read;
  expect(read).toMatchObject({ kind: 'pipeline', stepType: 'command', route: null, failureKind: 'tests_failed', items: [], more: null });
  expect(read.checkRuns.map((run) => run.command)).toEqual(['npm test #7', 'npm test #6', 'npm test #5', 'npm test #4', 'npm test #3']);
  const [newest] = read.checkRuns;
  expect(newest).toMatchObject({ outcome: 'failed', failed: 7, durationMs: 100, cpuMs: 50, peakRssMb: 300, leaseWaitMs: 7, countsKnown: false });
  expect(newest?.outputTail).toHaveLength(4096);
  expect(String(newest?.outputTail).endsWith('TAIL')).toBe(true);
  expect(read.checkRuns[1]?.outputTail).toBeNull();
  const merge = await call(tools, 'worker_read', { dispatchId: MERGE_D }) as Read;
  expect(merge).toMatchObject({ stepType: 'merge', state: 'completed', checkRuns: [{ command: 'npm run check', outcome: 'passed' }] });
  await expect(call(tools, 'worker_read', { dispatchId: '00000000-0000-4000-8000-000000000dff' })).rejects.toThrow('No dispatch');
});

test('worker_stop and send refuse pipeline dispatches and other chats\' workers, and worker_read writes nothing', async () => {
  const { conn, tools } = readSetup();
  const before = conn.prepare('SELECT count(*) AS n FROM agent_mail').get() as { n: number };
  for (const dispatchId of [BUILD_D, TEST_D, WORKER_D]) {
    await expect(call(tools, 'worker_stop', { dispatchId })).rejects.toThrow('of yours');
    await expect(call(tools, 'send', { to: dispatchId, subject: 'Hi', body: 'Stop' })).rejects.toThrow('of yours');
    await call(tools, 'worker_read', { dispatchId });
  }
  expect(conn.prepare('SELECT count(*) AS n FROM agent_mail').get()).toEqual(before);
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM step_dispatches WHERE id = ?').get(WORKER_D)).toEqual({ state: 'running', endedAt: null });
});
