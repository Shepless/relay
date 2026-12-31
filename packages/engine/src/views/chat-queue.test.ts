import { ItemPayloads } from '@relay-v3/storage';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ChatQueue, dismissOpenCards, supersedeOpenQuestions } from './chat-queue';
import { rpc, testEngine } from './fixture';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

test('a turn\'s prompt reads each uploaded video\'s frames, audio\'s transcript or what was unavailable beside it; other files stay bare', async () => {
  const engine = testEngine();
  made.push(engine);
  const uploads = join(engine.dir, 'uploads');
  mkdirSync(uploads);
  /** An uploaded file, with the media summary the server wrote beside it, if any. */
  const file = (name: string, summary?: Record<string, unknown>): string => {
    const path = join(uploads, name);
    writeFileSync(path, 'data');
    if (summary) {
      mkdirSync(`${path}.relay-media`);
      writeFileSync(join(`${path}.relay-media`, 'summary.json'), JSON.stringify(summary));
    }
    return path;
  };
  const clip = file('clip.mp4', {
    kind: 'video', durationSeconds: 4.04, width: 320, height: 240, frames: ['frame-01.jpg', 'frame-02.jpg'], transcript: null, unavailable: [],
  });
  const memo = file('memo.m4a', { kind: 'audio', durationSeconds: 12.512, width: null, height: null, frames: [], transcript: 'Ship it Friday.', unavailable: [] });
  const raw = file('raw.webm', {
    kind: 'video', durationSeconds: null, width: null, height: null, frames: [], transcript: null,
    unavailable: ['ffprobe is not installed', 'ffmpeg is not installed'],
  });
  const shot = file('shot.png');
  const attachments = [clip, memo, raw, shot, 'src/app.ts'];

  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Look at these', attachments });
  const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
  const turnId = queue.take(sessionId) ?? 0;

  expect(queue.prompt(turnId)).toBe([
    'Look at these',
    '',
    'Attached files:',
    clip,
    '  Video: 4 s, 320x240',
    `  Keyframes: ${clip}.relay-media/frame-01.jpg, ${clip}.relay-media/frame-02.jpg`,
    memo,
    '  Audio: 12.5 s',
    '  Transcript: Ship it Friday.',
    raw,
    '  Video: length unknown',
    '  Not available: ffprobe is not installed; ffmpeg is not installed',
    shot,
    'src/app.ts',
  ].join('\n'));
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

test('an answer naming its card settles that card alone, and one for a settled card is refused with no turn queued for Lead', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const [older] = withCards(engine, sessionId, [{ title: 'Remove slice?', approval: true }, { title: 'Remove slice?', approval: true }]) as [number, number];
  const send = (answer: string, cardIds: number[]) => rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Remove slice?': answer }, cardIds });
  const turns = () => engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE source = 'answer'").get();

  await send('Remove', [older]);
  expect(cardStates(engine)).toEqual(['answered:by', 'open']);
  await expect(send('Cancel', [older])).rejects.toThrow('already been answered');
  await expect(send('Remove', [older + 1000])).rejects.toThrow('no longer open');
  expect(cardStates(engine)).toEqual(['answered:by', 'open']);
  expect(turns()).toEqual({ n: 1 });
});

test('an answer to one of a turn\'s same-titled cards leaves the turn\'s other question open, as it is on another card; once the titles are unique, stepping past it skips it', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Tidy up' });
  const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
  const [older, newer] = withCards(engine, sessionId, [{ title: 'Remove slice?', approval: true }, { title: 'Remove slice?', approval: true }, { title: 'Other?' }]) as [number, number, number];
  engine.conn.prepare("UPDATE items SET turn_id = ? WHERE kind = 'question'").run(queue.take(sessionId) ?? 0);
  const settle = (by: number, card: number) => engine.conn.transaction(() => queue.settle(sessionId, { 'Remove slice?': 'Remove' }, by, [card]));

  expect(settle(7, older)).toEqual(['Remove slice?']);
  expect(cardStates(engine)).toEqual(['answered:by', 'open', 'open']);
  expect(settle(8, newer)).toEqual(['Remove slice?', 'Other?']);
  expect(cardStates(engine)).toEqual(['answered:by', 'answered:by', 'skipped:by']);
});

test('an answer given where only its card is shown leaves the turn\'s other question open, though their titles differ', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Tidy up' });
  const [first, second] = withCards(engine, sessionId, [{ title: 'Which day?' }, { title: 'Which view?' }]) as [number, number];
  engine.conn.prepare("UPDATE items SET turn_id = ? WHERE kind = 'question'").run(new ChatQueue(engine.conn, engine.blobs, () => 42).take(sessionId) ?? 0);

  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Which day?': 'Monday' }, cardIds: [first], leaveOthers: true });
  expect(cardStates(engine)).toEqual(['answered:by', 'open']);
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Which view?': 'List' }, cardIds: [second], leaveOthers: true });
  expect(cardStates(engine)).toEqual(['answered:by', 'answered:by']);
});

test('closing a chat drops the answers still queued and opens again the cards they settled, so none shows an approval that will never run', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  withCards(engine, sessionId, [{ title: 'Remove slice?', approval: true }, { title: 'Which view?' }]);
  await rpc(engine, 'chat.send', { kind: 'answer', sessionId, answers: { 'Remove slice?': 'Remove' } });
  expect(cardStates(engine)).toEqual(['answered:by', 'open']);

  await rpc(engine, 'chat.end', { how: 'close', sessionId });
  expect(cardStates(engine)).toEqual(['open', 'open']);
  expect(engine.conn.prepare("SELECT count(*) AS n FROM turns WHERE state = 'queued'").get()).toEqual({ n: 0 });
});

test('a turn\'s prompt names the playbook runs the owner started since the chat\'s previous completed turn began, once, and never Lead\'s own', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn } = engine;
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const card = (runId: string, initiatedBy: string, updatedAt: number) => {
    const body = { runId, workflowSlug: 'review-plan', title: 'Review plan', objective: `Check\n${'long '.repeat(100)}`, initiatedBy, state: 'running' };
    conn.prepare("INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'notice', ?3, ?4, ?4)")
      .run(sessionId, `playbook:${runId}`, JSON.stringify({ noticeKind: 'playbook_run', state: 'running', text: JSON.stringify(body) }), updatedAt);
  };
  const send = async (text: string) => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId, text });
    const queue = new ChatQueue(conn, engine.blobs, () => 100);
    const turnId = queue.take(sessionId) ?? 0;
    return { turnId, prompt: queue.prompt(turnId) };
  };
  const finish = (turnId: number, startedAt: number): void => {
    conn.prepare("UPDATE turns SET state = 'done', started_at = ?, ended_at = ? WHERE id = ?").run(startedAt, startedAt + 1, turnId);
  };

  card('11111111-1111-4111-8111-111111111111', 'owner', 10);
  card('22222222-2222-4222-8222-222222222222', 'lead', 10);
  const first = await send('Go on');
  const note = first.prompt.split('\n\n').slice(1).join('\n\n');
  expect(note).toMatch(/^The owner started these playbook runs from the composer; do not start a duplicate:\n- \/review-plan "Review plan" \(runId: 11111111-1111-4111-8111-111111111111, running\): Check long long/u);
  expect(note).not.toContain('22222222');
  expect(Buffer.byteLength(note.split('\n')[1] ?? '', 'utf8')).toBeLessThan(400);
  finish(first.turnId, 50);

  expect((await send('And then?')).prompt).toBe('And then?');
});

test('a turn\'s prompt names the A/B tests the owner started since the chat\'s previous started turn began, never Lead\'s own', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn } = engine;
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  const card = (runId: string, initiatedBy: string, updatedAt: number) => {
    const body = { runId, workflowSlug: 'standard', stepName: 'build', challenger: { runner: 'codex', model: 'gpt-x' }, initiatedBy, state: 'running' };
    conn.prepare("INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'notice', ?3, ?4, ?4)")
      .run(sessionId, `abtest:${runId}`, JSON.stringify({ noticeKind: 'abtest_run', state: 'running', text: JSON.stringify(body) }), updatedAt);
  };
  const send = async (text: string) => {
    await rpc(engine, 'chat.send', { kind: 'message', sessionId, text });
    const queue = new ChatQueue(conn, engine.blobs, () => 100);
    const turnId = queue.take(sessionId) ?? 0;
    return { turnId, prompt: queue.prompt(turnId) };
  };

  card('11111111-1111-4111-8111-111111111111', 'owner', 10);
  card('22222222-2222-4222-8222-222222222222', 'lead', 10);
  const first = await send('Go on');
  expect(first.prompt.split('\n\n').slice(1).join('\n\n')).toBe(
    'The owner started these A/B tests from the composer; do not start a duplicate:\n- /abtest standard.build vs codex/gpt-x (runId: 11111111-1111-4111-8111-111111111111, running)');
  // Lead was told when the turn began, so the card is not repeated even though that turn failed rather than finished
  conn.prepare("UPDATE turns SET state = 'failed', started_at = 50, ended_at = 51 WHERE id = ?").run(first.turnId);

  expect((await send('And then?')).prompt).toBe('And then?');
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

test('ChatQueue.recover sweeps superseded non-approval questions (inline and blob) on needs_user chats and resets idle only when no open card remains', async () => {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  const payloads = new ItemPayloads(conn, blobs, () => 10);
  const queue = new ChatQueue(conn, blobs, () => 100);
  const pad = 'x'.repeat(5000);
  const addTurn = (sessionId: string, ordinal: number, source: string, state: string): number => {
    const { id } = conn.prepare('INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .get(sessionId, ordinal, source, state, ordinal) as { id: number };
    conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'user_message', '{}', 1, 1)`)
      .run(sessionId, id, `message:${ordinal}`);
    return id;
  };
  const addCard = (sessionId: string, turnId: number, key: string, body: Record<string, unknown>): number => {
    const id = Number((conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'question', '{}', 1, 1) RETURNING id`)
      .get(sessionId, turnId, key) as { id: number }).id);
    payloads.write(id, JSON.stringify({ state: 'open', answer: null, ...body }));
    return id;
  };
  const chatState = (id: string) => (conn.prepare('SELECT state FROM sessions WHERE id = ?').get(id) as { state: string }).state;
  const cardState = (id: number) => (JSON.parse(payloads.read(id) ?? '{}') as { state: string }).state;

  // 1. Superseded inline + blob non-approval questions followed by owner/steer/retry -> both skipped, chat resets to idle.
  const { sessionId: cleared } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Coder' });
  const c1 = addTurn(cleared, 1, 'owner', 'done');
  const clearedInline = addCard(cleared, c1, 'question:1', { title: 'Choice?', questionKind: 'choice' });
  const clearedBlob = addCard(cleared, c1, 'question:2', { title: `Blob? ${pad}`, questionKind: 'text' });
  addTurn(cleared, 2, 'retry', 'done');
  conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(cleared);

  // 2. Superseded non-approval + open approval -> non-approval skipped, approval stays open, chat stays needs_user.
  const { sessionId: approvalLeft } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Reviewer' });
  const a1 = addTurn(approvalLeft, 1, 'owner', 'done');
  const skippedOne = addCard(approvalLeft, a1, 'question:1', { title: 'Pick one', questionKind: 'choice' });
  const keptApproval = addCard(approvalLeft, a1, 'question:2', { title: 'Delete?', questionKind: 'approval' });
  addTurn(approvalLeft, 2, 'steer', 'done');
  conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(approvalLeft);

  // Higher-numbered owner turns predate the question, even when take() moves a message past it.
  const { sessionId: untouched } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Helper' });
  const u1 = addTurn(untouched, 1, 'owner', 'done');
  addTurn(untouched, 2, 'owner', 'done');
  addTurn(untouched, 3, 'owner', 'queued');
  const stayedOpen = addCard(untouched, u1, 'question:1', { title: 'Still waiting?', questionKind: 'choice' });
  queue.take(untouched); // recover() also appends an interruption notice to this turn, which cannot answer the question.
  addTurn(untouched, 4, 'owner', 'queued');
  addTurn(untouched, 5, 'system', 'done');
  addTurn(untouched, 6, 'answer', 'done');
  conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(untouched);

  // A crash after the cards were dismissed but before the session update leaves only settled cards.
  const { sessionId: dismissed } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Writer' });
  addCard(dismissed, addTurn(dismissed, 1, 'owner', 'done'), 'question:1', { title: pad, state: 'skipped' });
  conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(dismissed);

  queue.recover();

  expect(chatState(dismissed)).toBe('idle');
  expect([cardState(clearedInline), cardState(clearedBlob), chatState(cleared)]).toEqual(['skipped', 'skipped', 'idle']);
  expect([cardState(skippedOne), cardState(keptApproval), chatState(approvalLeft)]).toEqual(['skipped', 'open', 'needs_user']);
  expect([cardState(stayedOpen), chatState(untouched)]).toEqual(['open', 'needs_user']);
});
