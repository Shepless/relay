// The live agent sessions of Lead's work on the `chats` view and `chat.list`: agents of an open A/B test run (never a
// Playbook's steps, which the `workRail` view carries) and open side chats with other agents, over a real engine session and the rows the pipeline writes.
import { RPC_CATALOG, type EngineToServer } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { ChatReads } from './chat-reads';
import { rpc, testEngine } from './fixture';

const LEAD = '00000000-0000-4000-8000-00000000000f';
/** The canonical session id of the run `n`. */
const sessionOf = (n: number): string => `00000000-0000-4000-8000-0000000000${n.toString(16).padStart(2, '0')}`;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An engine on a fresh project with the Lead chat on claude/opus and its `chats` view followed. */
async function setup() {
  const engine = testEngine();
  cleanups.push(engine.remove);
  engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at)
    VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'open', 1, 1)`);
  await engine.session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });
  /** An open run of `workflowKind` (none: a legacy run) with one agent's dispatch, started at `at`, and its session. */
  const addRun = (n: number, workflowKind: string | null, agent: string, title: string, at: number, sliceId: string | null = null) => engine.conn.transaction(() => {
    const [id, session] = [`r${n}`, sessionOf(n)];
    engine.conn.db.exec(`
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
      VALUES ('${id}', ${sliceId === null ? 'NULL' : `'${sliceId}'`}, 'Do', '[]', 'active', ${workflowKind === null ? 'NULL' : `'${workflowKind}'`}, ${at}, ${at});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d-${id}', '${id}', 'work', 'agent', 'running', ${at}, ${at});
    INSERT INTO sessions (id, agent_name, title, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('${session}', '${agent}', '${title}', 'claude', 'd-${id}', 'open', ${at}, ${at});`);
    engine.conn.changed('runs', id);
    engine.conn.changed('step_dispatches', `d-${id}`);
    engine.conn.changed('sessions', session);
  });
  /** The `running` the `chats` view last patched, once its pending changes are pushed, checked against the live contract. */
  const viewed = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    const patch = engine.sent.filter((message): message is Extract<EngineToServer, { type: 'view.patch' }> => message.type === 'view.patch' && message.subId === 'chats').at(-1);
    const value = RPC_CATALOG['chat.list'].output.parse(JSON.parse(JSON.stringify((patch?.view as { value: unknown }).value)));
    return value.running ?? [];
  };
  return { engine, addRun, viewed };
}

test('chat.list carries the agents of open A/B test runs its contract accepts, only on the first page, and never a Playbook step, slice build or legacy run', async () => {
  const { engine, addRun } = await setup();
  engine.conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Engine', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('sl1', 'm1', 'Build', 1, 'active', 1, 1);`);
  addRun(1, 'delivery', 'Researcher', 'Write the parser', 50);
  addRun(2, 'delivery', 'Coder', 'Build', 51, 'sl1');
  addRun(3, null, 'Coder', 'Legacy', 52);
  addRun(4, 'thinking', 'Architect', 'Playbook step', 53);

  const listed = RPC_CATALOG['chat.list'].output.parse(await rpc(engine, 'chat.list', {}));
  expect(listed.running).toEqual([{ sessionId: sessionOf(1), agent: 'Researcher', title: 'Write the parser', kind: 'worker', state: 'running', startedAt: 50, endedAt: null }]);
  expect((await rpc(engine, 'chat.list', { before: 1 })).running).toBeUndefined();

  // The first page costs two reads, each walking only open rows: the open-run and open-session partial indexes.
  const statements: string[] = [];
  await withinBudget(engine.conn.db, { maxQueries: 8, allowScans: {
    sessions: 'open chats, through sessions_open', r: 'open runs, through runs_open', json_each: 'the listed chats',
    g: 'open releases, through releases_open',
  } }, (counting) => {
    const reads = new ChatReads({ prepare: (sql) => (statements.push(sql), counting.prepare(sql)) }, () => '');
    return reads.list({});
  });
  const running = statements.find((sql) => sql.includes('step_dispatches')) ?? '';
  const plan = (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${running}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan).toContain('USING INDEX runs_open');
  expect(plan).toContain('USING INDEX sessions_open');
  expect(plan).not.toMatch(/runs_slice|runs_release/);
});

test('an A/B test agent shows running, then done or failed while its run is open, and goes once the run closes', async () => {
  const { engine, addRun, viewed } = await setup();
  addRun(1, 'delivery', 'Coder', 'Parse', 50);
  addRun(2, 'delivery', 'Reviewer', 'Lint', 60);
  expect(await viewed()).toEqual([
    expect.objectContaining({ sessionId: sessionOf(2), title: 'Lint', state: 'running' }),
    expect.objectContaining({ sessionId: sessionOf(1), title: 'Parse', state: 'running' }),
  ]);

  engine.conn.transaction(() => {
    engine.conn.db.exec("UPDATE step_dispatches SET ended_at = 70, outcome = 'succeeded' WHERE id = 'd-r1'; UPDATE step_dispatches SET ended_at = 71, outcome = 'failed' WHERE id = 'd-r2'");
    engine.conn.changed('step_dispatches', 'd-r1');
    engine.conn.changed('step_dispatches', 'd-r2');
  });
  expect(await viewed()).toEqual([
    { sessionId: sessionOf(2), agent: 'Reviewer', title: 'Lint', kind: 'worker', state: 'failed', startedAt: 60, endedAt: 71 },
    { sessionId: sessionOf(1), agent: 'Coder', title: 'Parse', kind: 'worker', state: 'done', startedAt: 50, endedAt: 70 },
  ]);

  engine.conn.transaction(() => {
    engine.conn.db.exec("UPDATE runs SET state = 'completed', ended_at = 72 WHERE id IN ('r1', 'r2')");
    engine.conn.changed('runs', 'r1');
    engine.conn.changed('runs', 'r2');
  });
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
