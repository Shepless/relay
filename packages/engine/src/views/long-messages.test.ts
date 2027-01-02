// Messages past the inline limit are kept in `blobs/`: every reader of what was said must still see them.
import type { SessionId } from '@relay-v3/contract';
import { ItemPayloads } from '@relay-v3/storage';
import { afterEach, expect, test } from 'vitest';
import { lastWords } from '../pipeline/adapters';
import { pairingMessages } from '../pipeline/paired';
import { handoffSummary, handoffSummaryWithMeta, ownerPlaybookNote } from './chat-items';
import { ChatReads } from './chat-reads';
import { rpc, testEngine } from './fixture';

const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

async function chat() {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Researcher' });
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (10, '${sessionId}', 1, 'owner', 'done', 1)`);
  const payloads = new ItemPayloads(engine.conn, engine.blobs, () => 1);
  let ordinal = 0;
  const add = (kind: string, payload: object): number => {
    ordinal += 1;
    const { id } = engine.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, 10, ?2, ?3, ?4, NULL, 1, 1) RETURNING id`).get(sessionId, `${kind}:${ordinal}`, ordinal, kind) as { id: number };
    payloads.write(id, JSON.stringify(payload));
    return id;
  };
  const read = (hash: string) => engine.blobs.read(hash);
  return { engine, sessionId: sessionId as SessionId, add, read };
}

const long = `Keep the totals exact. ${'detail '.repeat(700)}The end.`;

test('a long owner message kept as a blob reaches the Prototype review, the sent history and the run notes in full', async () => {
  const { engine, sessionId, add, read } = await chat();
  const id = add('user_message', { text: long });
  add('user_message', { text: `Relay's own ${long}`, source: 'system' });
  expect(engine.conn.prepare('SELECT count(*) AS n FROM item_blobs WHERE item_id = ?').get(id)).toEqual({ n: 1 });

  const told = pairingMessages(engine.conn, read, sessionId);
  expect(told).toBe(`What the owner asked for while pairing on this work:\n> ${long}`);
  expect(new ChatReads(engine.conn, read).sent({ sessionId }).messages).toEqual([long]);

  add('notice', { noticeKind: 'playbook_run', state: 'running', text: JSON.stringify({ initiatedBy: 'owner', workflowSlug: 'research', title: 'Research', runId: 'r1', state: 'running', objective: long }) });
  engine.conn.db.exec("UPDATE items SET item_key = 'playbook:r1' WHERE kind = 'notice'");
  expect(ownerPlaybookNote(engine.conn, read, sessionId, null)).toContain('/research "Research" (runId: r1, running): Keep the totals exact.');
});

test('a pairing message past the reviewer budget says how much of it is shown', async () => {
  const { engine, sessionId, add, read } = await chat();
  add('user_message', { text: 'Older ask' });
  add('user_message', { text: 'x'.repeat(7000) });
  const told = pairingMessages(engine.conn, read, sessionId);
  expect(told).toContain('(older messages are not shown)');
  expect(told).toContain('[cut: showing 6000 of 7000 characters]');
});

test('the last words are found however many tool calls came after them', async () => {
  const { engine, sessionId, add, read } = await chat();
  add('agent_message_chunk', { text: long });
  for (let call = 0; call < 25; call += 1) add('tool_call', { toolCallId: `c${call}`, title: 'Read', status: 'completed' });
  expect(lastWords(new ChatReads(engine.conn, read), sessionId)).toBe(long);
});

test('a hand-over that leaves messages out says how many it shows, and only the same chat is pointed at its history', async () => {
  const { engine, sessionId, add, read } = await chat();
  for (let n = 1; n <= 25; n += 1) add('user_message', { text: `message ${n}` });
  const own = handoffSummaryWithMeta(engine.conn, read, sessionId, null).text;
  expect(own).toContain('(showing 20 of 25 messages. Read the rest with the `chat_history` tool, passing `before` to page back.)');
  expect(own).not.toContain('Owner: message 5\n');
  const side = handoffSummary(engine.conn, read, sessionId, null);
  expect(side).toContain('(showing 20 of 25 messages.)');
  expect(side).not.toContain('chat_history');
});
