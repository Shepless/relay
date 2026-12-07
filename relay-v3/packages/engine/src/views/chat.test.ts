import type { EngineToServer, SessionId } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import { LEAD_CHAT, rpc, seedMigratedChat, testEngine } from './fixture';

const made: { remove: () => void }[] = [];
afterEach(() => made.splice(0).forEach((engine) => engine.remove()));

/** An engine whose `project.db` holds the migrated Lead chat; its answer is past the inline limit, so in `blobs/`. */
function migrated(): ReturnType<typeof testEngine> & { answer: string } {
  const engine = testEngine();
  made.push(engine);
  const answer = `Here is the plan. ${'x'.repeat(5000)}`;
  seedMigratedChat(engine.conn, engine.blobs, answer);
  return { ...engine, answer };
}

const lead = LEAD_CHAT as SessionId;
const patches = (sent: EngineToServer[], subId: string) =>
  sent.flatMap((message) => (message.type === 'view.patch' && message.subId === subId ? [message] : []));
const deltas = (sent: EngineToServer[]) => sent.flatMap((message) => (message.type === 'stream.delta' ? [message] : []));
const settle = (): Promise<void> => new Promise(setImmediate);

test('chats and needs views patch from project.db, and chat RPCs answer and change migrated chats', async () => {
  const engine = migrated();
  const { session, sent, answer } = engine;
  await session.receive({ type: 'view.sub', subId: 'chats', view: { name: 'chats', projectId: 'p1' } });
  await session.receive({ type: 'view.sub', subId: 'needs', view: { name: 'needs', projectId: 'p1' } });

  const summary = { sessionId: lead, title: 'Plan the views', role: 'lead', state: 'idle', done: false, folder: null, updatedAt: 20 };
  expect(patches(sent, 'chats')).toEqual([{ type: 'view.patch', subId: 'chats', rev: 1, view: { name: 'chats', value: { chats: [summary], folders: [], more: false } } }]);
  expect(patches(sent, 'needs')[0]?.view).toEqual({ name: 'needs', value: { needs: [] } });
  expect(await rpc(engine, 'chat.item', { sessionId: lead })).toEqual({ chat: summary, options: { runner: 'claude' } });
  expect(await rpc(engine, 'chat.open', { kind: 'lead' })).toEqual({ sessionId: lead });
  expect(await rpc(engine, 'chat.transcript', { sessionId: lead })).toEqual({
    turns: [{ id: 1, author: 'owner', text: 'Plan the views', at: 10 }, { id: 3, author: 'agent', text: answer, at: 12 }],
    more: false,
  });

  // The owner's message is kept as a queued turn: it shows at once, and may be taken back until it is sent.
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Add a needs view' });
  expect((await rpc(engine, 'chat.transcript', { sessionId: lead, limit: 1 }))).toEqual({ turns: [{ id: 4, author: 'owner', text: 'Add a needs view', at: 42 }], more: true });
  expect(await rpc(engine, 'chat.sentHistory', {})).toEqual({ messages: ['Add a needs view', 'Plan the views'], more: false });
  expect(await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 4 })).toEqual({ text: 'Add a needs view' });
  await expect(rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 1 })).rejects.toThrow('already been sent');
  // One too large to keep inline is kept in `blobs/`, and still given back whole.
  const long = `Long ${'y'.repeat(5000)}`;
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: long });
  expect(await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 4 })).toEqual({ text: long });

  // Stopping keeps the chat from being woken until the owner writes to it again.
  const wakeable = () => engine.conn.prepare('SELECT stopped_by_owner AS stopped FROM sessions WHERE id = ?').get(lead);
  await rpc(engine, 'chat.end', { how: 'stop', sessionId: lead });
  expect(wakeable()).toEqual({ stopped: 1 });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId: lead, text: 'Go on' });
  expect(wakeable()).toEqual({ stopped: 0 });
  await rpc(engine, 'chat.rewind', { sessionId: lead, turnId: 4 });

  await rpc(engine, 'chat.update', { set: 'title', sessionId: lead, title: 'Views' });
  engine.conn.transaction(() => {
    engine.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(lead);
    engine.conn.changed('sessions', lead);
  });
  await settle();
  expect(patches(sent, 'chats').at(-1)?.view).toEqual({ name: 'chats', value: { chats: [{ ...summary, title: 'Views', state: 'waiting', updatedAt: 42 }], folders: [], more: false } });
  const need = { id: `chat:${lead}`, sessionId: lead, sliceId: null, title: 'Views', at: 42 };
  expect(patches(sent, 'needs').at(-1)).toMatchObject({ rev: 2, view: { name: 'needs', value: { needs: [need] } } });
  expect(await rpc(engine, 'chat.inbox', { op: 'dismiss', needId: need.id })).toEqual({ needs: [] });

  await rpc(engine, 'chat.end', { how: 'close', sessionId: lead });
  expect(await rpc(engine, 'chat.list', {})).toEqual({ chats: [], folders: [], more: false });
  expect((await rpc(engine, 'chat.list', { includeDone: true })).chats).toEqual([{ ...summary, title: 'Views', state: 'closed', done: true, updatedAt: 42 }]);
  const { sessionId: fresh } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder', prompt: 'Fix the stream' });
  expect(await rpc(engine, 'chat.list', {})).toMatchObject({ chats: [{ sessionId: fresh, title: 'Fix the stream', role: 'Coder' }] });
});

test('a chat stream catches up (from the start without `after`), follows new turns of every author, and stops on unsub', async () => {
  const engine = migrated();
  const { session, sent, answer } = engine;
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

  const chunk = (turns: unknown[]) => ({ name: 'chat', chunk: { turns, more: false } });
  const asked = { id: 1, author: 'owner', text: 'Plan the views', at: 10 };
  const answered = { id: 3, author: 'agent', text: answer, at: 12 };
  expect(deltas(sent)).toEqual([
    { type: 'stream.delta', subId: 'all', seq: 0, stream: chunk([asked, answered]) },
    { type: 'stream.delta', subId: 'none', seq: 0, stream: chunk([]) },
    { type: 'stream.delta', subId: 's1', seq: 0, stream: chunk([answered]) },
    { type: 'stream.delta', subId: 's1', seq: 1, stream: chunk([
      { id: 4, author: 'owner', text: 'Shorter, please', at: 42 },
      { id: 5, author: 'agent', text: 'Done.', at: 43 },
      { id: 6, author: 'system', text: `Relay ${'z'.repeat(5000)}`, at: 44 },
    ]) },
  ]);
  // Relay's own message is not one the owner typed, wherever it is kept.
  expect((await rpc(engine, 'chat.sentHistory', {})).messages).toEqual(['Not streamed', 'Shorter, please', 'Plan the views']);
});
