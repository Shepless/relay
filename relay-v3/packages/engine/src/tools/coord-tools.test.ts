// A coordinated worker whose turn ends blank after Relay blocked one of its tool calls fails, and Lead is told so;
// one that recovers with a reply, or reports, still completes. Real `project.db`, real ACP sessions over an in-memory runner.
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { tempRepo, testWorktrees } from '../git/fixture';
import type { Snapshots } from '../views/session';
import { coordTools } from './coord-tools';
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
function setup(then: Then) {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1)`);
  let arrived: () => void = () => undefined;
  const mailed = new Promise<void>((resolve) => (arrived = resolve));
  const spawn = () => {
    let token = '';
    const live = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: {} };
        if (method === 'session/new') {
          const { env } = (params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0] ?? { env: [] };
          token = env.find(({ name }) => name === 'RELAY_TOOL_TOKEN')?.value ?? '';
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
    snapshots: () => SNAPSHOTS, onMail: () => arrived(), now: () => 50,
  });
  const server = new ToolServer(tools.handlers);
  cleanups.push(() => tools.drain());
  return { conn, tools: tools.handlers, mailed, drain: () => tools.drain() };
}

const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, lead));

/** Starts one review worker on a fresh run and waits for Lead's mail and for the worker to have settled. */
async function runWorker(then: Then) {
  const { conn, tools, mailed, drain } = setup(then);
  const { runId } = await call(tools, 'run_create', { objective: 'Review' }) as { runId: string };
  const { taskId } = await call(tools, 'task_create', { runId, title: 'Review', spec: 'Review it', role: 'review' }) as { taskId: string };
  const { dispatchId } = await call(tools, 'worker_start', { taskId, agent: 'Coder' }) as { dispatchId: string };
  await mailed;
  await drain(); // waits for the worker's runner to have gone and its turn settled
  const dispatch = conn.prepare('SELECT outcome, last_error AS error FROM step_dispatches WHERE id = ?').get(dispatchId) as { outcome: string; error: string | null };
  const task = conn.prepare("SELECT json_extract(pipeline_json, '$.tasks[0].state') AS state FROM runs WHERE id = ?").get(runId) as { state: string };
  const blocked = conn.prepare("SELECT count(*) AS n FROM items AS i JOIN turns AS t ON t.id = i.turn_id WHERE t.dispatch_id = ? AND json_extract(i.payload_json, '$.relayBlockedReason') IS NOT NULL").get(dispatchId) as { n: number };
  const { messages } = await call(tools, 'inbox') as { messages: { kind: string; body: string }[] };
  return { dispatch, task: task.state, blocked: blocked.n, messages };
}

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
