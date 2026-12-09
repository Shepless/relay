// The live agent sessions of Lead's work on the `chats` view and `chat.list`: workers of an open coordinated run
// and open side chats with other agents, started through Lead's real coordination tools over an in-memory runner.
import { RPC_CATALOG, type EngineToServer } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { coordTools } from '../tools/coord-tools';
import { composeTools } from '../tools/actions';
import { ToolServer, type ToolCaller } from '../tools/server';
import { ChatReads } from './chat-reads';
import { rpc, testEngine } from './fixture';

const LEAD = '00000000-0000-4000-8000-00000000000f';
const SIDE = '00000000-0000-4000-8000-0000000000c1';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Each prompt is held until `answer()` settles it: true ends the turn, false fails it. */
function heldRunner() {
  const waiting: ((ok: boolean) => void)[] = [];
  const spawn = () => {
    const live = mockRunner(7, {
      notification: () => undefined,
      request: async (method) => {
        if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        const ok = await new Promise<boolean>((resolve) => waiting.push(resolve));
        if (!ok) throw new Error('runner crashed');
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  /** Settles the oldest held prompt once one is held. */
  const answer = async (ok: boolean): Promise<void> => {
    while (waiting.length === 0) await new Promise((resolve) => setImmediate(resolve));
    waiting.shift()?.(ok);
  };
  return { spawn, answer };
}

/** An engine on a fresh project with the Lead chat on claude/opus, its `chats` view followed, and Lead's coordination tools. */
async function setup() {
  const engine = testEngine();
  cleanups.push(engine.remove);
  engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at)
    VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'open', 1, 1)`);
  const held = heldRunner();
  let mailed: () => void = () => undefined;
  const tools = coordTools({
    conn: engine.conn, blobs: engine.blobs, repoDir: engine.dir, worktrees: { createBuild: () => Promise.reject(new Error('no copies')), removeForRun: () => Promise.resolve() },
    spawn: held.spawn, tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, config: null, quota: null, agents: ['Coder', 'Reviewer'].map((name) => ({ name, role: name.toLowerCase(), instructions: '', tools: [], knowledgePacks: [], custom: false })) }), onMail: () => mailed(), now: () => 50,
  });
  cleanups.push(() => tools.drain());
  await engine.session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });
  const call = (name: string, args: Record<string, unknown>) => Promise.resolve(composeTools(tools.handlers)[name]?.(args, lead)) as Promise<Record<'runId' | 'taskId' | 'sessionId', string>>;
  /** Settles the oldest held prompt and waits for the mail its ending sends. */
  const settle = async (ok: boolean): Promise<void> => {
    const arrived = new Promise<void>((resolve) => (mailed = resolve));
    await held.answer(ok);
    await arrived;
  };
  /** The `running` the `chats` view last patched, once its pending changes are pushed, checked against the live contract. */
  const viewed = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const patch = engine.sent.filter((message): message is Extract<EngineToServer, { type: 'view.patch' }> => message.type === 'view.patch' && message.subId === 'chats').at(-1);
    const value = RPC_CATALOG['chat.list'].output.parse(JSON.parse(JSON.stringify((patch?.view as { value: unknown }).value)));
    return value.running ?? [];
  };
  return { engine, call, settle, viewed };
}

test('chat.list carries running agents its contract accepts, only on the first page', async () => {
  const { engine, call } = await setup();
  const { runId } = await call('workers', { action: 'create_run', objective: 'Ship' });
  const { taskId } = await call('workers', { action: 'create_task', runId, title: 'Write\n  the   parser', spec: 'x' });
  const { sessionId } = await call('workers', { action: 'start', taskId, agent: 'Coder', worktree: 'current' });

  const listed = RPC_CATALOG['chat.list'].output.parse(await rpc(engine, 'chat.list', {}));
  expect(listed.running).toEqual([{ sessionId, agent: 'Coder', title: 'Write the parser', kind: 'worker', state: 'running', startedAt: 50, endedAt: null }]);
  expect((await rpc(engine, 'chat.list', { before: 1 })).running).toBeUndefined();

  // The first page costs two reads, each walking only open rows: the open-run and open-session partial indexes.
  const statements: string[] = [];
  await withinBudget(engine.conn.db, { maxQueries: 2, allowScans: { sessions: 'open chats, through sessions_open', r: 'open runs, through runs_open' } }, (counting) => {
    const reads = new ChatReads({ prepare: (sql) => (statements.push(sql), counting.prepare(sql)) }, () => '');
    return reads.list({});
  });
  const running = statements.find((sql) => sql.includes('step_dispatches')) ?? '';
  const plan = (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${running}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan).toContain('USING INDEX runs_open');
  expect(plan).toContain('USING INDEX sessions_open');
  expect(plan).not.toMatch(/runs_slice|runs_release/);
});

test('a worker shows running, then done or failed while its run is open, and goes once workers finish_run closes the run; slice builds never show', async () => {
  const { engine, call, settle, viewed } = await setup();
  engine.conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Engine', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('s1', 'm1', 'Build', 1, 'active', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 's1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d1', 'r1', 'build', 'agent', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('${SIDE}', 'Coder', 'claude', 'd1', 'open', 1, 1);`);
  const { runId } = await call('workers', { action: 'create_run', objective: 'Ship' });
  const parse = await call('workers', { action: 'create_task', runId, title: 'Parse', spec: 'x' });
  const lint = await call('workers', { action: 'create_task', runId, title: 'Lint', spec: 'x' });

  const parser = await call('workers', { action: 'start', taskId: parse.taskId, agent: 'Coder', worktree: 'current' });
  expect(await viewed()).toEqual([expect.objectContaining({ sessionId: parser.sessionId, title: 'Parse', kind: 'worker', state: 'running' })]);
  await settle(true);
  const linter = await call('workers', { action: 'start', taskId: lint.taskId, agent: 'Reviewer', worktree: 'current' });
  await settle(false);
  expect(await viewed()).toEqual([
    { sessionId: linter.sessionId, agent: 'Reviewer', title: 'Lint', kind: 'worker', state: 'failed', startedAt: 50, endedAt: 50 },
    { sessionId: parser.sessionId, agent: 'Coder', title: 'Parse', kind: 'worker', state: 'done', startedAt: 50, endedAt: 50 },
  ].sort((a, b) => a.sessionId.localeCompare(b.sessionId)));

  await call('workers', { action: 'finish_run', runId, outcome: 'completed' });
  expect(await viewed()).toEqual([]);
});

test('a side chat with another agent shows while it replies and goes when it idles or ends, Lead\'s own chat never', async () => {
  const { engine, viewed } = await setup();
  const { sessionId: chat } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Designer' });
  expect(await viewed()).toEqual([]); // open but idle: nothing runs in it
  const setState = (state: string) => engine.conn.transaction(() => {
    engine.conn.prepare('UPDATE sessions SET state = ? WHERE id = ?').run(state, chat);
    engine.conn.changed('sessions', chat);
  });
  setState('running');
  expect(await viewed()).toEqual([expect.objectContaining({ sessionId: chat, agent: 'Designer', kind: 'chat', state: 'running' })]);
  setState('idle');
  expect(await viewed()).toEqual([]);
  setState('running');
  await rpc(engine, 'chat.end', { how: 'close', sessionId: chat });
  expect(await viewed()).toEqual([]);
});
