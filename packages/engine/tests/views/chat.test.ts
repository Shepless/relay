import { type EngineToServer, type RpcOutput, type SessionId, RPC_CATALOG } from '@relay-v3/contract';
import { ItemPayloads, migrate, openConnection, PROJECT_MIGRATIONS, writeOnboarding, BlobStore, openProjectDatabase, RoadmapStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test, describe, vi } from 'vitest';
import { mockRunner } from '../_helpers/acp';
import { SessionRecords } from '../../src/acp/records';
import { TurnStream } from '../../src/acp/stream';
import { ChatRunner, ToolServer } from '../../src/index';
import { ChatQueue, dismissOpenCards, supersedeOpenQuestions } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { inboxSource } from '../../src/views/inbox';
import { LEAD_CHAT, rpc, seedMigratedChat, seedPrimaryLead, testEngine } from '../_helpers/views';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardReconciler } from '../../src/views/card-reconciler';
import { handoffSummary, stageHandover } from '../../src/views/chat-items';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

/** An engine whose `project.db` holds the migrated Lead chat; its answer is past the inline limit, so in `blobs/`. */
function migrated(): ReturnType<typeof testEngine> & { answer: string } {
  const engine = testEngine();
  made.push(engine);
  const answer = `Here is the plan. ${'x'.repeat(5000)}`;
  seedMigratedChat(engine.conn, engine.blobs, answer);
  return { ...engine, answer };
}

const lead = LEAD_CHAT as SessionId;
type Transcript = RpcOutput<'chat.transcript'>;
const deltas = (sent: EngineToServer[]) => sent.flatMap((message) => (message.type === 'stream.delta' ? [message] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

test('a chat stream opens on its tail without `after` (catches up past it with one), follows new items of every author, and stops on unsub', async () => {
  const engine = migrated();
  const { session, sent } = engine;
  const { sessionId: empty } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });

  await session.receive({ type: 'stream.sub', subId: 'all', stream: { name: 'chat', projectId: 'p1', sessionId: lead } });
  await session.receive({ type: 'stream.sub', subId: 'none', stream: { name: 'chat', projectId: 'p1', sessionId: empty } });
  await session.receive({ type: 'stream.unsub', subId: 'all' });
  await session.receive({ type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'p1', sessionId: lead, after: 1 } });
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId: lead, text: 'Shorter, please' });
  // The runtime's streamed reply, and a message of Relay's own too large to keep inline.
  const notice = engine.blobs.put(JSON.stringify({ text: `Relay ${'z'.repeat(5000)}`, source: 'system' }));
  engine.conn.transaction(() => {
    engine.conn.db.exec(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
        (10, '${lead}', 1, 'c1', 5, 'agent_message_chunk', '{"sessionUpdate":"agent_message_chunk","text":"Done."}', 43, 43),
        (11, '${lead}', 1, 'c2', 6, 'user_message', NULL, 44, 44);
      INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (11, '${notice.hash}', ${notice.sizeBytes});`);
    engine.conn.changed('items', 10);
  });
  await settle();
  await session.receive({ type: 'stream.unsub', subId: 's1' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Not streamed' });
  await settle();

  // Each commit is its own delta, sent as soon as it is committed. The queue
  // comes with the first delta and again once it changed: the steer waits there, out of the items, until taken.
  const shown = deltas(sent).map(({ subId, seq, stream }) => {
    const chunk = stream.name === 'chat' ? stream.chunk : null;
    return { subId, seq, ordinals: chunk?.items?.map((item) => item.ordinal), more: chunk?.more, queued: chunk?.queued?.map((q) => q.text) };
  });
  expect(shown).toEqual([
    { subId: 'all', seq: 0, ordinals: [1, 2, 3], more: false, queued: [] },
    { subId: 'none', seq: 0, ordinals: [], more: false, queued: [] },
    { subId: 's1', seq: 0, ordinals: [2, 3], more: false, queued: [] },
    { subId: 's1', seq: 1, ordinals: [], more: false, queued: ['Shorter, please'] },
    { subId: 's1', seq: 2, ordinals: [5, 6], queued: undefined, more: false },
  ]);
  const last = deltas(sent).at(-1)?.stream;
  expect(last?.name === 'chat' && last.chunk.items?.map((item) => ('text' in item ? item.text : ''))).toEqual(['Done.', `Relay ${'z'.repeat(5000)}`]);
  // Relay's own message is not one the owner typed, wherever it is kept.
  expect((await rpc(engine, 'chat.sentHistory', {})).messages).toEqual(['Not streamed', 'Shorter, please', 'Plan the views']);
});

/** The reply is sent whole once, when it starts: its completion is an append, never a resend. */
function expectCompletedByAppend(sent: ReturnType<typeof deltas>): void {
  const chunks = sent.flatMap(({ stream }) => (stream.name === 'chat' ? [stream.chunk] : []));
  expect(chunks.flatMap((chunk) => chunk.items ?? []).filter((item) => item.kind === 'assistant_message')).toHaveLength(1);
  expect([chunks.at(-1)?.items, chunks.at(-1)?.appends?.map((append) => append.streaming)]).toEqual([[], [false]]);
}

test('a long reply streams as text appends, >30x fewer bytes than resending it whole, and the appends rebuild it exactly', async () => {
  const engine = testEngine();
  made.push(engine);
  const chat = '00000000-0000-4000-8000-000000000002' as SessionId;
  let clock = 0;
  const now = () => (clock += 60); // every chunk is a revision
  const records = new SessionRecords(engine.conn, engine.blobs, { sessionId: chat, agentName: 'Helper', runner: 'claude', model: 'opus', effort: null, speed: null, dispatchId: null }, now);
  const turnId = records.startTurn('owner');
  const stream = new TurnStream(records, turnId, now);
  await engine.session.receive({ type: 'stream.sub', subId: 'live', stream: { name: 'chat', projectId: 'p1', sessionId: chat } });
  const pieces = Array.from({ length: 1400 }, (_, n) => `${n} word, `.padEnd(14, '.'));

  for (const piece of pieces) {
    stream.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } });
    await settle();
  }
  stream.flush();
  records.finishTurn(turnId, { state: 'done', stopReason: 'end_turn', usage: null }, { promptStartedAt: 0, context: null });
  await settle();

  // What the subscriber rebuilds from the deltas, and what each delta would have cost as the item and its turn whole.
  const texts = new Map<number, string>();
  let sentBytes = 0;
  let wholeBytes = 0;
  let streaming = true;
  for (const { stream: delta } of deltas(engine.sent)) {
    if (delta.name !== 'chat') continue;
    const bytes = JSON.stringify(delta).length;
    sentBytes += bytes;
    for (const item of delta.chunk.items ?? []) {
      if (item.kind !== 'assistant_message') continue;
      texts.set(item.id, item.text);
      streaming = item.streaming;
    }
    for (const { id, from, append, streaming: still } of delta.chunk.appends ?? []) {
      texts.set(id, (texts.get(id) ?? '').slice(0, from) + append);
      streaming = still;
    }
    wholeBytes += bytes + 2 * [...texts.values()].reduce((sum, text) => sum + text.length, 0);
  }
  expect([...texts.values()]).toEqual([pieces.join('')]);
  expect(streaming).toBe(false);
  expectCompletedByAppend(deltas(engine.sent));
  expect(sentBytes).toBeLessThan(1_500_000);
  expect(wholeBytes / sentBytes).toBeGreaterThan(30);
});

test('a 600-item chat opens tail-first at its exchange start, then pages before, after and around in bounded seeks', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn, session, sent } = engine;
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  // 200 exchanges of three items: the owner's message, reasoning, the answer.
  const turn = conn.db.prepare(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, '${sessionId}', ?, 'owner', 'done', 1)`);
  const item = conn.db.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('${sessionId}', ?, ?, ?, ?, '{"text":"x"}', 1, 1)`);
  const KINDS = ['assistant_message', 'user_message', 'reasoning'];
  for (let n = 1; n <= 200; n += 1) turn.run(n, n);
  for (let n = 1; n <= 600; n += 1) item.run(Math.ceil(n / 3), `k${n}`, n, KINDS[n % 3] ?? '');
  const reads = (db: typeof conn.db) => new ChatReads({ prepare: (sql) => db.prepare(sql) }, () => '');
  const allowScans = { json_each: 'walks only the page\'s turn ids' }; // any SCAN of items fails the budget
  const ordinals = (page: Transcript) => page.items?.map((shown) => shown.ordinal) ?? [];
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

  // The newest 100 begin mid-exchange (ordinal 501 is turn 167's answer): the tail reaches back to its message, 499.
  const tail = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => reads(db).tailItems(sessionId, 100));
  expect([ordinals(tail), tail.hasMoreBefore, tail.oldestOrdinal, tail.newestOrdinal]).toEqual([range(499, 600), true, 499, 600]);
  const before = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(sessionId, { before: 499 }));
  expect([ordinals(before), before.hasMoreBefore, before.hasMoreAfter, before.more]).toEqual([range(399, 498), true, true, true]);
  const after = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(sessionId, { after: 550, limit: 100 }));
  expect([ordinals(after), after.hasMoreBefore, after.hasMoreAfter]).toEqual([range(551, 600), true, false]);
  const around = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(sessionId, { around: 300, limit: 10 }));
  expect([ordinals(around), around.hasMoreBefore, around.hasMoreAfter]).toEqual([range(295, 304), true, true]);
  const first = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(sessionId, { around: 2, limit: 10 }));
  expect([ordinals(first), first.hasMoreBefore, first.oldestOrdinal]).toEqual([range(1, 6), false, 1]);
  // The same cursors reach the reads through `chat.transcript`.
  const viaRpc = await Promise.all([{ after: 550 }, { around: 300, limit: 10 }].map((cursor) => rpc(engine, 'chat.transcript', { sessionId, ...cursor })));
  expect(viaRpc.map(ordinals)).toEqual([range(551, 600), range(295, 304)]);

  // The stream, naming no tail, sends the newest 100 (aligned back to 499) in one delta, then only what is written past it.
  await session.receive({ type: 'stream.sub', subId: 'tail', stream: { name: 'chat', projectId: 'p1', sessionId } });
  conn.transaction(() => {
    item.run(200, 'k601', 601, 'assistant_message');
    conn.changed('items', Number((conn.db.prepare('SELECT max(id) AS id FROM items').get() as { id: number }).id));
  });
  await settle();
  const chunks = deltas(sent).flatMap(({ stream }) => (stream.name === 'chat' ? [stream.chunk] : []));
  expect(chunks.map((chunk) => [ordinals(chunk).length, chunk.more, chunk.hasMoreBefore, chunk.oldestOrdinal])).toEqual([[102, false, true, 499], [1, false, undefined, 601]]);
});

test('Retry and Edit replace only the latest asked turn, once nothing is queued or running, keeping the old one marked and deleting nothing', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const { conn } = engine;
  const answered = (): void => void conn.prepare("UPDATE turns SET state = 'done' WHERE session_id = ? AND state = 'queued'").run(sessionId);
  const turn = (id: number) => conn.prepare(`SELECT source, state, replaced_kind AS replaced, supersedes_turn_id AS supersedes,
    (SELECT json_group_array(json_object('text', json_extract(payload_json, '$.text'), 'hidden', hidden)) FROM items WHERE turn_id = turns.id) AS messages
    FROM turns WHERE id = ?`).get(id);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'First' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Plan it', attachments: ['/uploads/brief.pdf'] });
  await expect(rpc(engine, 'chat.retry', { sessionId, turnId: 2 })).rejects.toThrow('Wait until'); // still queued
  answered();
  await expect(rpc(engine, 'chat.retry', { sessionId, turnId: 1 })).rejects.toThrow('Only the latest');

  // Retry runs the same message, its attachments kept, from a hidden copy (no second bubble once it has run), on a fresh runner thread.
  conn.prepare("UPDATE sessions SET external_thread_id = 'old-thread' WHERE id = ?").run(sessionId);
  const retried = await rpc(engine, 'chat.retry', { sessionId, turnId: 2 });
  expect(turn(2)).toMatchObject({ replaced: 'retried', supersedes: null });
  expect(turn(retried.turnId)).toEqual({ source: 'retry', state: 'queued', replaced: null, supersedes: 2, messages: '[{"text":"Plan it","hidden":1}]' });
  expect(new ChatQueue(conn, engine.blobs, Date.now).prompt(retried.turnId)).toBe('Plan it\n\nAttached files:\n/uploads/brief.pdf');
  expect(conn.prepare('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').get(sessionId)).toEqual({ thread: null });
  answered();
  const said = (await rpc(engine, 'chat.transcript', { sessionId })).items?.flatMap((item) => (item.kind === 'user_message' ? [item.text] : []));
  expect(said).toEqual(['First', 'Plan it']);
  await expect(rpc(engine, 'chat.edit', { sessionId, turnId: 2, text: 'Again', attachments: [] })).rejects.toThrow('Only the latest');

  // Edit runs the new text as a visible message; the retried turn stays, marked edited, and the unsent draft stays.
  conn.prepare("UPDATE sessions SET draft_text = 'half-typed', external_thread_id = 'live-thread' WHERE id = ?").run(sessionId);
  const edited = await rpc(engine, 'chat.edit', { sessionId, turnId: retried.turnId, text: 'Plan it better', attachments: [] });
  expect(turn(retried.turnId)).toMatchObject({ replaced: 'edited' });
  expect(turn(edited.turnId)).toEqual({ source: 'owner', state: 'queued', replaced: null, supersedes: retried.turnId, messages: '[{"text":"Plan it better","hidden":0}]' });
  expect(conn.prepare('SELECT draft_text AS draft, (SELECT count(*) FROM turns WHERE session_id = s.id) AS turns FROM sessions AS s WHERE id = ?').get(sessionId))
    .toEqual({ draft: 'half-typed', turns: 4 });
  // A live runner thread would append the edit after the old reply, so the edit starts a fresh one.
  expect(conn.prepare('SELECT external_thread_id AS thread FROM sessions WHERE id = ?').get(sessionId)).toEqual({ thread: null });

  // A visible answer leaves the latest ordinary message eligible for Retry and Edit.
  answered();
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Ship it?': 'Yes' } });
  await expect(rpc(engine, 'chat.queue', { op: 'edit', sessionId, turnId: edited.turnId + 1, text: 'No', attachments: [] })).rejects.toThrow('already been sent');
  answered();
  expect(turn(edited.turnId + 1)).toMatchObject({ source: 'answer' });
  const answer = (await rpc(engine, 'chat.transcript', { sessionId })).items?.at(-1);
  expect(answer).toMatchObject({ kind: 'user_message', turnId: edited.turnId + 1, answers: [{ question: 'Ship it?', answer: 'Yes' }] });
  expect((await rpc(engine, 'chat.search', { sessionId, query: 'Ship it' })).matches).toMatchObject([{ itemId: answer?.id }]);
  const typed = ['Plan it better', 'Plan it', 'First'];
  expect((await rpc(engine, 'chat.sentHistory', { sessionId })).messages).toEqual(typed);
  expect((await rpc(engine, 'chat.sentHistory', {})).messages).toEqual(typed);
  await expect(rpc(engine, 'chat.retry', { sessionId, turnId: edited.turnId + 1 })).rejects.toThrow('Only the latest message can be retried or edited');
  await expect(rpc(engine, 'chat.edit', { sessionId, turnId: edited.turnId + 1, text: 'x', attachments: [] })).rejects.toThrow('Only the latest message can be retried or edited');
  const again = await rpc(engine, 'chat.retry', { sessionId, turnId: edited.turnId });
  expect(turn(again.turnId)).toMatchObject({ source: 'retry', supersedes: edited.turnId });
});

test('stopping a chat opens again the cards its unclaimed answers settled and drops those answers, keeping the owner\'s queued messages and steers', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn } = engine;
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const card = (key: string, payload: object) => conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', ?3, 1, 1)`).run(sessionId, key, JSON.stringify(payload));
  card('question:0', { title: 'Which view?', state: 'open', answer: null });
  card('question:1', { title: 'Remove slice?', state: 'open', answer: null, questionKind: 'approval', approval: { tool: 'slice', action: 'remove', args: {}, approveLabel: 'Remove' } });
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Which view?': 'Needs' } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Then the docs' });
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId, text: 'Actually, tests first' });
  const states = () => (conn.prepare("SELECT json_extract(payload_json, '$.state') AS state FROM items WHERE kind = 'question' ORDER BY ordinal").all() as { state: string }[]).map(({ state }) => state);
  const queued = () => (conn.prepare("SELECT source FROM turns WHERE state = 'queued' ORDER BY ordinal").all() as { source: string }[]).map(({ source }) => source);
  await expect(rpc(engine, 'chat.end', { how: 'close', sessionId })).rejects.toThrow('Lead chat cannot be closed');
  await expect(rpc(engine, 'chat.update', { set: 'done', sessionId, done: true })).rejects.toThrow('Lead chat cannot be closed');
  expect(await rpc(engine, 'chat.open', { kind: 'lead' })).toEqual({ sessionId });
  expect(states()).toEqual(['answered', 'open']);
  expect(queued()).toEqual(['answer', 'owner', 'steer']);

  await rpc(engine, 'chat.end', { how: 'stop', sessionId });
  expect(states()).toEqual(['open', 'open']);
  expect(queued()).toEqual(['owner', 'steer']);
  expect((await rpc(engine, 'chat.queue', { op: 'list', sessionId })).queued.map((message) => message.text)).toEqual(['Actually, tests first', 'Then the docs']);
});

/** Lead already offered to draft this project's modules, so its turns neither scan the repository nor add that question. */
function alreadyInvited(conn: ReturnType<typeof testEngine>['conn']): void {
  const state = { legacyChoice: null, startOnboarding: false, dismissedAt: null, completedAt: null, ownersInvitedItemId: 0 };
  conn.transaction(() => writeOnboarding(conn, { state }));
}

test('chat.open for the Lead never lands on a closed or archived primary Lead chat: it is demoted and the newest open Lead chat (else a new one) is promoted', async () => {
  const newest = '00000000-0000-4000-8000-000000000002' as SessionId;
  const template = openConnection(':memory:');
  made.push({ remove: () => template.db.close() });
  migrate(template, PROJECT_MIGRATIONS.slice(0, 60), () => 1);
  seedPrimaryLead(template, lead);
  template.prepare('UPDATE sessions SET ended_at = 20 WHERE id = ?').run(lead);
  const insert = template.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at, archived_at)
    VALUES (?, 'Lead', 'claude', 'idle', 1, ?, ?, ?)`);
  insert.run('older-open', 30, null, null);
  insert.run('newest-still', 35, null, null);
  insert.run(newest, 40, null, null);
  insert.run('newer-closed', 50, 50, null);
  insert.run('newer-archived', 60, null, 60);

  const upgrade = (prepare?: (db: ReturnType<typeof openConnection>) => void) => {
    const engine = testEngine({}, undefined, undefined, undefined, (path) => {
      template.prepare('VACUUM INTO ?').run(path);
      const db = openConnection(path);
      try {
        prepare?.(db);
        migrate(db, PROJECT_MIGRATIONS, () => 1);
        return db;
      } catch (error) {
        db.db.close();
        throw error;
      }
    });
    made.push(engine);
    return engine;
  };
  const primary = ({ conn }: ReturnType<typeof testEngine>) =>
    conn.prepare('SELECT id FROM sessions WHERE is_primary_lead = 1').all().map((row) => (row as { id: string }).id);
  const engine = upgrade();
  expect(await rpc(engine, 'chat.open', { kind: 'lead' })).toEqual({ sessionId: newest });
  expect(primary(engine)).toEqual([newest]);
  await expect(rpc(engine, 'chat.open', { kind: 'resume', sessionId: lead, mode: 'resume' })).rejects.toThrow('primary Lead');
  await expect(rpc(engine, 'chat.update', { set: 'done', sessionId: lead, done: false })).rejects.toThrow('primary Lead');

  const promoteNewest = (db: ReturnType<typeof openConnection>) => {
    db.prepare('UPDATE sessions SET is_primary_lead = 0 WHERE id = ?').run(lead);
    db.prepare('UPDATE sessions SET is_primary_lead = 1 WHERE id = ?').run(newest);
    db.prepare("UPDATE sessions SET updated_at = 70 WHERE id = 'newest-still'").run();
  };
  const live = upgrade(promoteNewest);
  expect(await rpc(live, 'chat.open', { kind: 'lead' })).toEqual({ sessionId: newest });

  const archived = upgrade((db) => {
    promoteNewest(db);
    db.prepare('UPDATE sessions SET archived_at = 80 WHERE id = ?').run(newest);
  });
  expect(await rpc(archived, 'chat.open', { kind: 'lead' })).toEqual({ sessionId: 'newest-still' });
  expect(primary(archived)).toEqual(['newest-still']);
  await expect(rpc(archived, 'chat.update', { set: 'archived', sessionId: newest, archived: false })).rejects.toThrow('primary Lead');

  const closed = upgrade((db) => {
    db.prepare("UPDATE sessions SET ended_at = 90 WHERE agent_name = 'Lead' AND ended_at IS NULL AND archived_at IS NULL").run();
  });
  const { sessionId } = await rpc(closed, 'chat.open', { kind: 'lead' });
  expect(['older-open', newest, 'newest-still', lead]).not.toContain(sessionId);
  expect(primary(closed)).toEqual([sessionId]);
});

test('deleting chats refuses the Lead chat, a worker\'s or consult\'s session and one replying, and otherwise removes every row and the blobs only they held', async () => {
  const engine = migrated();
  const { conn, blobs } = engine;
  const long = (word: string) => `${word} ${'z'.repeat(5000)}`;
  const open = async (prompt: string) => (await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder', prompt })).sessionId;
  const queued = await open(long('queued')); // its message still queued: dropped before the chat goes
  const answered = await open(long('shared'));
  const keeper = await open(long('shared')); // the same text, so the same blob, kept by this chat
  conn.prepare("UPDATE turns SET state = 'done' WHERE session_id IN (?, ?)").run(answered, keeper);
  const mail = blobs.put(long('mail'));
  conn.prepare("INSERT INTO agent_mail (recipient_session_id, kind, body, body_hash, created_at) VALUES (?, 'report', 'Report', ?, 1)").run(answered, mail.hash);
  const consult = '00000000-0000-4000-8000-0000000000c1';
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, parent_session_id, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', ?, 'idle', 1, 1)").run(consult, keeper);
  const held = (id: string) => (conn.prepare('SELECT b.hash FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id WHERE i.session_id = ?').get(id) as { hash: string }).hash;
  const [queuedBlob, sharedBlob] = [held(queued), held(answered)];

  const remove = (...sessionIds: SessionId[]) => rpc(engine, 'chat.end', { how: 'delete', sessionIds });
  await expect(remove(queued, lead)).rejects.toThrow('Lead chat cannot be deleted');
  await expect(remove(consult as SessionId)).rejects.toThrow('worker or consult');
  conn.prepare("UPDATE sessions SET state = 'running' WHERE id = ?").run(answered);
  await expect(remove(queued, answered)).rejects.toThrow('stop it before deleting');
  conn.prepare("UPDATE sessions SET state = 'idle' WHERE id = ?").run(answered);
  expect(conn.prepare('SELECT count(*) AS n FROM turns WHERE session_id = ?').get(queued)).toEqual({ n: 1 }); // a refusal stops nothing

  await remove(queued, answered);
  const left = (table: string, column: string) =>
    (conn.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} IN (?, ?)`).get(queued, answered) as { n: number }).n;
  expect([left('sessions', 'id'), left('turns', 'session_id'), left('items', 'session_id'), left('items_fts', 'session_id'), left('agent_mail', 'recipient_session_id')])
    .toEqual([0, 0, 0, 0, 0]);
  expect(conn.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(blobs.list().sort()).toEqual([sharedBlob, held(lead)].sort()); // the queued message's and the mail's blobs went; the shared one stays
  expect(blobs.list()).not.toContain(queuedBlob);
});

test('the Inbox says where each open question sits in its chat, and dismiss permanently settles open question and approval cards', async () => {
  const engine = testEngine({}, undefined, (conn, blobs) => new ChatRunner({
    conn, blobs, cwd: '/project', now: () => 200, subscriptions: () => null,
    spawn: () => mockRunner(7001, {
      notification: () => undefined,
      request: (method) => (method === 'initialize'
        ? { agentCapabilities: { loadSession: true } }
        : method === 'session/new'
          ? { sessionId: 'thread-dismiss', configOptions: [{ id: 'model', category: 'model' }] }
          : method === 'session/prompt'
            ? { stopReason: 'end_turn' }
            : {}),
    }).child,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  }));
  made.push(engine);
  alreadyInvited(engine.conn);
  const { conn, blobs } = engine;
  const payloads = new ItemPayloads(conn, blobs, () => 100);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const pad = 'detail '.repeat(800);
  const addCard = (key: string, ordinal: number, createdAt: number, body: Record<string, unknown>): number => {
    const id = Number((conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, 'question', '{}', ?, ?) RETURNING id`).get(sessionId, key, ordinal, createdAt, createdAt) as { id: number }).id);
    payloads.write(id, JSON.stringify(body));
    return id;
  };
  const q1 = addCard('question:1', 2, 111, { title: 'Which view?', questionKind: 'choice', state: 'open', answer: null });
  const approval = addCard('question:2', 3, 222, { title: 'Delete slice?', questionKind: 'approval', state: 'open', answer: null });
  addCard('question:3', 4, 333, { title: `Already answered ${pad}`, questionKind: 'text', state: 'answered', answer: 'done' });
  conn.prepare("UPDATE sessions SET state = 'needs_user', updated_at = 999 WHERE id = ?").run(sessionId);

  const { sessionId: other } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  const otherCard = conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, created_at, updated_at)
    VALUES (?, 'question:other', 1, 'question', 444, 444) RETURNING id`).get(other) as { id: number };
  payloads.write(otherCard.id, JSON.stringify({ title: pad, state: 'open' }));
  conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(other);

  const asked = inboxSource(conn, () => 1000).load().items.map((item) => [item.entityId, item.ordinal]);
  expect(Object.fromEntries(asked)).toEqual({ [String(otherCard.id)]: 1, [String(approval)]: 3, [String(q1)]: 2 });
  expect(await rpc(engine, 'chat.inbox', { op: 'dismiss', sessionId: other })).toEqual({});

  // Dismiss permanently settles both open cards (non-approval and approval) as skipped and sets the chat idle.
  expect(await rpc(engine, 'chat.inbox', { op: 'dismiss', sessionId })).toEqual({});
  expect([q1, approval].map((id) => (JSON.parse(payloads.read(id) ?? '{}') as { state: string }).state)).toEqual(['skipped', 'skipped']);
  expect(conn.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId)).toEqual({ state: 'idle' });

  // A subsequent plain turn finishes idle and does not resurrect needs_user.
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Carry on' });
  for (let i = 0; i < 100 && conn.prepare("SELECT count(*) AS n FROM turns WHERE session_id = ? AND state = 'done'").get(sessionId)?.n === 0; i += 1) await settle();
  expect(conn.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId)).toEqual({ state: 'idle' });
});

describe('chat.files', () => {
  const made: { remove: () => void | Promise<void> }[] = [];
  afterEach(async () => {
    for (const entry of made.splice(0).reverse()) await entry.remove();
  });

  test('chat.files checks many paths in one call (each once), reads and searches the repository, and refuses traversal and skipped folders', async () => {
    // The engine's own folder is its repository here: source, version control, dependencies, and a link out.
    const engine = testEngine();
    made.push(engine);
    const repo = engine.dir;
    for (const dir of ['src/app', '.git', 'node_modules/app-lib']) mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, 'src/app/app.ts'), 'export const app = 1;');
    writeFileSync(join(repo, '.git/app.config'), 'x');
    writeFileSync(join(repo, 'node_modules/app-lib/index.js'), 'x');
    symlinkSync(join(repo, '.git'), join(repo, 'src/git'));
    const outside = mkdtempSync(join(tmpdir(), 'chat-files-outside-'));
    made.push({ remove: () => rmSync(outside, { recursive: true, force: true }) });
    writeFileSync(join(outside, 'app-secret'), 'x');
    symlinkSync(join(outside, 'app-secret'), join(repo, 'src/app-out'));
    symlinkSync(repo, join(repo, 'src/app-root'));

    const exists = await rpc(engine, 'chat.files', {
      op: 'exists', paths: ['src/app/app.ts', 'src/missing.ts', '../etc/passwd', 'src/../../x', '.git/app.config', 'node_modules/app-lib/index.js', 'src/git/app.config', 'src/app',
        '/', '/src/app/app.ts', 'src/app-out', 'src/app-root', 'src/app/app.ts'],
    });
    expect(exists.files).toEqual([{ path: 'src/app/app.ts', content: null }, { path: 'src/app', content: null }]);

    expect(await rpc(engine, 'chat.files', { op: 'read', path: 'src/app/app.ts' })).toEqual({ files: [{ path: 'src/app/app.ts', content: 'export const app = 1;' }] });
    await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/../../secret' })).rejects.toThrow('No file');
    await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/git/app.config' })).rejects.toThrow('No file');
    await expect(rpc(engine, 'chat.files', { op: 'read', path: '/src/app/app.ts' })).rejects.toThrow('No file');
    await expect(rpc(engine, 'chat.files', { op: 'read', path: 'src/app-out' })).rejects.toThrow('No file');

    const found = await rpc(engine, 'chat.files', { op: 'search', query: 'APP' });
    expect(found.files.map((file) => file.path).sort()).toEqual(['src/app', 'src/app/app.ts']);
    expect(found.truncated).toBeUndefined();
    for (let n = 0; n < 201; n += 1) writeFileSync(join(repo, `hit-${n}`), '');
    const many = await rpc(engine, 'chat.files', { op: 'search', query: 'hit' });
    expect([many.files.length, many.truncated]).toEqual([200, true]);
  });
});

describe('chat-lists', () => {
describe('chat-items', () => {
const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const FROM = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d' as SessionId;
const PREVIEW = { from: FROM, capturedAt: 7, sourceMode: 'fork' } as const;
/** A whole brief whose stored payload (`{text}`) is exactly `bytes` long. */
function briefOf(bytes: number): string {
  const brief = (focus: string) => JSON.stringify({ snapshot: {}, conversation: { focus, decisions: 'd', deferredRejected: 'r', preferences: 'p', openQuestions: 'q' } });
  return brief('f'.repeat(1 + bytes - Buffer.byteLength(JSON.stringify({ text: brief('f') }))));
}

/** Writes `staged` as chat `sessionId`'s first item, as the cutover does. */
function addBrief(engine: ReturnType<typeof testEngine>, sessionId: string, { payload, blob }: ReturnType<typeof stageHandover>): number {
  const { id } = engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 'lead_handover', 1, 'lead_handover', ?, 7, 7) RETURNING id`).get(sessionId, payload) as { id: number };
  if (blob) engine.conn.prepare('INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)').run(id, blob.hash, blob.sizeBytes);
  return Number(id);
}

test('a long brief is read only through its own chat, refused when damaged, and never carried in a rolling summary', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Researcher' });
  const other = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Writer' });
  const text = briefOf(3000);
  const staged = stageHandover(engine.blobs, PREVIEW, text);
  const itemId = addBrief(engine, sessionId, staged);
  staged.release();
  expect(sweepOrphanBlobs(engine.conn, engine.blobs)).toBe(0);

  const hash = staged.blob!.hash;
  const read = vi.fn((each: string) => engine.blobs.read(each));
  const { items } = new ChatReads(engine.conn, read).transcriptPage(sessionId as SessionId, {});
  expect(items).toEqual([{ kind: 'lead_handover', id: itemId, ordinal: 1, turnId: null, at: 7, streaming: false, ...PREVIEW, textBlobHash: hash }]);
  expect(RPC_CATALOG['chat.transcript'].output.parse({ items, more: false }).items).toEqual(items);
  expect(read).not.toHaveBeenCalled();
  expect(await rpc(engine, 'chat.itemBlob', { sessionId, itemId })).toEqual({ text });
  await expect(rpc(engine, 'chat.itemBlob', { sessionId: other.sessionId, itemId })).rejects.toThrow('keeps no blob');
  expect(handoffSummary(engine.conn, read, sessionId, null)).toBe('');

  // Another kind's payload, and bytes that no longer match the hash, are both refused.
  for (const damaged of [JSON.stringify({ carriedSummary: text }), JSON.stringify({ text: briefOf(3001) })]) {
    expect(() => new ChatReads(engine.conn, () => damaged).itemBlob(sessionId as SessionId, itemId)).toThrow('damaged');
  }
});

});

describe('chat-queue', () => {
const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

/** A chat with `titles` as open question cards (in order, each its own item), the way the turn stream writes them. */
function withCards(engine: ReturnType<typeof testEngine>, sessionId: string, cards: readonly { title: string; approval?: boolean }[]): number[] {
  return cards.map(({ title, approval }, index) => Number((engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', ?3, 1, 1) RETURNING id`)
    .get(sessionId, `question:${index}`, JSON.stringify({ title, state: 'open', answer: null, ...(approval ? { questionKind: 'approval', approval: { tool: 'slice', action: 'remove', args: {}, approveLabel: 'Remove' } } : {}) })) as { id: number }).id));
}
const cardStates = (engine: ReturnType<typeof testEngine>) =>
  (engine.conn.prepare("SELECT payload_json AS p FROM items WHERE kind = 'question' ORDER BY ordinal").all() as { p: string }[])
    .map(({ p }) => { const card = JSON.parse(p) as { state: string; answeredBy?: number }; return card.answeredBy === undefined ? card.state : `${card.state}:by`; });

test('after a restart, a crashed turn is ended whatever state its chat was left in, so the chat can be retried and written to again', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  for (const state of ['needs_user', 'idle']) {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: `asked while ${state}` });
    const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
    const turnId = queue.take(sessionId) ?? 0;
    engine.conn.prepare('UPDATE sessions SET state = ? WHERE id = ?').run(state, sessionId); // an ask or a dismiss moved it off `running` mid-turn
    queue.recover();
    expect(engine.conn.prepare('SELECT state, stop_reason AS reason FROM turns WHERE id = ?').get(turnId)).toEqual({ state: 'stopped', reason: 'the engine stopped' });
  }
  expect(engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'running'").get()).toEqual({ n: 0 });
});

test('an owner answer settles only the newest open card of a title, so an approval of identical cards runs once; an older one stays open for its own click', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  withCards(engine, sessionId, [{ title: 'Remove slice?', approval: true }, { title: 'Remove slice?', approval: true }, { title: 'Other?' }]);
  const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
  const settle = (by: number) => engine.conn.transaction(() => queue.settle(sessionId, { 'Remove slice?': 'Remove' }, by));

  expect(settle(7)).toEqual(['Remove slice?']);
  expect(cardStates(engine)).toEqual(['open', 'answered:by', 'open']);
  expect(settle(7)).toEqual([]); // the same answer settled again reaches no older duplicate
  expect(cardStates(engine)).toEqual(['open', 'answered:by', 'open']);
  expect(settle(8)).toEqual(['Remove slice?']); // the next click is for the older card
  expect(cardStates(engine)).toEqual(['answered:by', 'answered:by', 'open']);
});

test('supersedeOpenQuestions and dismissOpenCards handle inline and blob-backed cards and respect approvals', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  const payloads = new ItemPayloads(conn, blobs, () => 50);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const pad = 'detail '.repeat(800); // forces storage in item_blobs
  const insertCard = (key: string, body: Record<string, unknown>, turnId: number | null = null): number => {
    const id = Number((conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', '{}', 1, 1) RETURNING id`)
      .get(sessionId, turnId, key) as { id: number }).id);
    payloads.write(id, JSON.stringify({ state: 'open', answer: null, ...body }));
    return id;
  };
  const turn1 = Number((conn.prepare("INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, 1, 'owner', 'done', 1) RETURNING id").get(sessionId) as { id: number }).id);
  const turn2 = Number((conn.prepare("INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, 2, 'owner', 'running', 2) RETURNING id").get(sessionId) as { id: number }).id);
  const inlineQ = insertCard('question:inline', { title: 'Which view?', questionKind: 'choice' }, turn1);
  const blobQ = insertCard('question:blob', { title: `Long choice? ${pad}`, questionKind: 'text' }, turn1);
  const firstMessage = conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, ?2, 'message', (SELECT max(ordinal) + 1 FROM items WHERE session_id = ?1), 'user_message', '{}', 1, 1) RETURNING id, ordinal`)
    .get(sessionId, turn2) as { id: number; ordinal: number };
  const sameTurnQ = insertCard('question:current', { title: 'Same turn?', questionKind: 'choice' }, turn2);
  const approval = insertCard('question:approval', { title: 'Remove slice?', questionKind: 'approval' }, turn1);
  expect(conn.prepare('SELECT count(*) AS held FROM item_blobs WHERE item_id = ?').get(blobQ)).toEqual({ held: 1 });
  const stateOf = (id: number) => (JSON.parse(payloads.read(id) ?? '{}') as { state: string; answer: unknown });

  expect(supersedeOpenQuestions(conn, blobs, sessionId, () => 60, firstMessage)).toEqual(['Which view?', `Long choice? ${pad}`]);
  expect(stateOf(inlineQ)).toMatchObject({ state: 'skipped', answer: null });
  expect(stateOf(blobQ)).toMatchObject({ state: 'skipped', answer: null });
  expect(stateOf(sameTurnQ)).toMatchObject({ state: 'open' });
  expect(stateOf(approval)).toMatchObject({ state: 'open' });

  expect(dismissOpenCards(conn, blobs, sessionId, () => 70)).toEqual(['Same turn?', 'Remove slice?']);
  expect(stateOf(sameTurnQ)).toMatchObject({ state: 'skipped', answer: null });
  expect(stateOf(approval)).toMatchObject({ state: 'skipped', answer: null });
});

});

describe('card-reconciler', () => {
type HostTargets = ReturnType<ConstructorParameters<typeof CardReconciler>[0]['targets']>;

const made: { conn: Conn; dir: string }[] = [];
afterEach(() => {
  for (const { conn, dir } of made.splice(0)) {
    if (conn.db.isOpen) conn.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

type Conn = ReturnType<typeof openProjectDatabase>;
const tick = (): Promise<void> => new Promise(setImmediate);

/** A project with a reconciler over it, the host targets it reads (mutable), and the items each commit announced. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-cards-'));
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  made.push({ conn, dir });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const targets: { -readonly [K in keyof HostTargets]: HostTargets[K] } = { workflows: null };
  const items: number[] = [];
  conn.onChange(({ table, entityId }) => (table === 'items' ? void items.push(Number(entityId)) : undefined));
  const cards = new CardReconciler({ conn, bus: conn, blobs, targets: () => targets, recordsDir: join(dir, 'records'), now: () => 777 });
  return { dir, conn, blobs, targets, items, cards, roadmap: new RoadmapStore(conn, () => 1) };
}

let chats = 0;
/** A chat in `state` (waiting on the owner by default). */
function chat(conn: Conn, state = 'needs_user'): string {
  const id = `00000000-0000-4000-8000-${String(++chats).padStart(12, '0')}`;
  conn.db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at)
    VALUES (?, 'Reviewer', 'claude', 'Chat', 0, ?, 1, 1)`).run(id, state);
  return id;
}

/** An open approval card in chat `sessionId` for `tool.action`; answers its item id. */
function card(conn: Conn, sessionId: string, approval: Record<string, unknown>, payload: Record<string, unknown> = {}): number {
  const ordinal = (conn.db.prepare('SELECT coalesce(max(ordinal), 0) + 1 AS n FROM items WHERE session_id = ?').get(sessionId) as { n: number }).n;
  const body = { sessionUpdate: 'question', title: 'Go?', questionKind: 'approval', state: 'open', answer: null, approval: { args: {}, approveLabel: 'Go', ...approval }, ...payload };
  return Number(conn.db.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'question', ?, 10, 10)`).run(sessionId, `question:${ordinal}`, ordinal, JSON.stringify(body)).lastInsertRowid);
}

const payload = (conn: Conn, id: number) =>
  JSON.parse((conn.db.prepare('SELECT payload_json AS p FROM items WHERE id = ?').get(id) as { p: string }).p) as { state: string; answer: string | null; releaseOutcome?: string; approval: { settledAt?: number } };
const stateOf = (conn: Conn, sessionId: string): string => (conn.db.prepare('SELECT state FROM sessions WHERE id = ?').get(sessionId) as { state: string }).state;

/** Writes `sql` and announces `table` row `id`, as a store outside chat does. */
function change(conn: Conn, table: string, id: string, sql: string): void {
  conn.transaction(() => {
    conn.db.exec(sql);
    conn.changed(table, id);
  });
}

test('each of the 7 bound approval actions settles live once its target is settled outside chat, and its chat stops waiting', async () => {
  const { conn, targets, items, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Ship', position: 1 });
  roadmap.addMilestone({ id: 'm2', title: 'Retry', position: 2 });
  roadmap.addMilestone({ id: 'm3', title: 'Drop', position: 3 });
  for (const [id, milestoneId] of [['gate', 'm1'], ['failed', 'm2'], ['planned', 'm1']] as const) roadmap.addSlice({ id, milestoneId, title: id, position: 1 });
  conn.db.exec(`UPDATE slices SET state = 'active', hold_code = 'waiting_owner', hold_message = 'gate', hold_since = 1 WHERE id = 'gate';
    UPDATE slices SET state = 'active', hold_code = 'baseline_failing', hold_message = 'red', hold_since = 1 WHERE id = 'failed';
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', 'm1', 'm1:1', 'Ship', 't', 'awaiting_gate', 5, 5);`);
  const gone = chat(conn, 'idle');
  targets.workflows = [{ id: 'w1', slug: 'fast' }];
  const cases = [
    { approval: { tool: 'milestone', action: 'release', bindings: [{ kind: 'release', id: 'm1' }], releaseId: 'r1', gate: { revision: { generation: 0 } } }, answer: 'Releasing',
      act: () => change(conn, 'releases', 'r1', "UPDATE releases SET state = 'running' WHERE id = 'r1'") },
    { approval: { tool: 'slice_run', action: 'settle', args: { sliceId: 'gate', decision: 'approve' },
      gate: { revision: { generation: 1, hold: { code: 'waiting_owner', since: 1, runId: null } } }, bindings: [{ kind: 'slice', id: 'gate' }] }, answer: 'Gate already resolved',
      act: () => change(conn, 'slices', 'gate', "UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL WHERE id = 'gate'; UPDATE slices SET hold_code = 'waiting_owner', hold_message = 'gate', hold_since = 1 WHERE id = 'gate'") },
    { approval: { tool: 'slice_run', action: 'settle', args: { milestoneId: 'm2', decision: 'switch' }, bindings: [{ kind: 'milestone', id: 'm2' }],
      retries: { slices: [{ id: 'failed', generation: 1 }], release: null } }, answer: 'Milestone failures changed',
      act: () => change(conn, 'slices', 'failed', "UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL WHERE id = 'failed'; UPDATE slices SET hold_code = 'baseline_failing', hold_message = 'red', hold_since = 1 WHERE id = 'failed'") },
    { approval: { tool: 'slice', action: 'remove', bindings: [{ kind: 'slice', id: 'planned' }] }, answer: 'Slice is no longer removable',
      act: () => change(conn, 'slices', 'planned', "UPDATE slices SET state = 'queued' WHERE id = 'planned'") },
    { approval: { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'm3' }] }, answer: 'Already removed',
      act: () => void roadmap.removeMilestone('m3', 1) },
    { approval: { tool: 'chat', action: 'delete', bindings: [{ kind: 'chat', id: gone }] }, answer: 'Already deleted',
      act: () => change(conn, 'sessions', gone, `DELETE FROM sessions WHERE id = '${gone}'`) },
    { approval: { tool: 'workflow', action: 'remove', bindings: [{ kind: 'workflow', id: 'fast' }], targetWorkflowId: 'w1' }, answer: 'Already removed',
      act: () => { targets.workflows = []; cards.note('workflow', '*'); } },
  ];
  const posted = cases.map(({ approval }) => {
    const sessionId = chat(conn);
    return { sessionId, id: card(conn, sessionId, approval) };
  });
  cards.reconcileAll();
  await tick();
  expect(posted.map(({ id }) => payload(conn, id).state)).toEqual(cases.map(() => 'open')); // every target still stands

  for (const [i, { act, answer }] of cases.entries()) {
    items.length = 0;
    act();
    await tick();
    const { id, sessionId } = posted[i]!;
    expect({ i, ...payload(conn, id), items: [...items] }).toMatchObject({ i, state: 'settled', answer, approval: { settledAt: 777 }, items: [id] });
    expect(stateOf(conn, sessionId)).toBe('idle');
  }
});

});
});
