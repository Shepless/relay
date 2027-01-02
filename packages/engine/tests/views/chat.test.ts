import { OWNER_HOLD_CODES, RPC_CATALOG, SYSTEM_HOLD_CODES, type EngineToServer, type Id, type MilestoneId, type RpcOutput, type SessionId, type SliceId, type StreamDelta } from '@relay-v3/contract';
import { ItemPayloads, migrate, openConnection, openProjectDatabase, PROJECT_MIGRATIONS, writeOnboarding } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { CAPTURED, mockRunner } from '../_helpers/acp';
import { HandoverRunner } from '../../src/acp/handover-runner';
import { SessionRecords } from '../../src/acp/records';
import { TurnStream } from '../../src/acp/stream';
import { dialectFor } from '../../src/dialects/registry';
import { waitUntil } from '../_helpers/assembled';
import { subscription } from '../_helpers/routing';
import { ChatRunner, ToolServer } from '../../src/index';
import { keepMail } from '../../src/pipeline/mail';
import { ChatQueue, queuedMessages } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { inboxSource } from '../../src/views/inbox';
import { ChatStreams } from '../../src/views/chat-stream';
import { wakeDelivery } from '../../src/views/chat-writes';
import { LEAD_CHAT, rpc, seedMigratedChat, seedPrimaryLead, testEngine } from '../_helpers/views';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const patches = (sent: EngineToServer[], subId: string) =>
  sent.flatMap((message) => (message.type === 'view.patch' && message.subId === subId ? [message] : []));
const deltas = (sent: EngineToServer[]) => sent.flatMap((message) => (message.type === 'stream.delta' ? [message] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

test('the chats view patches from project.db, and chat RPCs answer and change migrated chats', async () => {
  const engine = migrated();
  const { session, sent, answer } = engine;
  await session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });

  const summary = {
    sessionId: lead, title: 'Plan the views', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 20, unread: false, archivedAt: null, isPrimaryLead: true,
  };
  // The primary Lead chat carries its handover health; a chat that is done or has no link carries none.
  const handover = { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null, health: expect.objectContaining({ suggest: false }) as unknown };
  expect(patches(sent, 'chats')).toEqual([{ type: 'view.patch', subId: 'chats', rev: 1, view: { name: 'chats', value: { chats: [{ ...summary, handover }], folders: [], more: false } } }]);
  expect(await rpc(engine, 'chat.item', { sessionId: lead })).toEqual({ chat: { ...summary, handover }, options: { runner: 'claude' }, draftText: '', draftRevision: 0, context: null, threadUsage: expect.objectContaining({ asOfTurnId: 1, totalTurns: 1 }) });
  expect(await rpc(engine, 'chat.open', { kind: 'lead' })).toEqual({ sessionId: lead });
  const transcript = await rpc(engine, 'chat.transcript', { sessionId: lead });
  expect(transcript).not.toHaveProperty('turns');
  expect(transcript.items?.map((item) => item.kind)).toEqual(['user_message', 'reasoning', 'assistant_message']);
  expect(transcript.items?.at(-1)).toMatchObject({ text: answer }); // a message in blobs/ is read whole

  // The owner's message waits in the chat's queue, out of the transcript, and may be taken back until it is sent. A
  // page of the newest item alone reaches back to where its exchange starts.
  const queued = async (): Promise<number> => (await rpc(engine, 'chat.queue', { op: 'list', sessionId: lead })).queued[0]?.turnId ?? 0;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Add a needs view' });
  expect(await rpc(engine, 'chat.transcript', { sessionId: lead, limit: 1 })).toMatchObject({
    items: [{ ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }], more: false, hasMoreBefore: false, oldestOrdinal: 1, newestOrdinal: 3,
    queued: [{ turnId: 2, text: 'Add a needs view', attachments: [], at: 42, steer: false }],
  });
  expect(await rpc(engine, 'chat.sentHistory', {})).toEqual({ messages: ['Add a needs view', 'Plan the views'], more: false });
  expect(await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 2 })).toEqual({ text: 'Add a needs view' });
  await expect(rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 1 })).rejects.toThrow('already been sent');
  // One too large to keep inline is kept in `blobs/`, and still given back whole.
  const long = `Long ${'y'.repeat(5000)}`;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: long });
  expect(await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: await queued() })).toEqual({ text: long });

  // Stopping keeps the chat from being woken until the owner writes to it again.
  const wakeable = () => engine.conn.prepare('SELECT stopped_by_owner AS stopped FROM sessions WHERE id = ?').get(lead);
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  expect(wakeable()).toEqual({ stopped: 1 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Go on' });
  expect(wakeable()).toEqual({ stopped: 0 });
  await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: await queued() });

  await rpc(engine, 'chat.update', { set: 'title', sessionId: lead, title: 'Views' });
  // A chat under way keeps the model and effort it began on; an empty one may still change them.
  await expect(rpc(engine, 'chat.update', { set: 'option', sessionId: lead, key: 'model', value: 'opus' })).rejects.toThrow('keeps its model');
  await expect(rpc(engine, 'chat.update', { set: 'option', sessionId: lead, key: 'effort', value: 'high' })).rejects.toThrow('keeps its effort');
  expect(await rpc(engine, 'chat.item', { sessionId: lead })).toMatchObject({ options: { runner: 'claude' } });
  const { sessionId: blank } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId: blank, key: 'model', value: 'opus' });
  expect((await rpc(engine, 'chat.item', { sessionId: blank })).options).toMatchObject({ model: 'opus' });
  await rpc(engine, 'chat.end', { how: 'delete', sessionIds: [blank] });
  engine.conn.transaction(() => {
    engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);
    engine.conn.changed('sessions', lead);
  });
  await settle();
  expect(patches(sent, 'chats').at(-1)?.view).toEqual({ name: 'chats', value: { chats: [{ ...summary, title: 'Views', state: 'waiting', updatedAt: 42, handover }], folders: [], more: false } });
  expect(await rpc(engine, 'chat.inbox', { op: 'dismiss', sessionId: lead })).toEqual({});
  expect(engine.conn.prepare('SELECT state FROM sessions WHERE id = ?').get(lead)).toEqual({ state: 'idle' });

  const { sessionId: fresh } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder', prompt: 'Fix the stream' });
  const copy = await rpc(engine, 'chat.open', { kind: 'resume', sessionId: fresh, mode: 'fresh' });
  expect(copy.sessionId).not.toBe(fresh);
  expect((await rpc(engine, 'chat.item', copy)).chat).toMatchObject({ title: 'Fix the stream', role: 'Coder' });
  await rpc(engine, 'chat.end', { how: 'close', sessionId: fresh });
  expect((await rpc(engine, 'chat.list', {})).chats.map((chat) => chat.sessionId)).not.toContain(fresh);
  expect((await rpc(engine, 'chat.list', { includeDone: true })).chats).toContainEqual(
    expect.objectContaining({ sessionId: fresh, state: 'closed', done: true, updatedAt: 42 }),
  );
});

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

test('a steer, or a message promoted with Steer Now (blob-held too) and edited, reads steered once taken, folded in or as the next turn', async () => {
  const engine = testEngine();
  made.push(engine);
  const { session, sent } = engine;
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
  const turnOf = async (text: string): Promise<number> =>
    (await rpc(engine, 'chat.queue', { op: 'list', sessionId })).queued.find((q) => q.text.startsWith(text))?.turnId ?? 0;
  await session.receive({ type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'p1', sessionId } });

  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Plain' });
  const running = queue.take(sessionId) ?? 0;
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId, text: 'Steer' });
  const long = `Long ${'y'.repeat(5000)}`; // past the inline limit, so in blobs/
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: long });
  await rpc(engine, 'chat.queue', { op: 'steerNow', sessionId, turnId: await turnOf('Long') });
  await rpc(engine, 'chat.queue', { op: 'edit', sessionId, turnId: await turnOf('Steer'), text: 'Steer, edited' });
  const steers = queue.steers(sessionId);
  queue.steered(sessionId, running, steers?.turnIds ?? []); // folded into the turn in flight
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId, text: 'Next' });
  queue.take(sessionId); // run as the next turn
  await settle();

  const marks = (items: Transcript['items']) =>
    (items ?? []).flatMap((item) => (item.kind === 'user_message' ? [[item.text.slice(0, 13), 'steered' in item ? item.steered : 'none']] : []));
  const expected = [['Plain', 'none'], ['Steer, edited', true], [long.slice(0, 13), true], ['Next', true]];
  const transcript = await rpc(engine, 'chat.transcript', { sessionId });
  expect(RPC_CATALOG['chat.transcript'].output.parse(JSON.parse(JSON.stringify(transcript)))).toEqual(transcript);
  expect(marks(transcript.items)).toEqual(expected);
  const streamed = new Map(deltas(sent).flatMap(({ stream }) => (stream.name === 'chat' ? stream.chunk.items ?? [] : [])).map((item) => [item.id, item]));
  expect(marks([...streamed.values()].sort((a, b) => a.ordinal - b.ordinal))).toEqual(expected);
});

test('a turn ending stops its items streaming on every follower of its chat, and other chats\' commits send nothing', async () => {
  const engine = migrated();
  const { session, sent } = engine;
  const { sessionId: other } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  await session.receive({ type: 'stream.sub', subId: 'lead', stream: { name: 'chat', projectId: 'p1', sessionId: lead, after: 3 } });
  await session.receive({ type: 'stream.sub', subId: 'other', stream: { name: 'chat', projectId: 'p1', sessionId: other } });
  engine.conn.transaction(() => {
    engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (2, '${lead}', 2, 'user', 'running', 43);
      INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
        VALUES (10, '${lead}', 2, 'c1', 4, 'agent_message_chunk', '{"text":"Work"}', 43, 43);`);
    engine.conn.changed('items', 10);
  });
  await settle();
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  await settle();

  const streamed = deltas(sent).flatMap(({ subId, stream }) =>
    (stream.name === 'chat' ? [...stream.chunk.items ?? [], ...stream.chunk.appends ?? []].map((item) => ({ subId, id: item.id, streaming: item.streaming })) : []));
  expect(streamed).toEqual([{ subId: 'lead', id: 10, streaming: true }, { subId: 'lead', id: 10, streaming: false }]);
});

test('a commit touching only chats\' own rows reads no revised items, and one nobody follows books nothing', async () => {
  const engine = migrated();
  const { sessionId: other } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  const chatReads = new ChatReads({ prepare: (sql) => engine.conn.db.prepare(sql) }, () => '');
  let revisedReads = 0;
  const reads: ConstructorParameters<typeof ChatStreams>[1] = {
    itemsSince: (...args) => chatReads.itemsSince(...args),
    tailItems: (...args) => chatReads.tailItems(...args),
    queue: (sessionId) => chatReads.queue(sessionId),
    revisedByChat: (items, turns) => { revisedReads += 1; return chatReads.revisedByChat(items, turns); },
  };
  const sent: StreamDelta[] = [];
  const streams = new ChatStreams(engine.conn, reads, (delta) => sent.push(delta));
  made.push({ remove: () => streams.close() });
  const rename = (sessionId: string): void => engine.conn.transaction(() => {
    engine.conn.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Renamed', sessionId);
    engine.conn.changed('sessions', sessionId);
  });
  streams.subscribe('lead', { name: 'chat', projectId: 'p1', sessionId: lead, after: 3 });
  const subscribed = sent.length;

  rename(lead);
  rename(other);
  await settle();
  expect([revisedReads, sent.length]).toEqual([0, subscribed]);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Next' }); // its turn and item, then its chat
  await settle();
  expect(revisedReads).toBe(1);
  const last = sent.at(-1)?.stream;
  expect(last?.name === 'chat' ? last.chunk.queued?.map((q) => q.text) : undefined).toEqual(['Next']);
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

test('each turn\'s route, timing, tokens and context reach the transcript and every stream chunk, and the chat its latest context', async () => {
  const engine = testEngine();
  made.push(engine);
  const chat = '00000000-0000-4000-8000-000000000003' as SessionId;
  let clock = 1000;
  const now = () => clock;
  const records = new SessionRecords(engine.conn, engine.blobs, { sessionId: chat, agentName: 'Helper', runner: 'claude', model: 'opus', effort: 'high', speed: null, dispatchId: null }, now);
  await engine.session.receive({ type: 'stream.sub', subId: 'live', stream: { name: 'chat', projectId: 'p1', sessionId: chat } });
  expect((await rpc(engine, 'chat.item', { sessionId: chat })).context).toBeNull();

  const turnId = records.startTurn('owner');
  clock = 1200; // its runner started, then its prompt was sent
  new TurnStream(records, turnId, now).update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } });
  await settle();
  clock = 1500;
  const usage = dialectFor('claude').normalizeUsage(CAPTURED.claude.promptResult.usage);
  records.finishTurn(turnId, { state: 'done', stopReason: 'end_turn', usage }, { promptStartedAt: 1200, context: { used: 26830, size: 1000000 } });
  await settle();

  const meta = {
    turnId, runner: 'claude', model: 'opus', effort: 'high', state: 'done', startedAt: 1000, endedAt: 1500, activeMs: 300, waitMs: 200,
    inputTokens: 4, outputTokens: 17, cacheReadTokens: 23696, cacheWriteTokens: 29926, thoughtTokens: 0, contextUsed: 26830, contextSize: 1000000,
    telemetryQuality: 'full', replacedKind: null, supersedesTurnId: null,
  };
  expect((await rpc(engine, 'chat.transcript', { sessionId: chat })).turnMeta).toEqual([meta]);
  const streamed = deltas(engine.sent).flatMap(({ stream }) => (stream.name === 'chat' ? [stream.chunk.turnMeta] : []));
  expect(streamed).toEqual([undefined, [{ ...meta, state: 'running', endedAt: null, activeMs: 0, waitMs: 0, inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, contextUsed: null, contextSize: null, telemetryQuality: null }], [meta]]);
  expect((await rpc(engine, 'chat.item', { sessionId: chat })).context).toEqual({ used: 26830, size: 1000000, quality: 'full' });
});

test('a chat page reads one bounded seek whatever the chat holds, its turns\' meta by key, and the revised items by rowid', async () => {
  const conn = openProjectDatabase(':memory:', () => 1);
  const chat = 'review' as SessionId;
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', 'idle', 1, 1)").run(chat);
  const turn = conn.db.prepare(`INSERT INTO turns (id, session_id, ordinal, source, state, context_used, context_size, created_at)
    VALUES (?, '${chat}', ?, 'owner', 'done', ?, 1000, 1)`);
  for (let n = 1; n <= 1000; n += 1) turn.run(n, n, n === 1 ? 10 : null);
  const insert = conn.db.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, '${chat}', ?, ?, ?, 'assistant_message', '{"text":"x"}', 1, 1)`);
  for (let n = 1; n <= 2000; n += 1) insert.run(n, Math.ceil(n / 2), `k${n}`, n);
  const allowScans = { json_each: 'walks only the revised ids' };
  const reads = (db: typeof conn.db) => new ChatReads({ prepare: (sql) => db.prepare(sql) }, () => '');

  const first = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => reads(db).itemsSince(chat, 0, [], 50));
  const revised = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => reads(db).itemsSince(chat, 1000, [7, 1500], 50));
  // the chat, its handover links, its context, its usage by model
  const item = await withinBudget(conn.db, { maxQueries: 4, allowScans: { json_each: 'the one chat named' } }, (db) => reads(db).item(chat));
  const byChat = await withinBudget(conn.db, { maxQueries: 1, allowScans }, (db) => reads(db).revisedByChat([7], [5000]));

  expect(first.items?.map((item) => item.ordinal)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(first.more).toBe(true);
  expect(first.turnMeta?.map((meta) => meta.turnId)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
  expect(item.context).toEqual({ used: 10, size: 1000, quality: 'partial' });
  expect(revised.items?.map((item) => item.ordinal)).toEqual([7, ...Array.from({ length: 49 }, (_, i) => 1001 + i)]);
  expect(byChat).toEqual(new Map([[chat, [7]]]));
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

test('the Inbox lists every slice held for the owner, a gate wait among them, never a system hold or a stop', () => {
  const conn = openProjectDatabase(':memory:', () => 1);
  const codes = [...OWNER_HOLD_CODES, ...SYSTEM_HOLD_CODES, 'stopped'];
  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'Holds', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('free', 'm1', 'Running', 0, 'active', 1, 1);`);
  const held = conn.db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, hold_code, hold_message, hold_since, created_at, updated_at)
    VALUES (?, 'm1', ?, ?, 'active', ?, 'why', 1, 1, ?)`);
  codes.forEach((code, i) => held.run(code, code, i + 1, code, i + 1));

  const { items } = inboxSource(conn, () => 1000).load();

  expect(items.map((item) => item.entityId).sort()).toEqual([...OWNER_HOLD_CODES].sort());
});

test('a chat\'s queue reads in one indexed query, steer first, however many turns the chat finished', async () => {
  const conn = openProjectDatabase(':memory:', () => 1);
  seedPrimaryLead(conn, lead, { state: 'running' });
  const turn = conn.db.prepare(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, '${lead}', ?, ?, ?, 1)`);
  for (let n = 1; n <= 2000; n += 1) turn.run(n, n, 'owner', 'completed');
  turn.run(2001, 2001, 'owner', 'running');
  turn.run(2002, 2002, 'owner', 'queued');
  turn.run(2003, 2003, 'steer', 'queued');
  const item = conn.db.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('${lead}', ?, ?, ?, 'user_message', ?, 1, 1)`);
  item.run(2002, 'q1', 1, JSON.stringify({ text: 'then the needs view' }));
  item.run(2003, 'q2', 2, JSON.stringify({ text: 'stop, fix the build' }));

  const queue = await withinBudget(conn.db, { maxQueries: 1 }, (db) => queuedMessages(db, () => '', lead));

  expect(queue.map(({ turnId, text, steer }) => ({ turnId, text, steer }))).toEqual([
    { turnId: 2003, text: 'stop, fix the build', steer: true },
    { turnId: 2002, text: 'then the needs view', steer: false },
  ]);
  const plan = conn.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM turns WHERE session_id = ? AND state = 'queued'`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join()).toMatch(/INDEX turns_active\b/);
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

test('closing a chat reopens an unclaimed approval and drops its queued answer', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  const card = { title: 'Remove slice?', questionKind: 'approval', state: 'open', answer: null };
  engine.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 'question:remove', 1, 'question', ?, 1, 1)`).run(sessionId, JSON.stringify(card));
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { [card.title]: 'Remove' } });
  const transcript = async () => (await rpc(engine, 'chat.transcript', { sessionId })).items;
  expect(await transcript()).toMatchObject([{ state: 'answered', answer: 'Remove' }]);
  await rpc(engine, 'chat.end', { how: 'close', sessionId });
  expect(await transcript()).toMatchObject([card]);
  expect(engine.conn.prepare("SELECT id FROM turns WHERE session_id = ? AND source = 'answer'").get(sessionId)).toBeUndefined();
});

test('mentions are kept beside the message text through send, queue edit and Edit, and give the agent their canonical ids', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const { conn } = engine;
  const milestone = { kind: 'milestone', milestoneId: '00000000-0000-4000-8003-000000000036' as MilestoneId, code: 'M36', title: 'Chat mentions' } as const;
  const slice = { kind: 'slice', sliceId: '00000000-0000-4000-8001-000000000007' as SliceId, milestoneId: milestone.milestoneId, code: 'M36/07', title: 'Backend' } as const;
  const prompt = (turnId: number): string => new ChatQueue(conn, engine.blobs, Date.now).prompt(turnId);
  const milestoneLine = '- Milestone M36 "Chat mentions" (milestoneId: 00000000-0000-4000-8003-000000000036)';
  const sliceLine = '- Slice M36/07 "Backend" (sliceId: 00000000-0000-4000-8001-000000000007, milestoneId: 00000000-0000-4000-8003-000000000036)';

  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Build @M36/07', mentions: [milestone, slice] });
  const [queued] = (await rpc(engine, 'chat.queue', { op: 'list', sessionId })).queued;
  expect(queued).toMatchObject({ text: 'Build @M36/07', mentions: [milestone, slice] });
  // A queue edit naming no mentions keeps them; the transcript's message carries them and its search text stays the owner's.
  await rpc(engine, 'chat.queue', { op: 'edit', sessionId, turnId: queued?.turnId ?? 0, text: 'Build @M36/07 now' });
  expect(prompt(queued?.turnId ?? 0)).toBe(`Build @M36/07 now\n\nReferenced roadmap items:\n${milestoneLine}\n${sliceLine}`);
  conn.prepare("UPDATE turns SET state = 'done' WHERE session_id = ?").run(sessionId);
  const [said] = (await rpc(engine, 'chat.transcript', { sessionId })).items ?? [];
  expect(said).toMatchObject({ kind: 'user_message', text: 'Build @M36/07 now', mentions: [milestone, slice] });
  expect(conn.prepare('SELECT body FROM items_fts WHERE session_id = ?').all(sessionId)).toEqual([{ body: 'Build @M36/07 now' }]);

  const edited = await rpc(engine, 'chat.edit', { sessionId, turnId: queued?.turnId ?? 0, text: 'Only the milestone', mentions: [milestone] });
  expect(prompt(edited.turnId)).toBe(`Only the milestone\n\nReferenced roadmap items:\n${milestoneLine}`);
});

test('a draft is kept quietly until the owner sends, and sent history reads one chat in one indexed query', async () => {
  const engine = migrated();
  const { session, sent, conn } = engine;
  await session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });
  await rpc(engine, 'chat.update', { set: 'draft', sessionId: lead, text: 'half-typed' });
  await settle();
  expect(patches(sent, 'chats')).toHaveLength(1); // no rebroadcast, and the chat keeps its place
  expect(await rpc(engine, 'chat.item', { sessionId: lead })).toMatchObject({ draftText: 'half-typed', chat: { updatedAt: 20 } });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Add a needs view' });
  expect((await rpc(engine, 'chat.item', { sessionId: lead })).draftText).toBe('');

  const { sessionId: other } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder', prompt: 'Fix the stream' });
  const reads = (db: typeof conn.db) => new ChatReads({ prepare: (sql) => db.prepare(sql) }, () => '');
  const mine = await withinBudget(conn.db, { maxQueries: 1 }, (db) => reads(db).sent({ sessionId: lead }));
  expect(mine).toEqual({ messages: ['Add a needs view', 'Plan the views'], more: false });
  expect((await rpc(engine, 'chat.sentHistory', { sessionId: other })).messages).toEqual(['Fix the stream']);
  const plan = conn.db.prepare(`EXPLAIN QUERY PLAN SELECT i.id FROM items AS i WHERE i.session_id = ? AND i.kind = 'user_message' AND i.hidden = 0
    ORDER BY i.id DESC LIMIT 1`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join()).toMatch(/items_chat_user_messages/);
});

test('chat search finds inline and blob-held messages newest first, the migrated ones once the engine has opened', async () => {
  const first = migrated(); // its answer is in blobs/, written by SQL as the migrator does: not yet searchable
  first.conn.prepare('UPDATE project_settings SET fts_blobs_backfilled = 0 WHERE id = 1').run();
  await first.session.drain();
  const engine = testEngine({}, undefined, undefined, undefined, first.dir);
  made.push(engine);
  const long = `Needs view ${'w '.repeat(3000)}`; // past the inline limit, so in blobs/
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the needs view' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: long });
  const { sessionId: other } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder', prompt: 'the plan elsewhere' });
  engine.conn.prepare("UPDATE turns SET state = 'done'").run(); // as if all were sent and answered
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'plan the needs view again' }); // still queued: unsent, so not found

  const found = await rpc(engine, 'chat.search', { sessionId: lead, query: 'plan' });
  expect(found.total).toBe(2);
  expect(found.matches.map(({ itemId, kind }) => ({ itemId, kind }))).toEqual([{ itemId: 4, kind: 'user_message' }, { itemId: 3, kind: 'assistant_message' }]);
  expect((await rpc(engine, 'chat.search', { sessionId: lead, query: 'needs vie' })).matches.map((match) => match.itemId)).toEqual([5, 4]);
  expect((await rpc(engine, 'chat.search', { sessionId: other, query: 'plan' })).total).toBe(1);
  expect(await rpc(engine, 'chat.search', { sessionId: lead, query: '"*' })).toEqual({ matches: [], total: 0 });
});

/** Lead already offered to draft this project's modules, so its turns neither scan the repository nor add that question. */
function alreadyInvited(conn: ReturnType<typeof testEngine>['conn']): void {
  const state = { legacyChoice: null, startOnboarding: false, dismissedAt: null, completedAt: null, ownersInvitedItemId: 0 };
  conn.transaction(() => writeOnboarding(conn, { state }));
}

test('a Lead reply or question marks its chat unread and is told once, stamped urgent for a question, reminder or report; reading moves forward only', async () => {
  const replies: Record<string, unknown>[][] = [
    [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Here is the plan.' } }],
    [{ sessionUpdate: 'question', title: 'Which view first?', options: [{ id: 'a', label: 'Needs' }] },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tell me.' } }],
  ];
  const said = (text: string) => [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }];
  let stopReason = 'end_turn';
  let runner: ChatRunner | undefined;
  const spawn = (): ReturnType<typeof mockRunner>['child'] => {
    const mock = mockRunner(7000, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
        if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        for (const update of replies.shift() ?? []) mock.peer.notify('session/update', { sessionId: 'thread-1', update });
        return { stopReason };
      },
    });
    return mock.child;
  };
  const engine = testEngine({}, undefined, (conn, blobs) => (runner = new ChatRunner({
    conn, blobs, spawn, cwd: '/project', now: () => 42, subscriptions: () => null,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  })));
  made.push(engine);
  alreadyInvited(engine.conn);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.update', { set: 'option', sessionId, key: 'model', value: 'opus' });
  const ended = () => (engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'done'").get() as { n: number }).n;
  const unread = async () => (await rpc(engine, 'chat.item', { sessionId })).chat.unread;
  const answered = async (count: number) => {
    for (let round = 0; round < 200 && ended() < count; round += 1) await settle();
  };

  const stamped = () => engine.conn.prepare('SELECT last_urgent_ordinal AS urgent, last_reply_preview AS preview FROM sessions WHERE id = ?').get(sessionId);
  expect(await unread()).toBe(false);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Plan it' });
  await answered(1);
  expect(await unread()).toBe(true);
  expect(stamped()).toEqual({ urgent: 0, preview: 'Here is the plan.' });
  await rpc(engine, 'chat.update', { set: 'read', sessionId });
  expect(await unread()).toBe(false);

  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Go on' });
  await answered(2);
  expect(stamped()).toEqual({ urgent: 7, preview: 'Which view first?' });
  // A read receipt from before the question arrived cannot hide it; a later one clears it, and an older one never undoes that.
  await rpc(engine, 'chat.update', { set: 'read', sessionId, upToOrdinal: 3 });
  expect(await unread()).toBe(true);
  await rpc(engine, 'chat.update', { set: 'read', sessionId, upToOrdinal: 7 });
  await rpc(engine, 'chat.update', { set: 'read', sessionId, upToOrdinal: 1 });
  expect(await unread()).toBe(false);

  const wake = wakeDelivery(engine.conn, new ChatQueue(engine.conn, engine.blobs, () => 42), runner!);
  let occurrence = 0;
  const woken = (kind: 'reminder' | 'report', text: string) => {
    replies.push(said(text));
    const id = engine.conn.transaction(() => keepMail(engine.conn, {
      route: kind === 'reminder' ? 'reminder' : 'quick', eventKey: (++occurrence).toString(16).padStart(64, '0'),
      to: sessionId, body: 'news', at: 42,
    }));
    return wake(sessionId, 'news', [id!]);
  };
  const newest = () => (engine.conn.prepare('SELECT max(ordinal) AS at FROM items WHERE session_id = ?').get(sessionId) as { at: number }).at;

  await woken('reminder', '**Stand-up** time.\n```bash\nnpm test\nnpm run x\n```\nBring `your\nnotes`.\n\n```chart\n{"type":"bar"}');
  const reminded = newest();
  expect(stamped()).toEqual({ urgent: reminded, preview: 'Stand-up time. Bring your notes.' });
  replies.push([...said('All quiet.'), { sessionUpdate: 'session_info_update', title: 'Stand-up' }]);
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Anything else?' });
  await answered(4);
  expect(stamped()).toEqual({ urgent: reminded, preview: 'All quiet.' });
  // The turn ended on an update the chat never shows: reading up to the last item it does show still clears the reply.
  const { items = [] } = await rpc(engine, 'chat.transcript', { sessionId });
  const lastShown = items.at(-1)!.ordinal;
  expect(newest()).toBe(lastShown + 1);
  expect(await unread()).toBe(true);
  await rpc(engine, 'chat.update', { set: 'read', sessionId, upToOrdinal: lastShown });
  expect(await unread()).toBe(false);
  await woken('report', 'The build finished.');
  const reported = newest();
  expect(stamped()).toEqual({ urgent: reported, preview: 'The build finished.' });
  stopReason = 'cancelled';
  await woken('report', 'Half a');
  expect(stamped()).toEqual({ urgent: reported, preview: 'The build finished.' });
});

test('reading a chat from the Inbox moves only as far as what was viewed', async () => {
  const engine = testEngine();
  made.push(engine);
  // the Inbox lists a chat only for a reminder that came due
  engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, title, is_primary_lead, state, created_at, updated_at, last_notify_ordinal, last_urgent_ordinal)
    VALUES ('${LEAD_CHAT}', 'Lead', 'claude', 'Plan', 1, 'idle', 1, 1, 4, 4);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (1, '${LEAD_CHAT}', 1, 'system', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('${LEAD_CHAT}', 1, 'r', 4, 'assistant_message', '{"text":"a"}', 1, 1);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, wake_turn_id) VALUES ('${LEAD_CHAT}', 'reminder', 'b', 1, 1)`);
  const cursor = () => (engine.conn.prepare('SELECT last_read_ordinal AS at FROM sessions').get() as { at: number }).at;
  const markRead = (upToOrdinal?: number) => rpc(engine, 'chat.inbox', { op: 'markRead', kind: 'chat', entityId: LEAD_CHAT, occurrence: '4', ...(upToOrdinal === undefined ? {} : { upToOrdinal }) });
  await markRead(3); // the reply at 4 had not reached the screen
  expect(cursor()).toBe(3);
  await markRead();
  expect(cursor()).toBe(4);
  await rpc(engine, 'chat.update', { set: 'read', sessionId: lead, upToOrdinal: 9 }); // a later reply may still take these positions
  expect(cursor()).toBe(4);
});

test('a steer the owner sent can be retried or edited like any message they asked', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'steer', sessionId, text: 'Switch plans' });
  engine.conn.prepare("UPDATE turns SET state = 'done' WHERE session_id = ?").run(sessionId);
  const steer = (engine.conn.prepare('SELECT id FROM turns WHERE session_id = ?').get(sessionId) as { id: number }).id;

  const retried = await rpc(engine, 'chat.retry', { sessionId, turnId: steer });
  expect(engine.conn.prepare('SELECT source, supersedes_turn_id AS supersedes FROM turns WHERE id = ?').get(retried.turnId)).toEqual({ source: 'retry', supersedes: steer });
});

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

test('Ask Lead creates the primary chat on first use and appends later questions to it in order', async () => {
  const engine = testEngine();
  made.push(engine);
  engine.conn.db.exec("CREATE TEMP TRIGGER fail_prompt BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT, 'prompt failed'); END");
  const ask = () => rpc(engine, 'chat.open', { kind: 'askLead', topic: 'Build failure' });
  await expect(ask()).rejects.toThrow('prompt failed');
  engine.conn.db.exec('DROP TRIGGER fail_prompt');
  const leads = () => engine.conn.prepare('SELECT id, is_primary_lead FROM sessions').all();
  expect(leads()).toEqual([]);

  const { sessionId } = await ask();
  expect(await rpc(engine, 'chat.open', { kind: 'lead' })).toEqual({ sessionId });
  for (const agent of ['Lead', 'lead', '  LeAd  ']) {
    await expect(rpc(engine, 'chat.open', { kind: 'agent', agent, prompt: 'New chat' })).rejects.toThrow('primary Lead');
  }
  await expect(rpc(engine, 'chat.open', { kind: 'resume', mode: 'fresh', sessionId })).rejects.toThrow('primary Lead');
  expect(leads()).toEqual([{ id: sessionId, is_primary_lead: 1 }]);

  const milestoneId = '00000000-0000-4000-8003-000000000036' as MilestoneId;
  expect(await rpc(engine, 'chat.open', { kind: 'askLead', topic: 'Release', milestoneId, note: 'Plan the work.' })).toEqual({ sessionId });
  expect(leads()).toHaveLength(1);
  const { queued } = await rpc(engine, 'chat.queue', { op: 'list', sessionId });
  expect(queued.map((message) => message.text)).toEqual(['About Build failure.', `About Release (milestone ${milestoneId}).\n\nPlan the work.`]);
});

test('a chat with no title takes the first non-empty line of its first message, cut to 120 characters, once; the primary Lead chat keeps its name', async () => {
  const engine = testEngine();
  made.push(engine);
  const title = (id: string) => (engine.conn.prepare('SELECT title FROM sessions WHERE id = ?').get(id) as { title: string }).title;
  const { sessionId: coder } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  expect(title(coder)).toBe('');
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: coder, text: `\n   \n  ${'Fix the stream '.repeat(20)}\nsecond line` });
  expect(title(coder)).toBe(`${'Fix the stream '.repeat(20).trim()}`.slice(0, 120));
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: coder, text: 'Another message' });
  expect(title(coder)).toHaveLength(120); // set once

  const { sessionId: lead } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Plan the views' });
  expect(title(lead)).toBe('');
});

test('archiving hides a chat from the list through the archive indexes, never the Lead chat nor one replying; titles are trimmed', async () => {
  const engine = migrated();
  const { conn } = engine;
  const { sessionId: coder } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  const setState = (state: string) => conn.prepare('UPDATE sessions SET state = ? WHERE id = ?').run(state, coder);
  const waiting = () => conn.prepare("SELECT id FROM sessions WHERE state = 'needs_user' AND ended_at IS NULL AND archived_at IS NULL").all();

  await rpc(engine, 'chat.update', { set: 'title', sessionId: coder, title: `  ${'Fix it '.repeat(30)}  ` });
  expect((await rpc(engine, 'chat.item', { sessionId: coder })).chat.title).toBe('Fix it '.repeat(30).trim().slice(0, 120));
  await expect(rpc(engine, 'chat.update', { set: 'title', sessionId: coder, title: '   ' })).rejects.toThrow('cannot be blank');

  await expect(rpc(engine, 'chat.update', { set: 'archived', sessionId: lead, archived: true })).rejects.toThrow('Lead chat cannot be archived');
  setState('running');
  await expect(rpc(engine, 'chat.update', { set: 'archived', sessionId: coder, archived: true })).rejects.toThrow('finished replying');
  setState('needs_user');
  await rpc(engine, 'chat.update', { set: 'archived', sessionId: coder, archived: true });

  const ids = async (archived?: 'active' | 'only' | 'all') => (await rpc(engine, 'chat.list', archived ? { archived } : {})).chats.map((chat) => chat.sessionId);
  expect(await ids()).toEqual([lead]);
  expect(await ids('all')).toEqual([coder, lead]);
  expect((await rpc(engine, 'chat.list', { archived: 'only' })).chats).toMatchObject([{ sessionId: coder, archivedAt: 42, isPrimaryLead: false }]);
  expect(waiting()).toEqual([]);

  // Each list seeks only its own rows: the open unarchived ones, or the archived ones newest archived first.
  const seen: string[] = [];
  const reads = new ChatReads({ prepare: (sql) => (seen.push(sql), conn.prepare(sql)) }, () => '');
  for (const archived of ['active', 'only'] as const) {
    seen.length = 0;
    reads.list({ archived });
    const plan = conn.db.prepare(`EXPLAIN QUERY PLAN ${seen[0] ?? ''}`).all(0).map((row) => String(row.detail));
    // A walk of the partial index (which holds only the rows listed) in order, stopping at the page's limit.
    // The pairing check is a primary-key probe per listed row, never a scan of `worktree_sessions`.
    expect(plan).toEqual([
      expect.stringMatching(new RegExp(`^(SCAN|SEARCH) sessions USING INDEX sessions_top_${archived === 'only' ? 'archived' : 'active'}\\b`)),
      'CORRELATED SCALAR SUBQUERY 1',
      expect.stringMatching(/^SEARCH w USING COVERING INDEX sqlite_autoindex_worktree_sessions_1 \(session_id=\?\)/),
    ]);
  }

  await rpc(engine, 'chat.update', { set: 'archived', sessionId: coder, archived: false });
  expect(await ids()).toEqual([coder, lead]); // back in its old place: archiving never touched its update time
  expect(waiting()).toEqual([{ id: coder }]);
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

const [FIRST_TRY, SECOND_TRY] = ['00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000f2'] as Id<'request'>[] as [Id<'request'>, Id<'request'>];
const BRIEF = JSON.stringify({ focus: 'Ship it', decisions: 'SQLite', deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' });

/** A real `HandoverRunner` whose brief writer answers once `gate` lets it. */
function handingOver(gate: { wait: Promise<void> }): NonNullable<Parameters<typeof testEngine>[6]> {
  return (conn, blobs, recordsDir) => new HandoverRunner({
    conn, blobs, recordsDir,
    fork: {
      cwd: recordsDir, subscriptions: () => [subscription('claude', 0)],
      spawn: () => {
        const runner = mockRunner(0, {
          notification: () => undefined,
          request: async (method) => {
            if (method === 'initialize') return { agentCapabilities: { loadSession: true } };
            if (method === 'session/new') return { sessionId: 'brief', configOptions: [{ id: 'model', category: 'model' }] };
            if (method !== 'session/prompt') return {};
            await gate.wait;
            runner.peer.notify('session/update', { sessionId: 'brief', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: BRIEF } } });
            return { stopReason: 'end_turn' };
          },
        });
        return runner.child;
      },
    },
    chat: { busy: () => false, dispose: () => Promise.resolve() },
    wakes: { isDelivering: () => false, notify: () => undefined },
    tools: { fence: () => () => undefined, revokeSession: () => undefined },
  });
}

test('chat.update starts, cancels and snoozes a handover and guards draft saves, the views following each step but no streamed text', async () => {
  const gate = { wait: new Promise<void>(() => undefined) };
  const engine = testEngine({}, undefined, undefined, undefined, undefined, undefined, handingOver(gate));
  made.push(engine);
  const { session, sent, conn } = engine;
  seedMigratedChat(conn, engine.blobs, 'Done.');
  conn.db.exec("UPDATE sessions SET model_id = 'opus'; INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'M', 1, 1, 1)");
  await session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });
  const item = () => rpc(engine, 'chat.item', { sessionId: lead });

  const draft = (text: string, expectedRevision: number) => rpc(engine, 'chat.update', { set: 'draft', sessionId: lead, text, expectedRevision });
  expect(await draft('unsent', 0)).toEqual({ ok: true, draftRevision: 1 });
  await expect(draft('stale', 0)).rejects.toThrow('message box changed');
  expect(await item()).toMatchObject({ draftText: 'unsent', draftRevision: 1 });

  await rpc(engine, 'chat.update', { set: 'handoverSuggestion', sessionId: lead, choice: 'not_now' });
  expect((await item()).chat.handover?.health?.freshAfter).toBe(42 + 24 * 60 * 60 * 1000);

  // What the health reads patches the view; an item revised, as streamed text is, does not.
  await settle();
  const before = patches(sent, 'chats').length;
  conn.transaction(() => conn.changed('items', 3));
  await settle();
  expect(patches(sent, 'chats')).toHaveLength(before);
  conn.transaction(() => {
    conn.db.exec(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, state, created_at, updated_at)
      VALUES ('s1', 'm1', 'S', 1, 'feature', 'queued', 1, 1)`);
    conn.changed('slices', 's1');
  });
  await settle();
  expect(patches(sent, 'chats').at(-1)?.view).toMatchObject({ value: { chats: [{ handover: { health: { quietProject: false } } }] } });

  const start = (requestId: Id<'request'>, previousRequestId: Id<'request'> | null) =>
    rpc(engine, 'chat.update', { set: 'handoverStart', sessionId: lead, requestId, previousRequestId, draftRevision: 1 });
  const cancel = () => rpc(engine, 'chat.update', { set: 'handoverCancel', sessionId: lead, requestId: FIRST_TRY });
  await start(FIRST_TRY, null);
  expect((await item()).chat.handover).toMatchObject({ phase: 'preparing', requestId: FIRST_TRY });
  await expect(draft('more', 1)).rejects.toThrow('being handed over');
  await cancel();
  expect((await item()).chat.handover).toMatchObject({ phase: 'cancelled', reason: 'cancelled' });
  await expect(cancel()).rejects.toThrow('already ended');

  gate.wait = Promise.resolve();
  await start(SECOND_TRY, FIRST_TRY);
  await waitUntil(() => conn.db.prepare("SELECT 1 FROM lead_handover WHERE phase = 'committed'").get() !== undefined);
  const source = (await item()).chat;
  const successorId = source.handover?.successorId as SessionId;
  expect(source.handover).toMatchObject({ phase: 'committed', sourceMode: 'transcript' });
  expect(source.handover).not.toHaveProperty('health');
  const successor = await rpc(engine, 'chat.item', { sessionId: successorId });
  expect(successor).toMatchObject({ draftText: 'unsent', chat: { handover: { phase: 'idle', incoming: { from: lead, sourceMode: 'transcript' }, health: {} } } });
  await settle();
  expect(patches(sent, 'chats').at(-1)?.view).toMatchObject({ value: { chats: [{ sessionId: successorId, handover: { incoming: { from: lead } } }] } });
});

/** A Lead chat asking one question, its card the only thing in the Inbox, with the live `inbox` view subscribed. */
async function inboxQuestion() {
  const engine = testEngine();
  made.push(engine);
  seedPrimaryLead(engine.conn, lead, { title: 'Plan', state: 'needs_user' });
  engine.conn.db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (1, '${LEAD_CHAT}', 'q1', 1, 'question', '{"title":"Ship it?","state":"open"}', 1, 10)`);
  await engine.session.receive({ type: 'view.sub', subId: 'inbox', view: { name: 'inbox', projectId: 'p1' } });
  /** What the live view last showed. */
  const listed = async () => {
    await settle();
    const view = patches(engine.sent, 'inbox').at(-1)?.view;
    return view?.name === 'inbox' ? view.value.items : [];
  };
  const stored = () => engine.conn.prepare('SELECT occurrence, read_at AS readAt, snoozed_until AS until, archived_at AS done FROM inbox_state').all();
  const card = { kind: 'question', entityId: '1' };
  const act = (op: 'markRead' | 'unsnooze' | 'archive' | 'unarchive', occurrence = '10:1') => rpc(engine, 'chat.inbox', { op, ...card, occurrence });
  const unread = (occurrence = '10:1') => rpc(engine, 'chat.inbox', { op: 'markRead', ...card, occurrence, read: false });
  const snooze = (until: number, occurrence = '10:1') => rpc(engine, 'chat.inbox', { op: 'snooze', ...card, occurrence, until });
  return { engine, listed, stored, act, unread, snooze };
}

test('an Inbox item is marked read and snoozed and each taken back, live, without answering its card', async () => {
  const { engine, listed, stored, act, unread, snooze } = await inboxQuestion();
  await act('markRead');
  expect(await listed()).toMatchObject([{ readAt: 42 }]);
  await snooze(1000);
  expect([await listed(), stored()]).toEqual([[], [{ occurrence: '10:1', readAt: 42, until: 1000, done: null }]]);
  await act('unsnooze');
  expect(await listed()).toMatchObject([{ readAt: 42 }]);
  await expect(act('archive')).rejects.toThrow('cannot be marked done');
  await unread();
  expect([await listed(), stored()]).toMatchObject([[{ readAt: null }], [{ readAt: null }]]);
  expect(engine.conn.prepare('SELECT payload_json AS payload, updated_at AS at FROM items').get()).toEqual({ payload: '{"title":"Ship it?","state":"open"}', at: 10 });
});

test('marking an Inbox item never reads other cards, so an unreadable card elsewhere cannot fail it', async () => {
  const { engine, stored, act, snooze } = await inboxQuestion();
  engine.conn.db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (2, '${LEAD_CHAT}', 'q2', 2, 'question', 1, 5);
    INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (2, '${'a'.repeat(64)}', 9000)`);
  const blobReads = vi.spyOn(engine.blobs, 'read');
  const prepare = vi.spyOn(engine.conn, 'prepare');
  expect([await act('markRead'), await snooze(1000), await act('unsnooze')]).toEqual(Array(3).fill({}));
  expect(stored()).toHaveLength(1);
  expect(blobReads).not.toHaveBeenCalled();
  expect(prepare.mock.calls.filter(([sql]) => sql.includes("'chat:' || sessions.id"))).toEqual([]);
});

test('an outdated occurrence or an unbounded snooze is refused, and a settled or reopened card forgets its snooze and Done', async () => {
  const { engine, listed, stored, act, unread, snooze } = await inboxQuestion();
  await expect(act('archive', '9:1')).rejects.toThrow('has changed');
  await expect(unread('9:1')).rejects.toThrow('has changed');
  await expect(snooze(42)).rejects.toThrow('in the future');
  const furthest = 42 + 366 * 24 * 60 * 60 * 1000;
  for (const until of [furthest + 1, 1e18]) await expect(snooze(until)).rejects.toThrow('within the next year');
  expect(stored()).toEqual([]);
  await snooze(furthest);
  expect(stored()).toMatchObject([{ until: furthest }]);

  const payloads = new ItemPayloads(engine.conn, engine.blobs, () => 20);
  await snooze(1000);
  payloads.write(1, '{"title":"Ship it?","state":"answered"}');
  expect(stored()).toEqual([]);
  await expect(act('unarchive')).rejects.toThrow('has changed');

  // Reopened at the very time it was first asked: still another occurrence, so an action on the first cannot reach it.
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, archived_at) VALUES ('question', '1', '10:1', 5)");
  new ItemPayloads(engine.conn, engine.blobs, () => 10).write(1, '{"title":"Ship it?","state":"open"}');
  expect([stored(), await listed()]).toMatchObject([[], [{ occurrence: '10:3' }]]);
  await expect(act('archive')).rejects.toThrow('has changed');
  await expect(snooze(1000)).rejects.toThrow('has changed');
  expect(stored()).toEqual([]);

  // State left by an earlier occurrence is reset whole by the next write, never carried into it.
  engine.conn.db.exec("INSERT INTO inbox_state (kind, entity_id, occurrence, read_at, archived_at) VALUES ('question', '1', '9:1', 1, 2)");
  await snooze(1000, '10:3');
  expect(stored()).toEqual([{ occurrence: '10:3', readAt: null, until: 1000, done: null }]);
  payloads.write(1, '{"title":"Ship today?"}');
  payloads.write(1, '{"title":"Confirm release","questionKind":"approval","state":"open"}');
  expect(engine.conn.prepare('SELECT kind, occurrence FROM domain_events WHERE subject = ? ORDER BY sequence').all(lead)).toEqual([
    { kind: 'lead.question_open', occurrence: 'q1:3' },
    { kind: 'lead.question_open', occurrence: 'q1:4' },
    { kind: 'lead.approval_open', occurrence: 'q1:5' },
  ]);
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

describe('a 10,000-item chat', () => {
  const SESSION = 'chat-10k';
  const ITEMS = 10_000;
  type Transcript = RpcOutput<'chat.transcript'>;

  /** A chat of 10,000 items in 3,334 exchanges (owner message, reasoning, answer), each row counted as it is read. */
  function tenThousandItemChat() {
    const conn = openProjectDatabase(':memory:', () => 1);
    seedPrimaryLead(conn, SESSION);
    const turn = conn.db.prepare(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, '${SESSION}', ?, 'owner', 'done', 1)`);
    const item = conn.db.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES ('${SESSION}', ?, ?, ?, ?, '{"text":"x"}', 1, 1)`);
    const KINDS = ['user_message', 'reasoning', 'assistant_message'];
    conn.transaction(() => {
      for (let n = 1; n <= Math.ceil(ITEMS / 3); n += 1) turn.run(n, n);
      for (let n = 1; n <= ITEMS; n += 1) item.run(Math.ceil(n / 3), `k${n}`, n, KINDS[(n - 1) % 3] ?? '');
    });
    return conn;
  }

  /** The fastest of 5 warm runs of `work`, after 1 warm-up: one scheduler preemption cannot fail a latency budget. */
  function warmMs(work: () => unknown): number {
    work();
    return Math.min(...Array.from({ length: 5 }, () => {
      const started = performance.now();
      work();
      return performance.now() - started;
    }));
  }

  const ordinals = (page: Transcript): number[] => page.items?.map((shown) => shown.ordinal) ?? [];
  const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  // Any SCAN of `items` fails the budget; `json_each` walks only the page's own turn ids.
  const allowScans = { json_each: 'walks only the page\'s turn ids' };

  test('a 10,000-item chat opens tail-first in <= 10 ms, pages older in <= 5 ms and jumps around a match in <= 10 ms, each one bounded page with no SCAN of items', async () => {
    const conn = tenThousandItemChat();
    const reads = (db: typeof conn.db) => new ChatReads({ prepare: (sql) => db.prepare(sql) }, () => '');
    const live = reads(conn.db);

    // Tail-first open: the newest 100, which begin at an exchange's owner message (ordinal 9901), never ordinal 1.
    const tail = await withinBudget(conn.db, { maxQueries: 2, allowScans }, (db) => reads(db).tailItems(SESSION, 100));
    expect([ordinals(tail), tail.hasMoreBefore]).toEqual([range(9901, ITEMS), true]);
    expect(warmMs(() => live.tailItems(SESSION, 100))).toBeLessThanOrEqual(10);

    // An older page: the 100 before the tail's oldest item, and nothing else.
    const older = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(SESSION, { before: 9901 }));
    expect([ordinals(older), older.hasMoreBefore, older.hasMoreAfter]).toEqual([range(9801, 9900), true, true]);
    expect(warmMs(() => live.transcriptPage(SESSION, { before: 9901 }))).toBeLessThanOrEqual(5);

    // A search jump far back reads only the page around the match.
    const around = await withinBudget(conn.db, { maxQueries: 3, allowScans }, (db) => reads(db).transcriptPage(SESSION, { around: 42, limit: 20 }));
    expect([ordinals(around), around.hasMoreBefore, around.hasMoreAfter]).toEqual([range(32, 51), true, true]);
    expect(warmMs(() => live.transcriptPage(SESSION, { around: 42, limit: 20 }))).toBeLessThanOrEqual(10);
  });
});

describe('running agents', () => {
  // The live agent sessions of Lead's work on the `chats` view and `chat.list`: agents of an open A/B test run (never a
  // Playbook's steps, which the `workRail` view carries) and open side chats with other agents, over a real engine session and the rows the pipeline writes.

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
    seedPrimaryLead(engine.conn, LEAD, { model: 'opus', state: 'open' });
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
});
