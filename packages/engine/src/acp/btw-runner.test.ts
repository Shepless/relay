import { OWNER_VOICE_RULE, type SessionId } from '@relay-v3/contract';
import { OwnersStore } from '@relay-v3/storage';
import { afterEach, expect, test, vi } from 'vitest';
import { chatHandlers } from '../views/chat-handlers';
import { ChatQueue } from '../views/chat-queue';
import { ChatReads } from '../views/chat-reads';
import { ChatWrites } from '../views/chat-writes';
import { LEAD_CHAT, seedMigratedChat, testEngine } from '../views/fixture';
import { BTW_TIMEOUT_MS, BtwRunner } from './btw-runner';
import type { SpawnRunner } from './session';
import { mockRunner } from './fixture';
import type { RunnerProcess } from '../execution/agent-launch';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const lead = LEAD_CHAT as SessionId;

/** Lets the in-memory pipes run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

/** Runners in memory: each records the MCP servers it was given and its prompt, and answers prompt `n` once `answer(n, text)` streams `text`. */
function runners() {
  const mcpServers: unknown[] = [];
  const prompts: string[] = [];
  const answers: ((text: string) => void)[] = [];
  const failures: ((message: string) => void)[] = [];
  const permit: (() => Promise<unknown>)[] = [];
  let killed = 0;
  const folders: string[] = [];
  const spawn: SpawnRunner = (_command, _args, cwd): RunnerProcess => {
    folders.push(cwd);
    const runner = mockRunner(7000 + prompts.length, {
      notification: () => undefined,
      request: (method, params) => {
        const body = params as { mcpServers?: unknown; prompt?: { text: string }[] };
        if (method === 'session/new') return (mcpServers.push(body.mcpServers), { sessionId: 'btw-thread', configOptions: [{ id: 'model', category: 'model' }] });
        if (method !== 'session/prompt') return {};
        prompts.push(body.prompt?.[0]?.text ?? '');
        permit.push(() => runner.peer.request('session/request_permission', {
          sessionId: 'btw-thread', toolCall: { toolCallId: 'w', kind: 'edit' },
          options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        return new Promise((resolve, reject) => {
          failures.push((message) => reject(new Error(message)));
          answers.push((text) => {
            runner.peer.notify('session/update', { sessionId: 'btw-thread', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
            resolve({ stopReason: 'end_turn' });
          });
        });
      },
    });
    return { ...runner.child, kill: () => (killed += 1, runner.child.kill()) };
  };
  return {
    spawn, folders, mcpServers, prompts, answer: (n: number, text: string) => answers[n]?.(text), fail: (n: number, message: string) => failures[n]?.(message),
    killed: () => killed, edit: (n: number) => permit[n]?.(),
  };
}

/** A project whose primary Lead chat is mid-turn on its own runner thread, and a `/btw` runner beside it, reached through the chat procedures. */
function project() {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  seedMigratedChat(conn, blobs, 'Here is the plan: build the needs view.');
  conn.db.exec(`UPDATE sessions SET model_id = 'opus', external_thread_id = 'main-thread', state = 'running' WHERE id = '${LEAD_CHAT}';
    INSERT INTO turns (session_id, ordinal, source, state, created_at, started_at) VALUES ('${LEAD_CHAT}', 2, 'owner', 'running', 50, 50);`);
  const live = runners();
  const readHost = async () => ({ rev: 1, rows: [{ do: 'Reuse', dont: 'Duplicate' }] });
  const btw = new BtwRunner({ conn, blobs, readHost, spawn: live.spawn, cwd: '/project', subscriptions: () => null, now: () => 60 });
  const reads = new ChatReads(conn, (hash) => blobs.read(hash));
  const queue = new ChatQueue(conn, blobs, () => 60);
  const handlers = chatHandlers(reads, new ChatWrites(conn, queue, () => 60), queue, undefined, btw);
  const row = (sql: string, id: string): unknown => conn.prepare(sql).get(id);
  const turn = (id: string) => row('SELECT state, stop_reason AS reason FROM turns WHERE session_id = ?', id);
  const closed = (id: string): boolean => (row('SELECT state FROM sessions WHERE id = ?', id) as { state: string }).state === 'closed';
  return { conn, live, btw, reads, handlers, turn, closed, row };
}

const LEAD_ROW = 'SELECT external_thread_id AS thread, state, updated_at AS updatedAt, (SELECT count(*) FROM turns WHERE session_id = ?1) AS turns FROM sessions WHERE id = ?1';

test('btw-compact-prompt: a /btw side question answers beside a running Lead turn in a hidden child session with no relay-mcp, leaving the Lead chat untouched', async () => {
  const { conn, live, handlers, reads, closed, row } = project();
  new OwnersStore(conn).saveApproved(0, 'main', [{
    id: 'io', job: 'Read files', paths: ['src/io/'], protectedPatterns: ['read('], pureRoots: [],
  }], new Map([['io', new Map([['read(', 0]])]]));
  const before = row(LEAD_ROW, lead);
  const { btwSessionId } = await handlers['chat.btw']({ sessionId: lead, question: ' What does the plan say? ' });
  await until(() => live.prompts.length === 1);
  expect(live.mcpServers).toEqual([[]]);
  expect(live.prompts[0]).toContain('| Reuse | Duplicate |');
  expect(live.prompts[0]).toContain('# Subsystem Owner List\n\n- `Read files` — `src/io/`');
  expect(live.prompts[0]).toMatch(/Here is the plan: build the needs view\.[\s\S]*\/btw[\s\S]*What does the plan say\?$/u);
  expect(live.prompts[0]?.split(OWNER_VOICE_RULE)).toHaveLength(2);
  // Hidden while it runs: no chat in the list, no agent in the Agents rail.
  const listed = reads.list({});
  expect(listed.chats.map((chat) => chat.sessionId)).toEqual([lead]);
  expect(listed.running ?? []).toEqual([]);
  // It runs in the live repository, so a write it asks for is refused.
  await expect(live.edit(0)).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
  live.answer(0, 'It says: build the needs view.');
  await until(() => closed(btwSessionId));
  const items = reads.transcriptPage(btwSessionId, {}).items ?? [];
  expect(items.map((item) => [item.kind, 'text' in item ? item.text : null])).toEqual([
    ['user_message', 'What does the plan say?'], ['assistant_message', 'It says: build the needs view.'],
  ]);
  expect(row(LEAD_ROW, lead)).toEqual(before);
  expect(live.killed()).toBe(1);
});

const workspace = '55555555-5555-4555-8555-555555555555' as SessionId;

function pairedProject() {
  const p = project();
  p.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, state, created_at, updated_at)
      VALUES ('${workspace}', 'Pair', 'claude', 'sonnet', 'high', 'idle', 1, 1);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('${workspace}', 1);
    INSERT INTO worktrees (id, kind, path, branch, base_commit, state, created_at)
      VALUES ('pair-${workspace}', 'build', '/pair/work', 'pair/x', 'abc', 'ready', 1);
    INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${workspace}', 1, 'owner', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${workspace}', last_insert_rowid(), 'i1', 1, 'user_message', '{"text":"Fix the header"}', 1, 1);`);
  return p;
}

test('chat.btw uses the workspace parent, route, folder and conversation without changing Primary Lead', async () => {
  const { handlers, live, row, closed, turn } = pairedProject();
  const before = row(LEAD_ROW, lead);
  const { btwSessionId } = await handlers['chat.btw']({ sessionId: workspace, question: 'Which part?' });
  await until(() => live.prompts.length === 1);
  expect(row('SELECT parent_session_id, runner_kind, model_id, effort FROM sessions WHERE id = ?', btwSessionId))
    .toEqual({ parent_session_id: workspace, runner_kind: 'claude', model_id: 'sonnet', effort: 'high' });
  expect(live.folders).toEqual(['/pair/work']);
  expect(live.prompts[0]).toContain('Fix the header');
  expect(live.prompts[0]).not.toContain('build the needs view');
  live.answer(0, 'The header.');
  await until(() => closed(btwSessionId));
  expect(turn(btwSessionId)).toMatchObject({ state: 'done' });
  expect(row(LEAD_ROW, lead)).toEqual(before);
});

test('workspace side questions require an open, editable conversation and a live folder', () => {
  const { conn, btw } = pairedProject();
  const ask = () => btw.ask(workspace, 'Which part?');
  for (const change of ["state = 'closed'", 'archived_at = 2', 'ended_at = 2', `parent_session_id = '${lead}'`]) {
    conn.db.exec(`SAVEPOINT edit; UPDATE sessions SET ${change} WHERE id = '${workspace}'`);
    expect(ask).toThrow('This chat no longer exists');
    conn.db.exec('ROLLBACK TO edit; RELEASE edit');
  }
  conn.db.exec('UPDATE worktree_sessions SET handed_off_at = 2');
  expect(ask).toThrow('can only be read');
  conn.db.exec('UPDATE worktree_sessions SET handed_off_at = NULL; UPDATE worktrees SET removed_at = 2');
  expect(ask).toThrow('This chat no longer exists');
});

test('a /btw that fails says so plainly, keeping the runner\'s own words in its record, and one on a missing chat names no id', async () => {
  const { live, btw, reads, turn, closed } = project();
  const failing = btw.ask(lead, 'Will this break?');
  await until(() => live.prompts.length === 1);
  live.fail(0, 'Internal error: socket hang up');
  await until(() => closed(failing));
  expect(turn(failing)).toMatchObject({ state: 'failed', reason: expect.stringContaining('socket hang up') });
  const notices = (reads.transcriptPage(failing, {}).items ?? []).flatMap((item) => (item.kind === 'notice' ? [item.text] : []));
  expect(notices).toEqual(['Lead couldn’t answer this side question. The answer stopped before it finished. Ask it again.']);
  expect(() => btw.ask('99999999-9999-4999-8999-999999999999', 'Anyone there?')).toThrow(/^This chat no longer exists\. It was removed\.$/u);
});

test('/btw runs at most 2 at once, each ended by the owner\'s stop, its timeout or the drain', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, btw, handlers, turn, closed } = project();
  const stopped = btw.ask(lead, 'First?');
  const timed = btw.ask(lead, 'Second?');
  expect(() => btw.ask(lead, 'Third?')).toThrow('At most 2 side questions');
  await until(() => live.prompts.length === 2);

  await handlers['chat.end']({ how: 'stop', sessionId: stopped });
  expect(turn(stopped)).toMatchObject({ state: 'stopped' });
  expect(closed(stopped)).toBe(true);

  vi.advanceTimersByTime(BTW_TIMEOUT_MS);
  await until(() => closed(timed));
  expect(turn(timed)).toEqual({ state: 'stopped', reason: 'timed out' });

  const drained = btw.ask(lead, 'Fourth?');
  await until(() => live.prompts.length === 3);
  await btw.close();
  expect(turn(drained)).toEqual({ state: 'stopped', reason: 'the engine stopped' });
  expect(closed(drained)).toBe(true);
  expect(live.killed()).toBe(3);
  expect(() => btw.ask(lead, 'Fifth?')).toThrow('draining');
});

test('a /btw asked mid-turn is told the running turn\'s latest 10 tool calls (titles and states, no reasoning), and nothing once Lead is idle', async () => {
  const { conn, live, btw } = project();
  const turnId = (conn.prepare("SELECT id FROM turns WHERE session_id = ? AND state = 'running'").get(lead) as { id: number }).id;
  const add = conn.prepare('INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 51, 51)');
  for (let n = 1; n <= 12; n += 1) {
    add.run(lead, turnId, `call:${n}`, 10 + n, 'tool_call', JSON.stringify({ callId: `c${n}`, title: `Run step ${n}`, state: n === 12 ? 'in_progress' : 'completed', rawOutput: 'x'.repeat(5000) }));
  }
  add.run(lead, turnId, 'thought', 30, 'reasoning', JSON.stringify({ text: 'secret chain of thought' }));

  btw.ask(lead, 'What are you doing?');
  await until(() => live.prompts.length === 1);
  const told = live.prompts[0] ?? '';
  expect(told).toContain('- Run step 3 (completed)\n- Run step 4 (completed)');
  expect(told).toContain('- Run step 12 (in_progress)');
  expect(told).not.toContain('Run step 2 ');
  expect(told).not.toContain('secret chain of thought');
  expect(Buffer.byteLength(told.slice(told.indexOf('Lead is mid-turn'), told.indexOf('The owner asks')), 'utf8')).toBeLessThanOrEqual(520);

  conn.prepare("UPDATE turns SET state = 'done' WHERE id = ?").run(turnId);
  btw.ask(lead, 'And now?');
  await until(() => live.prompts.length === 2);
  expect(live.prompts[1]).not.toContain('Lead is mid-turn');
});
