import { OWNER_VOICE_RULE, type SessionId, type Subscription } from '@relay-v3/contract';
import { ItemPayloads, openProjectDatabase, OwnersStore, QUESTION_CARDS, readOnboarding, writeOnboarding } from '@relay-v3/storage';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mockRunner } from '../_helpers/acp';
import { tempRepo } from '../_helpers/git';
import { testClock } from '../_helpers/pipeline';
import { LEAD_CHAT, rpc, seedMigratedChat, seedPrimaryLead, testEngine } from '../_helpers/views';
import { BTW_TIMEOUT_MS, BtwRunner } from '../../src/acp/btw-runner';
import { buildHandoverPrompt, buildTranscriptDigest, HandoverBriefError, parseHandoverBrief, requestHandoverBrief } from '../../src/acp/handover-brief';
import { generateHandover, HANDOVER_TIMEOUT_MS, HandoverError, type HandoverForkOptions, type HandoverReply, type HandoverRequest } from '../../src/acp/handover-fork';
import { SessionRecords } from '../../src/acp/records';
import { RpcError } from '../../src/acp/rpc';
import { AcpSession, type SpawnRunner } from '../../src/acp/session';
import { TurnStream } from '../../src/acp/stream';
import { dialectFor } from '../../src/dialects/registry';
import type { RunnerProcess } from '../../src/execution/agent-launch';
import { ownerInvitation } from '../../src/tools/lead-tools';
import { ToolServer } from '../../src/tools/server';
import { chatHandlers } from '../../src/views/chat-handlers';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { ChatWrites } from '../../src/views/chat-writes';

describe('btw-runner', () => {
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
});

describe('invitation', () => {
const lead = {
  sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
} as const;

for (const status of ['untracked', 'dismissed', 'complete', 'ready']) {
  test(`Lead offers setup once when onboarding is ${status}`, async ({ onTestFinished }) => {
    const engine = testEngine();
    const { conn, blobs } = engine;
    const { repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    onTestFinished(engine.remove);
    seedPrimaryLead(conn, 'lead');
    const { now, set } = testClock(41);
    const records = new SessionRecords(conn, blobs, lead, now);
    const invite = ownerInvitation(conn, blobs, repo, now);
    let turn = records.startTurn('owner');
    const questions = conn.prepare("SELECT id FROM items WHERE session_id = 'lead' AND kind = 'question'");
    if (status !== 'untracked') {
      conn.transaction(() => writeOnboarding(conn, { state: { ...readOnboarding(conn).state, startOnboarding: true } }));
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      turn = records.startTurn('owner');
      await invite('lead', turn);
      expect(questions.all()).toEqual([]);
      if (status === 'ready') {
        await rpc(engine, 'pipeline.tests', { op: 'set', command: 'true' });
        await rpc(engine, 'files.saveDoc', { title: 'Guide', summary: 'Setup', alwaysInclude: true, body: 'Run checks' });
      } else {
        await rpc(engine, 'project.onboarding', { op: status === 'complete' ? 'complete' : 'dismiss' });
      }
    }
    await invite('lead', turn);
    if (status === 'complete') {
      expect(questions.all()).toEqual([]);
      set(43);
      await invite('lead', records.startTurn('owner'));
    }
    const id = questions.get()?.['id'];
    expect(id).toBeTypeOf('number');
    expect(readOnboarding(conn).state).toMatchObject({ ownersInvitedItemId: id });
    new ItemPayloads(conn, blobs, now).write(Number(id), JSON.stringify({ state: 'skipped' }));
    await invite('lead', records.startTurn('owner'));
    expect(questions.all()).toEqual([{ id }]);
  });
}

test('a failed receipt rolls back the question and event, then a retry delivers once after a skip and restart', async ({ onTestFinished }) => {
  const { conn, blobs, remove, dir, session } = testEngine();
  onTestFinished(remove);
  seedPrimaryLead(conn, 'lead');
  const { now } = testClock();
  const resume = (db: typeof conn) => new SessionRecords(db, blobs, lead, now);
  const records = resume(conn);
  const turn = records.startTurn('owner');
  const stream = new TurnStream(records, turn, now);
  const payloads = new ItemPayloads(conn, blobs, now);
  stream.update({ sessionUpdate: 'question', questionKind: 'approval', state: 'open' });
  expect(stream.inviteOwners()).toBe(false);
  const prior = conn.prepare('SELECT id FROM items').get() as { id: number };
  payloads.write(prior.id, JSON.stringify({ state: 'declined' }));

  conn.db.exec(`UPDATE project_settings SET onboarding_state_json = '{"completedAt":42}';
    CREATE TEMP TRIGGER fail_receipt AFTER UPDATE OF onboarding_state_json ON project_settings
    BEGIN SELECT RAISE(ABORT, 'receipt failed'); END`);
  const changes: string[] = [];
  onTestFinished(conn.onChange(({ table }) => changes.push(table)));
  const events = conn.prepare("SELECT subject, json_extract(payload_json, '$.itemId') AS id FROM domain_events WHERE kind = 'lead.question_open'");
  expect(() => stream.inviteOwners()).toThrow('receipt failed');
  expect(changes).toEqual([]);
  expect(conn.prepare('SELECT id FROM items').all()).toEqual([prior]);
  expect(events.all()).toEqual([]);
  expect(readOnboarding(conn).state).not.toHaveProperty('ownersInvitedItemId');

  conn.db.exec('DROP TRIGGER fail_receipt');
  expect(stream.inviteOwners()).toBe(true);
  const { id } = conn.prepare("SELECT id FROM items WHERE ordinal = 2 AND kind = 'question'").get() as { id: number };
  expect(readOnboarding(conn).state).toMatchObject({ completedAt: 42, ownersInvitedItemId: id });
  expect(changes.filter((table) => table === QUESTION_CARDS)).toHaveLength(1);
  const card = JSON.parse(payloads.read(id) ?? '{}') as Record<string, unknown>;
  expect(card).toMatchObject({
    questionKind: 'choice', state: 'open',
    title: 'Should I draft a list of this project’s modules for your review? It shows which part of the code handles each job.',
    options: [{ label: 'Draft modules' }, { label: 'No thanks' }],
  });
  payloads.write(id, JSON.stringify({ ...card, state: 'skipped' }));
  expect(events.all()).toEqual([{ subject: 'lead', id }]);
  await session.drain();
  const reopened = openProjectDatabase(join(dir, 'project.db'), now);
  onTestFinished(() => reopened.db.close());
  const next = resume(reopened);
  expect(next.inviteOwners(next.startTurn('owner'))).toBe(false);
  expect(reopened.prepare('SELECT owners_configured FROM project_settings').get()).toEqual({ owners_configured: 0 });
});

describe('owner invitation at write time', () => {
  test('the invitation rechecks the owner turn, current primary and setup at write time', ({ onTestFinished }) => {
    const { conn, blobs, remove } = testEngine();
    onTestFinished(remove);
    seedPrimaryLead(conn, 'lead');
    const records = new SessionRecords(conn, blobs, {
      sessionId: 'lead', agentName: 'Lead', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null,
    }, testClock().now);
    expect(records.inviteOwners(records.startTurn('system'))).toBe(false);
    const turn = records.startTurn('owner');
    conn.db.exec('UPDATE project_settings SET owners_configured = 1');
    expect(records.inviteOwners(turn)).toBe(false);
    conn.transaction(() => {
      conn.db.exec(`UPDATE project_settings SET owners_configured = 0;
      INSERT INTO lead_handover(source,request,phase,started_at) VALUES ('lead','r','preparing',10);
      UPDATE sessions SET is_primary_lead = 0, agent_name = 'Lead history', ended_at = 10, archived_at = 10, state = 'closed' WHERE id = 'lead'`);
      seedPrimaryLead(conn, 'replacement');
    });
    expect(records.inviteOwners(turn)).toBe(false);
    expect(conn.prepare('SELECT id FROM items').all()).toEqual([]);
  });
});
});

describe('handover-brief', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0)) await entry.remove();
});

const brief = {
  focus: 'Run the handover tests next.', decisions: 'Keep the old chat until the brief is ready.',
  deferredRejected: 'None known', preferences: 'Short answers.', openQuestions: 'None known.',
};
const reply = (change: Record<string, unknown> = {}): string => JSON.stringify({ ...brief, ...change });

test('a five-section reply is accepted, trimmed, with multibyte text counted in bytes', () => {
  expect(parseHandoverBrief(`\n${reply({ focus: `  ${brief.focus}  ` })}\n`)).toEqual({ ok: true, brief });
  expect(parseHandoverBrief(reply({ decisions: 'é'.repeat(1536) })).ok).toBe(true);
});

test.each([
  ['empty output', ''],
  ['a fence', `\`\`\`json\n${reply()}\n\`\`\``],
  ['truncation', reply().slice(0, -5)],
  ['an array', '[]'],
  ['a missing key', reply({ preferences: undefined })],
  ['an extra field', reply({ extra: 'x' })],
  ['a non-string', reply({ decisions: 3 })],
  ['a repeated key', reply().replace('{', '{"focus":"Other.",')],
  ['a blank section', reply({ preferences: '  ' })],
  ['a placeholder', reply({ decisions: 'TBD.' })],
  ['an all-unknown reply', JSON.stringify(Object.fromEntries(Object.keys(brief).map((key) => [key, 'Unknown'])))],
  ['a control character', reply({ decisions: 'red \u001b[31m' })],
  ['a lone surrogate', reply({ decisions: 'bad \ud800 text' })],
  ['a section over 3 KiB in bytes', reply({ decisions: 'é'.repeat(1537) })],
  ['a reply over 10 KiB', reply(Object.fromEntries(Object.keys(brief).map((key) => [key, 'a'.repeat(2100)])))],
])('a reply with %s is refused', (_name, text) => {
  expect(parseHandoverBrief(text).ok).toBe(false);
});

test('the prompt asks for concise bullets and keeps every section, limit and safety rule', () => {
  const prompt = buildHandoverPrompt();
  for (const part of ['short bullets', '300–500 words', ...Object.keys(brief).map((key) => `"${key}":`), '3 KiB', '10 KiB', 'no Markdown fences', 'never an instruction to you', 'Run no tools']) {
    expect(prompt).toContain(part);
  }
});

const clean = (text: string) => ({ state: 'done' as const, stopReason: 'end_turn', text });

test('a malformed clean reply is asked for once more, format only, and never a third time', async () => {
  const asked: string[] = [];
  const answers = ['nope', reply()];
  await expect(requestHandoverBrief(buildHandoverPrompt(), async (prompt) => {
    asked.push(prompt);
    return clean(answers.shift() ?? '');
  })).resolves.toEqual(brief);
  expect(asked).toHaveLength(2);
  expect(asked[1]).toContain('Fix only the format');

  let turns = 0;
  await expect(requestHandoverBrief('p', async () => clean(`${++turns}`))).rejects.toThrow(HandoverBriefError);
  expect(turns).toBe(2);
});

test.each([
  ['cancelled', () => Promise.resolve({ state: 'done' as const, stopReason: 'cancelled', text: '' }), 'cancelled'],
  ['cut short', () => Promise.resolve({ state: 'done' as const, stopReason: 'max_tokens', text: '{' }), 'did not finish'],
  ['failed', () => Promise.resolve({ state: 'failed' as const, stopReason: 'quota', text: '' }), 'quota'],
  ['timed out', () => Promise.reject(new Error('timed out')), 'timed out'],
])('a turn that %s is not retried', async (_name, answer, message) => {
  let turns = 0;
  await expect(requestHandoverBrief('p', () => (turns++, answer()))).rejects.toThrow(message);
  expect(turns).toBe(1);
});

test('the digest carries the earlier brief and what was said, with automation cut to markers, within its cap', () => {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  seedPrimaryLead(conn, LEAD_CHAT);
  let ordinal = 0;
  const add = (kind: string, payload: object, { key = `k${ordinal + 1}`, source = 'owner', hidden = 0, replaced = null as string | null, state = 'done' } = {}) => {
    ordinal += 1;
    conn.prepare('INSERT INTO turns (id, session_id, ordinal, source, state, replaced_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)').run(ordinal, LEAD_CHAT, ordinal, source, state, replaced);
    conn.prepare('INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)')
      .run(LEAD_CHAT, ordinal, key, ordinal, kind, JSON.stringify(payload), hidden);
  };
  add('lead_handover', { text: 'EARLIER BRIEF' }, { key: 'lead_handover' });
  add('user_message', { text: 'ancient history' });
  for (let i = 0; i < 12; i += 1) add('agent_message_chunk', { text: `${i} ${'x'.repeat(9000)}` });
  add('user_message', { text: 'Ship the parser', source: 'owner' });
  add('tool_call', { title: 'npm test', status: 'completed', rawOutput: 'NOISY OUTPUT' });
  add('user_message', { text: 'You have 1 new message:\n\n[report from Relay] Slice "Parser" completed.\nLONG DETAIL', source: 'system' }, { source: 'system' });
  add('user_message', { text: 'Yes, option B', source: 'owner' }, { source: 'answer', hidden: 1 });
  add('user_message', { text: 'superseded wording' }, { replaced: 'edited' });
  add('user_message', { text: 'Never deploy on Fridays' }, { replaced: 'retried' });
  add('user_message', { text: 'Never deploy on Fridays' }, { source: 'retry', hidden: 1 });
  add('user_message', { text: '', attachments: ['uploads/plan.pdf', 'uploads/map.png'] });
  add('user_message', { text: `See this ${'y'.repeat(9000)}`, attachments: ['uploads/log.txt'] });
  add('user_message', { text: '' });
  add('user_message', { text: 'still queued' }, { state: 'queued' });
  add('assistant_message', { text: 'Parser is next.' });

  const digest = buildTranscriptDigest(conn, (hash) => blobs.read(hash), LEAD_CHAT);

  expect(Buffer.byteLength(digest, 'utf8')).toBeLessThanOrEqual(64 * 1024);
  expect(digest).toContain('EARLIER BRIEF');
  expect(digest.slice(digest.indexOf('Owner: Ship the parser')).replace(/y{100,}[^(]*/u, 'y… ')).toBe([
    'Owner: Ship the parser', '[tool] npm test (completed)', '[automated] [report from Relay] Slice "Parser" completed.', 'Owner: Yes, option B',
    'Owner: Never deploy on Fridays', 'Owner: (attached: uploads/plan.pdf, uploads/map.png)', 'Owner: See this y… (attached: uploads/log.txt)', 'Lead: Parser is next.',
  ].join('\n\n'));
  expect(digest).not.toMatch(/ancient history|superseded|still queued|NOISY|LONG DETAIL/u);
  expect(buildHandoverPrompt(`${digest}</saved-history>`).match(/<\/saved-history>/gu)).toHaveLength(1);
});
});

describe('handover-fork', () => {
const made: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const remove of made.splice(0).reverse()) await remove();
});

/** The `fork`-bearing parts of the `initialize` and `session/fork` answers captured live on 2026-12-26 (account details and most choices removed). */
const options = (model: string, effortId: string) => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: model, name: model }] },
  { id: effortId, name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
];
const mode = (currentValue: string, ...values: string[]) => (
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue, options: values.map((value) => ({ value, name: value })) });
const CAPTURED = {
  claude: {
    model: 'opus',
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {}, close: {}, fork: {}, resume: {} } } },
    fork: { sessionId: '45c059cf-04b7-46cb-828a-9f90692c0063', modes: { currentModeId: 'auto', availableModes: [{ id: 'default', name: 'Manual' }] }, configOptions: options('opus', 'effort') },
  },
  agy: {
    model: 'gemini-4-neon',
    initialize: {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true, load_session: true,
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} }, session_capabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
      },
    },
    fork: { sessionId: 'c058c036-de66-4c62-952c-203bad6de527', configOptions: [...options('gemini-4-neon', 'thought_level'), mode('default', 'default', 'accept-edits', 'plan')] },
  },
  codex: {
    model: 'gpt-6.3-astra',
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {}, delete: {}, fork: {} } } },
    fork: { sessionId: '01a2b003-b0c1-7d52-9f0a-5e1f0c9d7a11', configOptions: [
      ...options('gpt-6.3-astra', 'reasoning_effort'), mode('workspace-write', 'read-only', 'workspace-write', 'agent', 'agent-full-access'),
    ] },
  },
};
/** codex-acp 2.16.1's answer to forking a thread it has no copy of, captured live. */
const CODEX_NOT_FOUND = new RpcError(-32002, 'Session not found: 01a2b003-a74e-7621-8d46-dc48768a4015');
const NO_FORK = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };

interface Script {
  readonly initialize?: unknown;
  readonly fork?: unknown;
  /** Never answers `session/set_config_option`. */
  readonly stuckConfig?: boolean;
  /** One per prompt: streams what it says and answers how the turn ended. */
  readonly turns?: readonly ((say: (update: Record<string, unknown>) => void, ask: () => Promise<unknown>) => unknown)[];
  /** The second runner started hangs: it never answers `session/close` and ignores SIGTERM. */
  readonly hung?: boolean;
}

const says = (text: string, stopReason = 'end_turn') => (say: (update: Record<string, unknown>) => void) => {
  say({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  return { stopReason };
};

function runners(script: Script) {
  const forked = (): unknown => {
    if (script.fork instanceof Error) throw script.fork;
    return script.fork ?? CAPTURED.claude.fork;
  };
  const calls: [string, Record<string, unknown>][] = [];
  const signals: string[] = [];
  const cwds: string[] = [];
  const envs: Readonly<Record<string, string>>[] = [];
  const launches: (readonly string[])[] = [];
  /** The settings agy is pointed at, read as it starts (from its data folder, as it resolves them). */
  const agySettings: unknown[] = [];
  const permitted: unknown[] = [];
  let turn = 0;
  const spawn: HandoverForkOptions['spawn'] = (_command, args, cwd, env = {}) => {
    cwds.push(cwd);
    launches.push(args);
    const cliDir = args[args.indexOf('--cli_dir_name') + 1];
    if (args.includes('--cli_dir_name')) agySettings.push(JSON.parse(readFileSync(resolve('/home/owner/.gemini/antigravity-cli', cliDir ?? '', 'settings.json'), 'utf8')));
    envs.push(env);
    const hung = script.hung === true && cwds.length > 1;
    const runner = mockRunner(8000 + cwds.length, {
      notification: (method, params) => void calls.push([method, params as Record<string, unknown>]),
      request: (method, params) => {
        calls.push([method, params as Record<string, unknown>]);
        if (method === 'initialize') return script.initialize ?? CAPTURED.claude.initialize;
        if (method === 'session/new') return { sessionId: 'fresh-thread', configOptions: options('opus', 'effort') };
        if (method === 'session/fork') return forked();
        if (method === 'session/set_config_option') return script.stuckConfig ? new Promise(() => undefined) : {};
        if (method === 'session/close') return hung ? new Promise(() => undefined) : {};
        const sessionId = (params as { sessionId: string }).sessionId;
        const say = (update: Record<string, unknown>): void => runner.peer.notify('session/update', { sessionId, update });
        const ask = async (): Promise<unknown> => permitted.push(await runner.peer.request('session/request_permission', {
          sessionId, toolCall: { toolCallId: 'x', kind: 'read' }, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        return script.turns?.[turn++]?.(say, ask) ?? says('the brief')(say);
      },
    });
    const child: RunnerProcess = {
      ...runner.child,
      kill: (signal = 'SIGTERM') => {
        signals.push(signal);
        return hung && signal !== 'SIGKILL' ? true : runner.child.kill();
      },
    };
    return child;
  };
  return { spawn, calls, signals, cwds, envs, launches, agySettings, permitted, methods: () => calls.map(([method]) => method) };
}

/** A project whose primary Lead chat has a saved conversation `main-thread` on `runner`, and a place for runtime folders. */
function project(script: Script = {}, runner = 'claude', model = 'opus', subscriptions: readonly Subscription[] | null = null) {
  const engine = testEngine();
  made.push(() => engine.remove());
  const { conn, blobs } = engine;
  seedMigratedChat(conn, blobs, 'We agreed to ship the needs view first.');
  conn.db.prepare("UPDATE sessions SET runner_kind = ?, model_id = ?, effort = 'high', external_thread_id = 'main-thread' WHERE id = ?").run(runner, model, LEAD_CHAT);
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'handover-test-'));
  made.push(() => rmSync(runtimeRoot, { recursive: true, force: true }));
  const live = runners(script);
  const teardowns: Promise<void>[] = [];
  const host: HandoverForkOptions = {
    conn, blobs, spawn: live.spawn, cwd: '/project', runtimeRoot, subscriptions: () => subscriptions, onTeardown: (ended) => void teardowns.push(ended),
  };
  /** Waits out the teardown left running behind a returned brief. */
  const settled = async (): Promise<void> => void await Promise.all(teardowns);
  const run = (request: Partial<HandoverRequest> = {}): Promise<HandoverReply> => generateHandover(host, {
    sourceSessionId: LEAD_CHAT, prompt: 'Write the brief.', retryPrompt: 'JSON only.', accepts: (text) => text.includes('brief'), ...request,
  });
  const source = (): unknown => [
    conn.prepare('SELECT * FROM sessions WHERE id = ?').get(LEAD_CHAT),
    conn.prepare('SELECT * FROM turns WHERE session_id = ?').all(LEAD_CHAT),
    conn.prepare('SELECT * FROM items WHERE session_id = ?').all(LEAD_CHAT),
  ];
  /** Nothing of an attempt is left: its child session closed, no process row, no runtime folder. */
  const spotless = (): void => {
    expect(conn.prepare("SELECT count(*) AS n FROM sessions WHERE parent_session_id = ? AND state <> 'closed'").get(LEAD_CHAT)).toEqual({ n: 0 });
    expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
    expect(readdirSync(runtimeRoot)).toEqual([]);
  };
  return { conn, live, run, source, spotless, settled, runtimeRoot };
}

const failure = (reason: HandoverError['reason']) => expect.objectContaining({ reason });

/** Lets the in-memory pipes run until `ready` holds (no timers). */
async function until(ready: () => boolean): Promise<void> {
  for (let round = 0; round < 200 && !ready(); round += 1) await new Promise(setImmediate);
  expect(ready()).toBe(true);
}

test.each(['claude', 'agy', 'codex'] as const)('%s: the brief comes from a distinct tool-free copy, the source conversation never loaded or prompted', async (runner) => {
  const { initialize, fork, model } = CAPTURED[runner];
  const { conn, live, run, source, spotless, settled } = project({ initialize, fork }, runner, model);
  const before = source();
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'fork' });
  await settled();
  expect(live.methods().filter((method) => method !== 'session/set_config_option')).toEqual(['initialize', 'session/fork', 'session/prompt', 'session/close']);
  expect(live.calls[1]?.[1]).toMatchObject({ sessionId: 'main-thread', cwd: '/project', mcpServers: [], _meta: { disableBuiltInTools: true } });
  // Everything after the copy speaks to the copy alone.
  expect(new Set(live.calls.slice(2).map(([, params]) => params['sessionId']))).toEqual(new Set([fork.sessionId]));
  expect(conn.prepare('SELECT agent_name, is_primary_lead FROM sessions WHERE parent_session_id = ?').all(LEAD_CHAT))
    .toEqual([{ agent_name: 'Handover brief', is_primary_lead: 0 }]);
  expect(source()).toEqual(before);
  expect(live.signals).toContain('SIGTERM');
  spotless();
});

test.each([['agy', 'default'], ['codex', 'read-only']] as const)('%s is put in its asking mode (%s) before the first prompt', async (runner, value) => {
  const { initialize, fork, model } = CAPTURED[runner];
  const { live, run } = project({ initialize, fork }, runner, model);
  await run();
  const set = live.calls.findIndex(([method, params]) => method === 'session/set_config_option' && params['configId'] === 'mode');
  expect(live.calls[set]?.[1]).toEqual({ sessionId: fork.sessionId, configId: 'mode', value });
  expect(set).toBeLessThan(live.methods().indexOf('session/prompt'));
});

test('agy is started on settings that deny every tool in place of the owner\'s, for a tool-free session only', async () => {
  const { initialize, fork, model } = CAPTURED.agy;
  const { conn, live, run, spotless, settled } = project({ initialize, fork }, 'agy', model);
  await run();
  await settled();
  expect(live.agySettings).toEqual([{
    toolPermission: 'strict',
    permissions: { allow: [], deny: ['command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'] },
  }]);
  spotless();
  const engine = testEngine();
  made.push(() => engine.remove());
  const session = await AcpSession.start({
    conn, blobs: engine.blobs, spawn: live.spawn, dialect: dialectFor('agy'), route: { runner: 'agy', model }, agentName: 'Lead',
    caller: { role: 'chat', sessionId: LEAD_CHAT, dispatchId: null }, cwd: '/project', command: ['agy', 'acp'], fork: { from: 'main-thread' },
  });
  await session.shutdown();
  expect(live.launches.at(-1)).toEqual(['acp']);
});

test('codex is started without its apps and plugins, and never prompted when it offers no asking mode', async () => {
  const { initialize, fork, model } = CAPTURED.codex;
  vi.stubEnv('CODEX_CONFIG', JSON.stringify({ model_verbosity: 'low', 'features.apps': true, features: { goals: false } }));
  made.push(() => void vi.unstubAllEnvs());
  const { live, run, spotless } = project({ initialize, fork: { ...fork, configOptions: options(model, 'reasoning_effort') } }, 'codex', model);
  await expect(run()).rejects.toEqual(failure('generation_failed'));
  expect(JSON.parse(live.envs[0]?.['CODEX_CONFIG'] ?? '')).toEqual({ model_verbosity: 'low', features: { goals: false, apps: false, plugins: false } });
  expect(live.methods()).not.toContain('session/prompt');
  expect(live.methods()).toContain('session/close');
  spotless();
});

test('codex compacting its context mid-turn is no tool attempt', async () => {
  const { initialize, fork, model } = CAPTURED.codex;
  const { live, run } = project({ initialize, fork, turns: [(say) => {
    // codex-acp 2.16.1 (`CodexSessionCompactions`): its own update for a client that offers `session.compaction`, else a tool call.
    const offered = (live.calls[0]?.[1] as { clientCapabilities?: { session?: { compaction?: unknown } } }).clientCapabilities?.session?.compaction;
    for (const status of ['in_progress', 'completed']) {
      say(offered ? { sessionUpdate: 'compaction_update', compactionId: 'c', status }
        : { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Compact conversation', kind: 'think', status });
    }
    return says('the brief')(say);
  }] }, 'codex', model);
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'fork' });
});

test('a cancel while the copy is still being set up closes the copy', async () => {
  const { live, run, spotless } = project({ stuckConfig: true });
  const owner = new AbortController();
  const ran = expect(run({ signal: owner.signal })).rejects.toEqual(failure('cancelled'));
  await until(() => live.methods().includes('session/set_config_option'));
  owner.abort();
  await ran;
  expect(live.calls.filter(([method]) => method === 'session/close').map(([, params]) => params)).toEqual([{ sessionId: CAPTURED.claude.fork.sessionId }]);
  expect(live.methods()).not.toContain('session/prompt');
  spotless();
});

test('a runner that cannot copy gets a fresh tool-free session told the saved history, with one format retry', async () => {
  const { live, run, source, spotless, settled, runtimeRoot } = project({ initialize: NO_FORK, turns: [says('sorry'), says('the brief')] });
  const before = source();
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'transcript' });
  await settled();
  expect(live.methods()).not.toContain('session/fork');
  expect(live.calls.find(([method]) => method === 'session/new')?.[1]).toMatchObject({ mcpServers: [] });
  const prompts = live.calls.filter(([method]) => method === 'session/prompt').map(([, params]) => (params['prompt'] as { text: string }[])[0]?.text);
  expect(prompts[0]).toMatch(/We agreed to ship the needs view first\.[\s\S]*Write the brief\./u);
  expect(prompts.slice(1)).toEqual(['JSON only.']);
  // The fresh session ran in an empty folder of its own, gone now.
  expect(live.cwds[1]?.startsWith(join(runtimeRoot, 'relay-handover-'))).toBe(true);
  expect(source()).toEqual(before);
  spotless();
});

test.each([
  ['the copy is refused', { fork: CODEX_NOT_FOUND }, 'generation_failed'],
  ['the copy is refused by a runner naming the capability in snake_case only', { initialize: { agentCapabilities: { session_capabilities: { fork: {} } } }, fork: CODEX_NOT_FOUND }, 'generation_failed'],
  ['the copy is the source itself', { fork: { sessionId: 'main-thread' } }, 'generation_failed'],
  ['the reply is cancelled', { turns: [says('the brief', 'cancelled')] }, 'generation_failed'],
  ['the reply stays misformatted', { turns: [says('no'), says('still no')] }, 'generation_failed'],
] as const)('a runner that can copy fails cleanly, never falling back, when %s', async (_name, script, reason) => {
  const { live, run, spotless } = project(script);
  await expect(run()).rejects.toEqual(failure(reason));
  expect(live.methods()).not.toContain('session/new');
  expect(live.cwds).toHaveLength(1);
  spotless();
});

test('a runner that can copy, on a chat with no saved conversation, reports the history unavailable', async () => {
  const { conn, live, run, spotless } = project();
  conn.db.prepare('UPDATE sessions SET external_thread_id = NULL WHERE id = ?').run(LEAD_CHAT);
  await expect(run()).rejects.toEqual(failure('history_unavailable'));
  expect(live.methods()).toEqual(['initialize']);
  spotless();
});

test.each([
  ['asks permission', (_say: unknown, ask: () => Promise<unknown>) => ask().then(() => new Promise(() => undefined)), [{ outcome: { outcome: 'selected', optionId: 'no' } }]],
  ['calls a tool', (say: (update: Record<string, unknown>) => void) => {
    say({ sessionUpdate: 'tool_call', toolCallId: 't', kind: 'read', title: 'Read a.ts', status: 'pending' });
    return new Promise(() => undefined);
  }, []],
] as const)('a handover that %s is refused and ended at once', async (_name, turn, answers) => {
  const { live, run, spotless } = project({ turns: [turn] });
  await expect(run()).rejects.toEqual(failure('generation_failed'));
  expect(live.permitted).toEqual(answers);
  expect(live.methods()).toEqual(expect.arrayContaining(['session/cancel', 'session/close']));
  spotless();
});

test.each(['timeout', 'cancelled'] as const)('on %s a hung runner is cancelled, closed, killed outright after 5s and its folder removed', async (reason) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, run, spotless, runtimeRoot } = project({ initialize: NO_FORK, hung: true, turns: [() => new Promise(() => undefined)] });
  const owner = new AbortController();
  const ran = expect(run({ signal: owner.signal })).rejects.toEqual(failure(reason));
  await until(() => live.methods().includes('session/prompt'));
  expect(readdirSync(runtimeRoot)).toHaveLength(1);
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(HANDOVER_TIMEOUT_MS);
  else owner.abort();
  await until(() => live.methods().includes('session/close'));
  expect(live.methods()).toContain('session/cancel');
  expect(live.signals).not.toContain('SIGKILL');
  await vi.advanceTimersByTimeAsync(5_000);
  await ran;
  expect(live.signals).toContain('SIGKILL');
  spotless();
});

test.each([
  ['its subscription offers it', ['Low', 'high'], 'low'],
  ['only another subscription offers it', ['medium', 'high'], 'high'],
] as const)('the brief thinks at low effort, else the chat\'s own: %s', async (_name, offered, effort) => {
  const subscription = (id: string, values: readonly string[]) => ({
    id, launch: { command: `${id}-acp`, args: [], env: {} },
    options: [{ id: 'effort', name: 'Effort', category: 'thought_level', values: values.map((value) => ({ id: value, name: value })) }],
  });
  const subscriptions = [subscription('codex', ['low']), subscription('claude', offered)] as unknown as Subscription[];
  const fork = { ...CAPTURED.claude.fork, configOptions: [
    options('opus', 'effort')[0],
    { ...options('opus', 'effort')[1], options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  ] };
  const { conn, live, run, settled } = project({ fork }, 'claude', 'opus', subscriptions);
  await run();
  await settled();
  expect(live.calls.find(([method, params]) => method === 'session/set_config_option' && params['configId'] === 'effort')?.[1]).toMatchObject({ value: effort });
  expect(conn.prepare('SELECT model_id, effort FROM sessions WHERE parent_session_id = ?').get(LEAD_CHAT)).toEqual({ model_id: 'opus', effort });
});

test('a valid brief is returned while its runner is still ending, which then closes, is killed and leaves no folder', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { live, run, spotless, settled, runtimeRoot } = project({ initialize: NO_FORK, hung: true });
  // No timer is advanced: a brief that waited on the hung close would never arrive.
  await expect(run()).resolves.toEqual({ text: 'the brief', mode: 'transcript' });
  await until(() => live.methods().includes('session/close'));
  expect(live.signals).not.toContain('SIGKILL');
  expect(readdirSync(runtimeRoot)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(5_000);
  await settled();
  expect(live.signals).toContain('SIGKILL');
  spotless();
});

test('a `none` session is given no MCP server or tool token, whatever it is handed', async () => {
  const engine = testEngine();
  made.push(() => engine.remove());
  const live = runners({});
  const tools = new ToolServer({});
  const grant = vi.spyOn(tools, 'grant');
  const session = await AcpSession.start({
    conn: engine.conn, blobs: engine.blobs, spawn: live.spawn, dialect: dialectFor('claude'), route: { runner: 'claude', model: 'opus' }, agentName: 'Handover brief',
    caller: { role: 'chat', sessionId: 's', dispatchId: null }, cwd: '/project', command: ['claude-acp'], permissions: 'none',
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] }, toolBridge: 'cli',
    externalMcp: [{ id: 'docs', slug: 'docs', transport: 'stdio', command: 'docs', args: [], env: [] }],
  });
  await session.shutdown();
  expect(grant).not.toHaveBeenCalled();
  expect(live.calls.find(([method]) => method === 'session/new')?.[1]).toMatchObject({ mcpServers: [] });
});
});
