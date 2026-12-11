// Coordinated workers run in real ACP sessions over real `project.db`, auto-approve permissions, report back to Lead,
// and `worker_read` inspects any dispatch of the project read-only.
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { tempRepo, testWorktrees } from '../git/fixture';
import { addSlice, testProject } from '../pipeline/fixture';
import type { AgentPrompt, PromptAssembler } from '../knowledge/deliver';
import type { Snapshots } from '../views/session';
import { coordTools } from './coord-tools';
import { composeTools } from './actions';
import { ToolServer, type ToolCaller, type ToolHandler } from './server';

const LEAD = '00000000-0000-4000-8000-00000000000f';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };
const CODER = { name: 'Coder', role: 'build', instructions: 'You write code.', tools: [], custom: false };
const SNAPSHOTS: Snapshots = { workflows: null, config: null, quota: null, agents: [CODER] };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Then = 'reply' | 'report';

function setup(then: Then, assemble?: PromptAssembler) {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1)`);
  let arrived: () => void = () => undefined;
  const mailed = new Promise<void>((resolve) => (arrived = resolve));
  const answers: unknown[] = [];
  const spawn = () => {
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
        answers.push(await live.peer.request('session/request_permission', {
          sessionId: 'thread-1', toolCall: { toolCallId: 'e1', kind: 'edit', title: 'Edit a.ts' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        live.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'usage_update', used: 1_500, size: 200_000, cost: { amount: 0.25, currency: 'USD' } } });
        if (then === 'reply') live.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looked: it is fine.' } } });
        if (then === 'report') await server.call(token, 'report_done', { outcome: 'succeeded', summary: 'Reviewed, no change needed' });
        await new Promise((resolve) => setImmediate(resolve));
        return { stopReason: 'end_turn', usage: { inputTokens: 1_000, outputTokens: 500, cachedReadTokens: 0, cachedWriteTokens: 0 } };
      },
    });
    return live.child;
  };
  const tools = coordTools({
    conn, blobs: new BlobStore(join(root, 'blobs')), repoDir: repo, worktrees: testWorktrees(conn, root, repo), spawn,
    tools: { get server(): ToolServer { return server; }, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => SNAPSHOTS, onMail: () => arrived(), now: () => 50, ...(assemble ? { assemble } : {}),
  });
  const server = new ToolServer(tools.handlers);
  cleanups.push(() => tools.drain());
  return { conn, tools: composeTools(tools.handlers), mailed, drain: () => tools.drain(), answers };
}

const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, lead));

async function runWorker(then: Then) {
  const { conn, tools, mailed, drain, answers } = setup(then);
  const { runId } = await call(tools, 'workers', { action: 'create_run', objective: 'Review' }) as { runId: string };
  const { taskId } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Review', spec: 'Review it', role: 'review' }) as { taskId: string };
  const { dispatchId } = await call(tools, 'workers', { action: 'start', taskId, agent: 'Coder' }) as { dispatchId: string };
  await mailed;
  await drain();
  const dispatch = conn.prepare(`SELECT outcome, last_error AS error, input_tokens AS inputTokens, cost_usd AS costUsd, cost_source AS costSource
    FROM step_dispatches WHERE id = ?`).get(dispatchId) as { outcome: string; error: string | null; inputTokens: number; costUsd: number; costSource: string | null };
  const task = conn.prepare("SELECT json_extract(pipeline_json, '$.tasks[0].state') AS state FROM runs WHERE id = ?").get(runId) as { state: string };
  const { messages } = await call(tools, 'inbox') as { messages: { kind: string; body: string }[] };
  return { dispatch, task: task.state, messages, answers };
}

test('a coordinated worker auto-approves permissions, completes via mail reply or report_done, and rolls its turns onto its dispatch', async () => {
  for (const then of ['reply', 'report'] as const) {
    const { dispatch, task, messages, answers } = await runWorker(then);
    expect(answers).toEqual([{ outcome: { outcome: 'selected', optionId: 'yes' } }]);
    // report_done ends the dispatch mid-turn, before the prompt result's tokens; its turn is still rolled up once its runner has gone.
    expect(dispatch).toEqual({ outcome: 'succeeded', error: null, inputTokens: then === 'reply' ? 1_000 : 0, costUsd: 0.25, costSource: 'reported' });
    expect(task).toBe('completed');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain('completed');
  }
});

test('workers start finds its agent by name or role ignoring case, refuses an unknown one before writing anything, and gives the worker its packs', async () => {
  const prompts: AgentPrompt[] = [];
  const { conn, tools, mailed, drain } = setup('reply', async (input) => (prompts.push(input), input.task));
  const { runId } = await call(tools, 'workers', { action: 'create_run', objective: 'Build' }) as { runId: string };
  const { taskId } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Build', spec: 'Build it' }) as { taskId: string };
  const written = () => conn.prepare('SELECT (SELECT count(*) FROM step_dispatches) AS dispatches, (SELECT count(*) FROM sessions) AS sessions').get();

  await expect(call(tools, 'workers', { action: 'start', taskId, agent: 'Nobody' })).rejects.toThrow('No agent Nobody. Agents: Coder');
  expect(written()).toEqual({ dispatches: 0, sessions: 1 });

  const { dispatchId } = await call(tools, 'workers', { action: 'start', taskId, agent: ' BUILD ' }) as { dispatchId: string };
  await mailed;
  await drain();
  expect(conn.prepare('SELECT agent_name AS agent FROM sessions WHERE dispatch_id = ?').get(dispatchId)).toEqual({ agent: 'Coder' });
  expect(prompts).toEqual([expect.objectContaining({ role: 'build', instructions: 'You write code.', lanes: [] })]);
});

// Workers stop and mail send stay with a worker's own chat; worker_read (see worker-read.test.ts) never writes.
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000aa';
const WORKER_D = '00000000-0000-4000-8000-000000000d01';
const BUILD_D = '00000000-0000-4000-8000-000000000d02';
const TEST_D = '00000000-0000-4000-8000-000000000d03';

/** A project with a worker of another chat's, and a slice run's build and test dispatches. */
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
      ('${TEST_D}', 'rs', 'test', 'command', NULL, 1, NULL, NULL, NULL, 'ended', 'failed', NULL, 'tests_failed', 'Tests failed', NULL, NULL, 3, 3, 4);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at) VALUES
      ('sw', 'Coder', 'claude', 'sonnet', '${WORKER_D}', '${OTHER_CHAT}', 'open', 1, 1), ('sb', 'Coder', 'codex', 'gpt', '${BUILD_D}', NULL, 'closed', 1, 1);`);
  const tools = coordTools({
    conn, blobs, repoDir: repo, worktrees: testWorktrees(conn, root, repo), spawn: () => { throw new Error('no runner here'); },
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => SNAPSHOTS, onMail: () => undefined, now: () => 50,
  });
  cleanups.push(() => tools.drain());
  return { conn, tools: composeTools(tools.handlers) };
}

test('workers stop and mail send refuse pipeline dispatches and other chats\' workers, and worker_read writes nothing', async () => {
  const { conn, tools } = readSetup();
  const before = conn.prepare('SELECT count(*) AS n FROM agent_mail').get() as { n: number };
  for (const dispatchId of [BUILD_D, TEST_D, WORKER_D]) {
    await expect(call(tools, 'workers', { action: 'stop', dispatchId })).rejects.toThrow('of yours');
    await expect(call(tools, 'mail', { action: 'send', to: dispatchId, subject: 'Hi', body: 'Stop' })).rejects.toThrow('of yours');
    await call(tools, 'worker_read', { dispatchId });
  }
  expect(conn.prepare('SELECT count(*) AS n FROM agent_mail').get()).toEqual(before);
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM step_dispatches WHERE id = ?').get(WORKER_D)).toEqual({ state: 'running', endedAt: null });
});
