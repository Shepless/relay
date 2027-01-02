import { type EngineToServer, RPC_CATALOG, type SessionId } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase, RoadmapStore, sweepOrphanBlobs } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { plainConnection } from '../_helpers/pipeline';
import { LEAD_CHAT, rpc, seedMigratedChat, seedPrimaryLead, testEngine } from '../_helpers/views';
import { lastWords } from '../../src/pipeline/adapters';
import { pairingMessages } from '../../src/pipeline/paired';
import { CardReconciler, holdGate } from '../../src/views/card-reconciler';
import { addModelSwitch, handoffBlob, type HandoffSource, handoffSummary, handoffSummaryWithMeta, ownerPlaybookNote, prepareHandoff, stageHandover } from '../../src/views/chat-items';
import { ChatQueue, dismissOpenCards, supersedeOpenQuestions } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';

describe('chat-items', () => {
const made: { remove: () => void | Promise<void> }[] = [];
afterEach(async () => {
  for (const entry of made.splice(0).reverse()) await entry.remove();
});

const lead = LEAD_CHAT as SessionId;
const ended = { turnId: 1, streaming: false } as const;
/** Claude's verbatim `npm test` output, escape codes and all. */
const CLAUDE_OUTPUT = '\u001b[1;32m✓\u001b[0m contract  \u001b[2m(214 tests)\u001b[0m';

/**
 * The migrated Lead chat with one item of each further kind v2 kept: a tool call, edits, a question and a notice; then
 * tool calls whose output came as ACP gives it: `rawOutput` as a string or an object's `output`, or only `content` text.
 */
function everyKind() {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const payloads = [
    ['tool_call', { callId: 'c1', title: 'Read a.ts', toolKind: 'read', state: 'completed', rawInput: { path: 'a.ts' } }],
    ['edits', { files: [{ path: 'a.ts', status: 'modified', added: 3, removed: 1 }, { path: 'logo.png', added: null, removed: null }] }],
    ['question', { questionKind: 'choice', title: 'Ship it?', options: [{ id: 'y', label: 'Yes', description: 'now' }], state: 'answered', answer: 'y' }],
    ['notice', { noticeKind: 'settled', text: 'Settled the plan.' }],
    ['tool_call', { callId: 'c3', title: 'npm test', kind: 'execute', status: 'completed', rawOutput: CLAUDE_OUTPUT }],
    ['tool_call', { callId: 'c4', title: 'npm test', kind: 'execute', status: 'completed', rawOutput: { output: CLAUDE_OUTPUT, exitCode: 0 } }],
    ['tool_call', { callId: 'c5', title: 'npm test', kind: 'execute', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: CLAUDE_OUTPUT } }] }],
  ] as const;
  const insert = engine.conn.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, 13, 13)`);
  payloads.forEach(([kind, payload], index) => insert.run(4 + index, lead, `k${index}`, 4 + index, kind, JSON.stringify(payload)));
  return engine;
}

test('a transcript gives every item kind of a migrated chat as structured items, payloads read from blobs/', async () => {
  const engine = everyKind();
  // A message the owner steered with carries the mark; every other one, migrated ones included, leaves it out.
  engine.conn.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (11, ?, 1, 'k11', 11, 'user_message', ?, 14, 14)`).run(lead, JSON.stringify({ text: 'Shorter', source: 'owner', steered: true }));
  const transcript = await rpc(engine, 'chat.transcript', { sessionId: lead });

  expect(RPC_CATALOG['chat.transcript'].output.parse(JSON.parse(JSON.stringify(transcript)))).toEqual(transcript);
  expect(transcript.items).toEqual([
    { kind: 'user_message', id: 1, ordinal: 1, ...ended, at: 10, text: 'Plan the views', source: 'owner', attachments: [] },
    { kind: 'reasoning', id: 2, ordinal: 2, ...ended, at: 11, text: 'thinking' },
    { kind: 'assistant_message', id: 3, ordinal: 3, ...ended, at: 12, text: 'Planned.' },
    { kind: 'tool_call', id: 4, ordinal: 4, ...ended, at: 13, callId: 'c1', title: 'Read a.ts', toolKind: 'read', state: 'completed' },
    { kind: 'edits', id: 5, ordinal: 5, ...ended, at: 13, files: [{ path: 'a.ts', added: 3, removed: 1 }, { path: 'logo.png', added: null, removed: null }] },
    { kind: 'question', id: 6, ordinal: 6, ...ended, at: 13, title: 'Ship it?', questionKind: 'choice', state: 'answered', options: [{ id: 'y', label: 'Yes' }], answer: 'y' },
    { kind: 'notice', id: 7, ordinal: 7, ...ended, at: 13, noticeKind: 'settled', text: 'Settled the plan.', state: null },
    ...[8, 9, 10].map((id) => ({
      kind: 'tool_call', id, ordinal: id, ...ended, at: 13, callId: `c${id - 5}`, title: 'npm test', toolKind: 'execute', state: 'completed', output: CLAUDE_OUTPUT,
    })),
    { kind: 'user_message', id: 11, ordinal: 11, ...ended, at: 14, text: 'Shorter', source: 'owner', attachments: [], steered: true },
  ]);
  expect(transcript).not.toHaveProperty('turns');
});

test('answer messages group uploads with their question and preserve text-only legacy answers', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const insert = engine.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?1, 1, ?2, ?3, 'user_message', ?4, 14, 14)`);
  const legacy = 'Ship it?\nAnswer: Yes';
  insert.run(lead, 'legacy', 4, JSON.stringify({ text: legacy }));
  insert.run(lead, 'answers', 5, JSON.stringify({
    text: 'Review files', answers: { 'Plan?': ' Draft ', 'Plan?.files': ' a.pdf\n\n b.pdf ', 'Notes?.files': 'notes.txt' },
  }));
  const items = (await rpc(engine, 'chat.transcript', { sessionId: lead })).items;
  expect(items?.at(-2)).toMatchObject({ kind: 'user_message', text: legacy });
  expect(items?.at(-2)).not.toHaveProperty('answers');
  expect(items?.at(-1)).toMatchObject({ kind: 'user_message', answers: [
    { question: 'Plan?', answer: 'Draft', files: ['a.pdf', 'b.pdf'] },
    { question: 'Notes?', answer: '', files: ['notes.txt'] },
  ] });
});

test('a question shows its valid binding, never its approval metadata, and drops a malformed binding instead of failing the page', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const approval = { tool: 'milestone', action: 'release', args: { milestoneId: 'm1' }, approveLabel: 'Release', bindings: [{ kind: 'release', id: 'm1' }], releaseId: null };
  const base = { questionKind: 'approval', title: 'Release?', state: 'open', options: [{ id: '1', label: 'Release' }] };
  const detail = [
    { kind: 'note', text: 'Review the changes.' },
    { kind: 'code', location: 'Run in web', text: 'npm ci\nnpm test' },
    { kind: 'list', items: [{ label: 'Build', tag: 'updated', lines: ['Paths: web/'] }] },
  ];
  const payloads = [
    { ...base, binding: { kind: 'release', id: 'm1' }, approval, detail },
    { ...base, binding: { kind: 'project', id: 'm1' } },
    { ...base, binding: { kind: 'slice', id: '' } },
    { ...base, binding: 'slice', detail: [null, { kind: 'code', text: 4 }] },
    base,
  ];
  const insert = engine.conn.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, 'question', ?, 13, 13)`);
  payloads.forEach((payload, index) => insert.run(4 + index, lead, `q${index}`, 4 + index, JSON.stringify(payload)));
  const { items } = await rpc(engine, 'chat.transcript', { sessionId: lead });
  const questions = items?.filter((item) => item.kind === 'question') ?? [];

  expect(questions).toHaveLength(5);
  expect(questions[0]).toEqual({ kind: 'question', id: 4, ordinal: 4, ...ended, at: 13, ...base, detail, answer: null, binding: { kind: 'release', id: 'm1' } });
  for (const unbound of questions.slice(1)) {
    expect(unbound).not.toHaveProperty('binding');
    expect(unbound).not.toHaveProperty('detail');
  }
});

test('a tool call past 4 KB pages from its inline summary without reading its blob (one with none, from its blob cut to a preview), one within 4 KB whole, and itemBlob reads only shown items', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const output = `${CLAUDE_OUTPUT}\n${'fail\n'.repeat(3000)}`;
  const long = engine.blobs.put(JSON.stringify({ toolCallId: 'c9', title: 'npm test', kind: 'execute', status: 'failed', rawOutput: { output } }));
  const summary = JSON.stringify({ callId: 'c9', title: 'npm test', toolKind: 'execute', state: 'failed', rawOutput: CLAUDE_OUTPUT });
  const short = engine.blobs.put(JSON.stringify({ toolCallId: 'c10', title: 'Read a.ts', kind: 'read', status: 'completed', rawOutput: 'ok' }));
  const item = engine.conn.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, 'tool_call', ?, ?, 13, 13)`);
  const blob = engine.conn.prepare('INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)');
  const rows: [number, string | null, number, typeof long][] = [[4, summary, 0, long], [5, null, 0, short], [6, null, 1, long], [7, null, 0, long]];
  rows.forEach(([id, inline, hidden, { hash, sizeBytes }]) => {
    item.run(id, lead, `k${id}`, id, inline, hidden);
    blob.run(id, hash, sizeBytes);
  });
  const read = vi.fn((hash: string) => engine.blobs.read(hash));

  const page = new ChatReads(engine.conn, read).transcriptPage(lead, { after: 3, limit: 2 });
  expect(page.items).toEqual([
    { kind: 'tool_call', id: 4, ordinal: 4, ...ended, at: 13, callId: 'c9', title: 'npm test', toolKind: 'execute', state: 'failed',
      output: CLAUDE_OUTPUT, outputBlobHash: long.hash, outputTruncated: true },
    { kind: 'tool_call', id: 5, ordinal: 5, ...ended, at: 13, callId: 'c10', title: 'Read a.ts', toolKind: 'read', state: 'completed', output: 'ok' },
  ]);
  expect(read.mock.calls).toEqual([[short.hash]]);
  // A long call written before summaries were kept reads its blob, its output cut to the preview.
  const unsummarised = new ChatReads(engine.conn, read).transcriptPage(lead, { after: 6 }).items?.[0];
  expect(unsummarised).toMatchObject({ id: 7, callId: 'c9', title: 'npm test', toolKind: 'execute', state: 'failed', outputBlobHash: long.hash, outputTruncated: true });
  const preview = unsummarised?.kind === 'tool_call' ? unsummarised.output ?? '' : '';
  expect([preview.startsWith(CLAUDE_OUTPUT), preview.endsWith('…'), Buffer.byteLength(preview, 'utf8') <= 512]).toEqual([true, true, true]);
  expect(RPC_CATALOG['chat.transcript'].output.parse(JSON.parse(JSON.stringify(page)))).toEqual(page);
  expect(await rpc(engine, 'chat.itemBlob', { sessionId: lead, itemId: 4 })).toEqual({ text: output });
  await expect(rpc(engine, 'chat.itemBlob', { sessionId: lead, itemId: 6 })).rejects.toThrow('keeps no blob');
  await expect(rpc(engine, 'chat.itemBlob', { sessionId: lead, itemId: 1 })).rejects.toThrow('keeps no blob');
});

test('each commit that writes or revises an item reaches the chat stream at once, a revised item again whole or as the text it added', async () => {
  const engine = everyKind();
  const { conn, session, sent } = engine;
  await session.receive({ type: 'stream.sub', subId: 's1', stream: { name: 'chat', projectId: 'p1', sessionId: lead, after: 10 } });
  const items = () => sent.flatMap((message: EngineToServer) =>
    (message.type === 'stream.delta' && message.stream.name === 'chat' ? [[...message.stream.chunk.items ?? [], ...message.stream.chunk.appends ?? []]] : []));
  /** Commits `sql` (with `params`) as the runtime does, announcing item `id`, and waits no timer: only the commit's own microtasks. */
  const commit = async (id: number, sql: string, ...params: (string | number)[]) => {
    conn.transaction(() => {
      conn.prepare(sql).run(...params);
      conn.changed('items', id);
    });
    await Promise.resolve();
  };
  conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (2, '${lead}', 2, 'owner', 'running', 20)`);
  const add = `INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?, '${lead}', 2, ?, ?, ?, ?, 20, 20)`;
  const revise = 'UPDATE items SET payload_json = ?, revision = revision + 1, updated_at = 21 WHERE id = ?';

  await commit(11, add, 11, 'think', 11, 'reasoning', '{"text":"Hm"}');
  await commit(12, add, 12, 'say', 12, 'assistant_message', '{"text":"Sh"}');
  await commit(12, revise, '{"text":"Shipping."}', 12);
  await commit(12, revise, '{"text":"Shipped!"}', 12); // no longer the text sent grown: resent whole
  await commit(12, revise, '{"text":"Shipped! Done."}', 12); // and appended from the text resent
  await commit(13, add, 13, 'tool', 13, 'tool_call', '{"callId":"c2","title":"Run tests","status":"in_progress"}');
  await commit(13, revise, '{"callId":"c2","title":"Run tests","status":"completed"}', 13);
  await commit(14, add, 14, 'ask', 14, 'question', '{"title":"Release?","state":"open","options":[{"id":"go","label":"Go"}]}');

  const live = { turnId: 2, streaming: true, at: 20 };
  expect(items()).toEqual([
    [],
    [{ kind: 'reasoning', id: 11, ordinal: 11, ...live, text: 'Hm' }],
    [{ kind: 'assistant_message', id: 12, ordinal: 12, ...live, text: 'Sh' }],
    [{ id: 12, from: 2, append: 'ipping.', at: 21, streaming: true }],
    [{ kind: 'assistant_message', id: 12, ordinal: 12, ...live, at: 21, text: 'Shipped!' }],
    [{ id: 12, from: 8, append: ' Done.', at: 21, streaming: true }],
    [{ kind: 'tool_call', id: 13, ordinal: 13, ...live, callId: 'c2', title: 'Run tests', toolKind: null, state: 'in_progress' }],
    [{ kind: 'tool_call', id: 13, ordinal: 13, ...live, at: 21, callId: 'c2', title: 'Run tests', toolKind: null, state: 'completed' }],
    [{ kind: 'question', id: 14, ordinal: 14, ...live, title: 'Release?', questionKind: 'choice', state: 'open', options: [{ id: 'go', label: 'Go' }], answer: null }],
  ]);
});

const SWITCH = { fromRunner: 'claude', fromModel: 'opus', toRunner: 'codex', toModel: 'gpt-5', reason: 'you_chose', status: 'switched' } as const;

test('a switch from before handoffs, or with an unreadable one, reads without a handoff', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const insert = engine.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES (?, 1, ?, ?, 'model_switch', ?, 14, 14)`);
  insert.run(lead, 's1', 4, JSON.stringify(SWITCH));
  insert.run(lead, 's2', 5, JSON.stringify({ ...SWITCH, handoff: { strategy: 'teleport', droppedTurns: 'many' } }));
  const switches = (await rpc(engine, 'chat.transcript', { sessionId: lead })).items?.filter((item) => item.kind === 'model_switch');
  expect(switches).toHaveLength(2);
  for (const item of switches ?? []) expect(item).not.toHaveProperty('handoff');
});

test('a handoff counts the finished turns and tool calls before it that its summary dropped, keeps a long summary in blobs/ the transcript never reads but itemBlob does, and a deleted chat takes that blob with it', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Researcher' });
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at, context_used) VALUES
      (10, '${sessionId}', 1, 'owner', 'done', 1, 500), (11, '${sessionId}', 2, 'owner', 'done', 1, 900), (12, '${sessionId}', 3, 'owner', 'failed', 1, NULL), (13, '${sessionId}', 4, 'owner', 'running', 1, NULL);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
      ('${sessionId}', 10, 'a', 1, 'tool_call', '{}', 1, 1), ('${sessionId}', 11, 'b', 2, 'tool_call', '{}', 1, 1), ('${sessionId}', 13, 'c', 3, 'tool_call', '{}', 1, 1)`);
  const text = 'y'.repeat(3000);
  const source: HandoffSource = { strategy: 'fresh_handoff', turnId: 13, text, carriedTurns: 1, attachedDocs: ['Global rules'] };
  const { handoff, blob } = prepareHandoff(engine.conn, sessionId, source, handoffBlob(engine.blobs, source));
  expect(handoff).toMatchObject({ beforeTokens: 900, carriedTokens: 750, droppedTurns: 1, droppedToolCalls: 2, attachedDocs: ['Global rules'], handoffBlobHash: blob?.hash });
  expect(handoff.carriedSummary).toHaveLength(512 - 2); // cut to 512 bytes with its mark
  expect(JSON.parse(engine.blobs.read(blob?.hash as string))).toEqual({ carriedSummary: text });

  const switchId = engine.conn.transaction(() => addModelSwitch(engine.conn, sessionId, { ...SWITCH, status: 'switched', handoff }, 5, 13, blob));
  expect(blob).not.toBeNull();
  const read = vi.fn((hash: string) => engine.blobs.read(hash));
  const shown = new ChatReads(engine.conn, read).transcriptPage(sessionId as SessionId, {}).items?.find((item) => item.id === switchId);
  expect(shown).toMatchObject({ kind: 'model_switch', handoff: { carriedSummary: handoff.carriedSummary, handoffBlobHash: blob?.hash } });
  expect(read).not.toHaveBeenCalledWith(blob?.hash);
  expect(await rpc(engine, 'chat.itemBlob', { sessionId, itemId: switchId })).toEqual({ text });
  engine.conn.db.exec("UPDATE turns SET state = 'done' WHERE id = 13");
  await rpc(engine, 'chat.end', { how: 'delete', sessionIds: [sessionId] });
  expect(engine.blobs.list()).not.toContain(blob?.hash);
});

test('a second compaction or switch counts only what its own session dropped, never turns or tool calls an earlier one already left', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Researcher' });
  const compacted = { ...SWITCH, toRunner: 'claude', toModel: 'opus', reason: 'compacted', handoff: { strategy: 'native_compact', droppedTurns: 1, droppedToolCalls: 1, attachedDocs: [] } };
  // Turn 10 ran before the `/compact` turn 11 started a new session; turn 12 ran in it, and turn 13 now compacts (or moves) again.
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at, context_used) VALUES
      (10, '${sessionId}', 1, 'owner', 'done', 1, 500), (11, '${sessionId}', 2, 'owner', 'done', 1, 100), (12, '${sessionId}', 3, 'owner', 'done', 1, 300), (13, '${sessionId}', 4, 'owner', 'running', 1, 150);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES
      ('${sessionId}', 10, 'a', 1, 'user_message', '{"text":"first"}', 1, 1), ('${sessionId}', 10, 'b', 2, 'tool_call', '{}', 1, 1),
      ('${sessionId}', 11, 'c', 3, 'user_message', '{"text":"/compact"}', 1, 1), ('${sessionId}', 11, 'model_switch:d', 4, 'model_switch', '${JSON.stringify(compacted)}', 1, 1),
      ('${sessionId}', 12, 'e', 5, 'user_message', '{"text":"second"}', 1, 1), ('${sessionId}', 12, 'f', 6, 'tool_call', '{}', 1, 1)`);

  expect(prepareHandoff(engine.conn, sessionId, { strategy: 'native_compact', turnId: 13 }).handoff)
    .toMatchObject({ beforeTokens: 300, carriedTokens: 150, droppedTurns: 1, droppedToolCalls: 1 });
  const summary = handoffSummaryWithMeta(engine.conn, (hash) => engine.blobs.read(hash), sessionId, 13);
  expect(summary.carriedTurns).toBe(1); // turn 12's message; turn 10's, though still told, was dropped by the earlier compaction
  expect(prepareHandoff(engine.conn, sessionId, { strategy: 'fresh_handoff', turnId: 13, ...summary, attachedDocs: [] }).handoff)
    .toMatchObject({ droppedTurns: 0, droppedToolCalls: 1 });
});

test('a plain summary never looks for where the session began, and the lookup seeks only the chat\'s model_switch keys', async () => {
  const engine = testEngine();
  made.push(engine);
  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'agent', agent: 'Researcher' });
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (10, '${sessionId}', 1, 'owner', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('${sessionId}', 10, 'a', 1, 'user_message', '{"text":"hello"}', 1, 1)`);
  const prepared: string[] = [];
  const spy = { prepare: (sql: string) => { prepared.push(sql); return engine.conn.prepare(sql); } };
  const read = (hash: string) => engine.blobs.read(hash);
  expect(handoffSummary(spy, read, sessionId, null)).toContain('Owner: hello');
  expect(prepared.some((sql) => sql.includes("kind = 'model_switch'"))).toBe(false);
  expect(handoffSummaryWithMeta(spy, read, sessionId, null).carriedTurns).toBe(1);
  const lookup = prepared.find((sql) => sql.includes("kind = 'model_switch'"))!;
  const plan = (engine.conn.db.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all(sessionId) as { detail: string }[]).map((row) => row.detail).join('\n');
  expect(plan).toContain('sqlite_autoindex_items_2');
  expect(plan).toMatch(/item_key>\?/);
  expect(plan).not.toMatch(/SCAN items/);
});

test('chat.item totals what each runner and model used over ended turns (failed, stopped and v2 ones too), a turn with no runner as the chat\'s, noting turns that reported none', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const migrated = { runner: 'claude', model: null, turns: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, partialTurns: 1 };
  // The migrated v2 turn ended `completed`, with no runner or model of its own.
  expect((await rpc(engine, 'chat.item', { sessionId: lead })).threadUsage).toMatchObject({ asOfTurnId: 1, totalTurns: 1, byModel: [migrated] });
  engine.conn.db.exec(`INSERT INTO turns (id, session_id, ordinal, source, state, runner_kind, model_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, telemetry_quality, created_at) VALUES
    (20, '${lead}', 20, 'owner', 'done', 'claude', 'opus', 100, 10, 50, 5, 0.5, 'full', 1),
    (21, '${lead}', 21, 'owner', 'done', NULL, 'opus', 200, 20, 0, 0, 0.25, 'full', 1),
    (22, '${lead}', 22, 'owner', 'done', 'codex', 'gpt-5', 40, 4, 0, 0, 0, NULL, 1),
    (23, '${lead}', 23, 'owner', 'failed', 'codex', 'gpt-5', 999, 9, 0, 0, 9, 'full', 1),
    (24, '${lead}', 24, 'owner', 'stopped', 'codex', 'gpt-5', 1, 1, 0, 0, 0, 'full', 1),
    (25, '${lead}', 25, 'owner', 'running', 'codex', 'gpt-5', 5, 5, 0, 0, 5, 'full', 1)`);
  const usage = (await rpc(engine, 'chat.item', { sessionId: lead })).threadUsage;
  expect(usage).toEqual({
    asOfTurnId: 24, totalTurns: 6, totalInputTokens: 1340, totalOutputTokens: 44, totalCacheReadTokens: 50, totalCacheWriteTokens: 5, totalCostUsd: 9.75, hasPartialTelemetry: true,
    byModel: [
      migrated,
      { runner: 'claude', model: 'opus', turns: 2, inputTokens: 300, outputTokens: 30, cacheReadTokens: 50, cacheWriteTokens: 5, costUsd: 0.75, partialTurns: 0 },
      { runner: 'codex', model: 'gpt-5', turns: 3, inputTokens: 1040, outputTokens: 14, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 9, partialTurns: 1 },
    ],
  });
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

test('a handover brief stays inline up to 2048 bytes, else is staged in blobs/ where no sweep takes it before its row names it', () => {
  const engine = testEngine();
  made.push(engine);
  const { conn, blobs } = engine;
  const small = stageHandover(blobs, PREVIEW, briefOf(2048));
  expect(small.blob).toBeNull();
  expect(JSON.parse(small.payload)).toEqual({ ...PREVIEW, text: briefOf(2048) });
  expect(blobs.list()).toEqual([]);

  const text = briefOf(2049);
  const large = stageHandover(blobs, PREVIEW, text);
  const twin = stageHandover(blobs, PREVIEW, text);
  const hash = createHash('sha256').update(JSON.stringify({ text })).digest('hex');
  expect(large.blob).toEqual({ hash, sizeBytes: 2049 });
  expect(JSON.parse(large.payload)).toEqual(PREVIEW);
  large.release();
  large.release(); // releasing twice never drops the other staging's pin
  expect(sweepOrphanBlobs(conn, blobs)).toBe(0);
  twin.release();
  expect(sweepOrphanBlobs(conn, blobs)).toBe(1);

  // An inline brief names no blob at all: a null hash would not pass the transcript's shape.
  seedPrimaryLead(conn, 'inline');
  addBrief(engine, 'inline', small);
  const page = new ChatReads(conn, (each) => blobs.read(each)).transcriptPage('inline' as SessionId, {});
  expect(RPC_CATALOG['chat.transcript'].output.parse({ items: page.items, more: false }).items?.[0]).not.toHaveProperty('textBlobHash');
});

test('a brief that is not whole, or a blob that cannot be written, fails staging and leaves no blob', () => {
  const engine = testEngine();
  made.push(engine);
  expect(() => stageHandover(engine.blobs, PREVIEW, '{"snapshot":{}}')).toThrow('not whole');
  const text = briefOf(3000);
  const fanOut = createHash('sha256').update(JSON.stringify({ text })).digest('hex').slice(0, 2);
  engine.blobs.put('seed'); // makes blobs/
  writeFileSync(join(engine.dir, 'blobs', fanOut), 'in the way');
  expect(() => stageHandover(engine.blobs, PREVIEW, text)).toThrow();
  rmSync(join(engine.dir, 'blobs', fanOut));
  expect(engine.blobs.list()).not.toContain(createHash('sha256').update(JSON.stringify({ text })).digest('hex'));
});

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

test('a standalone quick task keeps its null milestone in a turn\'s roadmap changes and mentions', async () => {
  const engine = testEngine();
  made.push(engine);
  seedMigratedChat(engine.conn, engine.blobs, 'Planned.');
  const sliceId = '00000000-0000-4000-8001-000000000001';
  const change = { sliceId, milestoneId: null, op: 'created', title: 'Quick fix' };
  const mention = { kind: 'slice', sliceId, milestoneId: null, code: null, title: 'Quick fix' };
  const insert = engine.conn.prepare(`INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, ?, ?, 13, 13)`);
  insert.run(4, lead, 'r', 4, 'roadmap_changes', JSON.stringify({ milestones: [], slices: [change] }));
  insert.run(5, lead, 'u', 5, 'user_message', JSON.stringify({ text: '@Quick fix', mentions: [mention] }));
  const { items } = await rpc(engine, 'chat.transcript', { sessionId: lead });

  expect(items?.find((item) => item.id === 4)).toMatchObject({ slices: [change] });
  expect(items?.find((item) => item.id === 5)).toMatchObject({ mentions: [mention] });
});
});

describe('chat-queue', () => {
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
});

describe('long-messages', () => {
// Messages past the inline limit are kept in `blobs/`: every reader of what was said must still see them.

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

test('a playbook gate card stays open while its run is parked at the gate, and settles as the run is answered, stopped or ended', async () => {
  const { conn, cards } = project();
  const run = (id: string): void => void conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES (?, 'Pick', '{"steps":[{"step_name":"review","step_type":"gate","enabled":true}]}', 'awaiting_gate', 'wf', 'pb', 'thinking', 1, 1)`).run(id);
  const cases = [
    { id: 'parked', sql: 'UPDATE runs SET updated_at = 2 WHERE id = \'parked\'', answer: null },
    { id: 'again', sql: "UPDATE runs SET state = 'active' WHERE id = 'again'; UPDATE runs SET state = 'awaiting_gate' WHERE id = 'again'", answer: 'Gate already resolved' },
    { id: 'approved', sql: "UPDATE runs SET state = 'active' WHERE id = 'approved'", answer: 'Gate already resolved' },
    { id: 'stopped', sql: "UPDATE runs SET state = 'stopped', ended_at = 2 WHERE id = 'stopped'", answer: 'Playbook stopped' },
    { id: 'done', sql: "UPDATE runs SET state = 'completed', ended_at = 2 WHERE id = 'done'", answer: 'Playbook ended' },
  ];
  const posted = cases.map(({ id }) => {
    run(id);
    const sessionId = chat(conn);
    return { sessionId, id: card(conn, sessionId, { tool: 'workflow', action: 'settle_gate',
      gate: { revision: { generation: 0, playbook: { gateStep: 'review', revision: 0 } } }, bindings: [{ kind: 'playbook', id }] }) };
  });
  cards.reconcileAll();
  await tick();
  expect(posted.map(({ id }) => payload(conn, id).state)).toEqual(cases.map(() => 'open'));

  for (const [i, { id, sql, answer }] of cases.entries()) {
    change(conn, 'runs', id, sql);
    await tick();
    expect(payload(conn, posted[i]!.id)).toMatchObject({ state: answer === null ? 'open' : 'settled', answer });
    expect(stateOf(conn, posted[i]!.sessionId)).toBe(answer === null ? 'needs_user' : 'idle');
  }
});

test('a playbook gate card is bound to the gate and revision it was put up at: moving on to the next gate or sending a step back settles it', async () => {
  const { conn, cards } = project();
  const pipeline = JSON.stringify({ steps: ['gate_1', 'gate_2'].map((step_name) => ({ step_name, step_type: 'gate', enabled: true })) });
  conn.db.prepare(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_id, workflow_slug, workflow_kind, created_at, updated_at)
    VALUES ('run', 'Pick', ?, 'awaiting_gate', 'wf', 'pb', 'thinking', 1, 1)`).run(pipeline);
  const dispatch = (step: string, attempt: number, outcome: string): string =>
    `INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, created_at, updated_at) VALUES ('${step}-${attempt}', 'run', '${step}', 'gate', ${attempt}, 'ended', '${outcome}', 1, 1)`;
  const gateCard = (gateStep: string, revision: number): number => card(conn, chat(conn), {
    tool: 'workflow', action: 'settle_gate', bindings: [{ kind: 'playbook', id: 'run' }], gate: { revision: { generation: 0, playbook: { gateStep, revision } } },
  });
  const states = (...ids: number[]) => ids.map((id) => payload(conn, id).answer ?? 'open');

  const first = gateCard('gate_1', 0);
  cards.reconcileAll();
  await tick();
  expect(states(first)).toEqual(['open']);

  change(conn, 'runs', 'run', dispatch('gate_1', 1, 'succeeded')); // approved: now parked at gate_2
  const second = gateCard('gate_2', 0);
  cards.reconcileAll();
  await tick();
  expect(states(first, second)).toEqual(['Gate already resolved', 'open']);

  // sent back from gate_2: gate_1 (approved for the output now redone) and gate_2 both run again, so both are at revision 1
  change(conn, 'runs', 'run', "UPDATE step_dispatches SET outcome = 'revised' WHERE run_id = 'run'");
  const third = gateCard('gate_1', 1);
  cards.reconcileAll();
  await tick();
  expect(states(second, third)).toEqual(['Gate already resolved', 'open']);
});

test('a legacy standalone-agent or knowledge-pack card still open when the engine starts is settled as retired, never run, and its chat stops waiting', async () => {
  const { conn, cards } = project();
  const sessionId = chat(conn);
  const removal = card(conn, sessionId, { tool: 'agent', action: 'remove', bindings: [{ kind: 'agent', id: 'Scout' }], args: { names: ['Scout'] } });
  const reset = card(conn, sessionId, { tool: 'agent', action: 'reset', args: { name: 'Reviewer' } });
  const packs = card(conn, sessionId, { tool: 'knowledge', action: 'remove_packs', bindings: [{ kind: 'knowledge_pack', id: 'old-pack' }], args: { packs: ['old-pack'] } });

  const other = chat(conn);
  conn.db.exec(`INSERT INTO slices (id, title, position, hold_code, hold_message, hold_since, created_at, updated_at)
    VALUES ('checks', 'Check', 1, 'owner_requested', 'Checks not ruled: Docs', 1, 1, 1),
           ('gate', 'Gate', 2, 'waiting_owner', 'Wait', 1, 1, 1)`);
  const settle = (sliceId: string, decision: string) => card(conn, other, {
    tool: 'slice_run', action: 'settle', args: { sliceId, decision }, gate: holdGate(conn, sliceId),
  });
  const signOff = settle('checks', 'allow');
  const retry = settle('checks', 'switch');
  const gate = settle('gate', 'approve');

  cards.reconcileAll();
  await tick();

  for (const id of [removal, reset]) {
    expect(payload(conn, id)).toMatchObject({ state: 'settled', answer: 'Standalone agents were retired', approval: { settledAt: 777 } });
  }
  expect(payload(conn, signOff)).toMatchObject({ state: 'settled', answer: 'Open the slice to approve checks' });
  expect([payload(conn, retry).state, payload(conn, gate).state, stateOf(conn, other)]).toEqual(['open', 'open', 'needs_user']);
  expect(payload(conn, packs)).toMatchObject({ state: 'settled', answer: 'Knowledge packs were retired', approval: { settledAt: 777 } });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a files delete card stays open while any file it names is there, then settles as already deleted and its chat stops waiting', async () => {
  const { dir, conn, cards } = project();
  mkdirSync(join(dir, 'records', 'qa'), { recursive: true });
  mkdirSync(join(dir, 'uploads'), { recursive: true });
  writeFileSync(join(dir, 'records', 'qa', 'a.png'), 'png');
  writeFileSync(join(dir, 'uploads', 'b.txt'), 'text');
  const sessionId = chat(conn);
  const paths = ['qa/a.png', 'uploads/b.txt'];
  const deletion = card(conn, sessionId, { tool: 'files', action: 'delete', args: { paths }, bindings: paths.map((id) => ({ kind: 'file', id })) });

  rmSync(join(dir, 'records', 'qa', 'a.png'));
  cards.note('file', 'qa/a.png');
  await tick();
  expect([payload(conn, deletion).state, stateOf(conn, sessionId)]).toEqual(['open', 'needs_user']);

  rmSync(join(dir, 'uploads', 'b.txt'));
  cards.note('file', 'uploads/b.txt');
  await tick();
  expect(payload(conn, deletion)).toMatchObject({ state: 'settled', answer: 'Already deleted', approval: { settledAt: 777 } });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a release card settles as the release goes: held back, dismissed, released; a card stranded with no release is dismissed', async () => {
  const { conn, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Ship', position: 1 });
  const sessionId = chat(conn);
  const release = { tool: 'milestone', action: 'release', gate: { revision: { generation: 0 } }, bindings: [{ kind: 'release', id: 'm1' }] };
  const insert = (id: string, state: string, extra = ''): void => change(conn, 'releases', id,
    `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at${extra ? ', version, released_at' : ''})
      VALUES ('${id}', 'm1', '${id}', 'Ship', 't', '${state}', 5, 5${extra})`);
  insert('r1', 'awaiting_gate');
  const heldBack = card(conn, sessionId, { ...release, releaseId: 'r1' });
  const dismissed = card(conn, sessionId, { ...release, releaseId: 'r1' }, { title: 'Again?' });
  change(conn, 'releases', 'r1', `UPDATE releases SET data_json = '{"notYet":true,"notYetNote":"after the demo"}' WHERE id = 'r1'`);
  await tick();
  expect(payload(conn, heldBack)).toMatchObject({ answer: 'Held back: after the demo', releaseOutcome: 'held_back' });
  expect(payload(conn, dismissed).answer).toBe('Held back: after the demo');

  const shipped = card(conn, sessionId, { ...release, releaseId: 'r1' });
  change(conn, 'releases', 'r1', "DELETE FROM releases WHERE id = 'r1'");
  await tick();
  expect(payload(conn, shipped)).toMatchObject({ answer: 'Dismissed', releaseOutcome: 'dismissed' });

  // bound by the milestone with no release open, as a stranded card is: nothing is left to approve, unless one shipped since
  const stranded = card(conn, sessionId, { ...release, releaseId: null });
  cards.note('release', '*');
  await tick();
  expect(payload(conn, stranded)).toMatchObject({ state: 'settled', answer: 'Dismissed', releaseOutcome: 'dismissed' });
  expect(stateOf(conn, sessionId)).toBe('idle');
  const late = card(conn, sessionId, { ...release, releaseId: null });
  insert('r2', 'released', ", 'v3.4.0', 20");
  await tick();
  expect(payload(conn, late)).toMatchObject({ state: 'settled', answer: 'Released v3.4.0', releaseOutcome: 'released' });
});

test('a train release card, bound by the release\'s own id, settles once the train is aborted or released', async () => {
  const { conn } = project();
  const sessionId = chat(conn);
  const insert = (id: string): void => change(conn, 'releases', id, `INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES ('${id}', NULL, '${id}', 'Train', 't', 'awaiting_gate', 5, 5)`);
  const train = (id: string): number => card(conn, sessionId, { tool: 'release', action: 'decide', bindings: [{ kind: 'release', id }], releaseId: id, gate: { revision: { generation: 0 } } });
  insert('t1');
  insert('t2');
  insert('t3');
  const stale = train('t3');
  change(conn, 'releases', 't3', "UPDATE releases SET state = 'running' WHERE id = 't3'; UPDATE releases SET state = 'awaiting_gate' WHERE id = 't3'");
  const aborted = train('t1');
  const shipped = train('t2');
  change(conn, 'releases', 't1', "DELETE FROM releases WHERE id = 't1'");
  await tick();
  expect(payload(conn, stale).state).toBe('settled');
  expect([payload(conn, aborted).answer, payload(conn, shipped).state]).toEqual(['Dismissed', 'open']);
  change(conn, 'releases', 't2', "UPDATE releases SET state = 'released', version = 'v2.0.0', released_at = 20 WHERE id = 't2'");
  await tick();
  expect(payload(conn, shipped)).toMatchObject({ state: 'settled', answer: 'Released v2.0.0' });
  expect(stateOf(conn, sessionId)).toBe('idle');
});

test('a chat keeps waiting while another card is open, a running chat is left to its turn, and plain or unbound cards are never settled', async () => {
  const { conn, cards, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Drop', position: 1 });
  const waiting = chat(conn);
  const running = chat(conn, 'running');
  const remove = { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'm1' }] };
  const settled = [card(conn, waiting, remove), card(conn, running, remove)];
  const askUser = card(conn, waiting, {}, { questionKind: 'choice', approval: undefined });
  const command = card(conn, waiting, { tool: 'command_run', args: { command: 'ls' } });
  roadmap.removeMilestone('m1', 1);
  cards.reconcileAll();
  await tick();
  expect(settled.map((id) => payload(conn, id).state)).toEqual(['settled', 'settled']);
  expect([payload(conn, askUser).state, payload(conn, command).state]).toEqual(['open', 'open']);
  expect([stateOf(conn, waiting), stateOf(conn, running)]).toEqual(['needs_user', 'running']);
});

test('a card put up before bindings were kept on it (pre-M51) binds by what it would run', async () => {
  const { conn, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Board', position: 1 });
  const sessionId = chat(conn);
  const legacy = card(conn, sessionId, { tool: 'slice', action: 'remove', args: { sliceId: 's1' } });
  change(conn, 'slices', 's1', "DELETE FROM slices WHERE id = 's1'");
  await tick();
  expect(payload(conn, legacy)).toMatchObject({ state: 'settled', answer: 'Already removed' });
});

test('reconciling 10,000 chat items seeks only the open cards through items_open_questions, never scanning items', async () => {
  const { conn, blobs, roadmap } = project();
  roadmap.addMilestone({ id: 'm1', title: 'Views', position: 1 });
  roadmap.addSlice({ id: 's1', milestoneId: 'm1', title: 'Board', position: 1 });
  const sessionId = chat(conn);
  conn.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
    INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    SELECT '${sessionId}', 'k' || i, i, CASE WHEN i % 10 = 0 THEN 'question' ELSE 'assistant_message' END,
      CASE WHEN i % 10 = 0 THEN '{"state":"answered"}' ELSE '{"text":"hi"}' END, 1, 1 FROM n`);
  const stands = card(conn, sessionId, { tool: 'slice', action: 'remove', bindings: [{ kind: 'slice', id: 's1' }] });
  const stale = card(conn, sessionId, { tool: 'milestone', action: 'remove', bindings: [{ kind: 'milestone', id: 'gone' }] });

  await withinBudget(conn.db, { maxQueries: 16 }, async (db) => {
    const reconciler = new CardReconciler({ conn: plainConnection(db), bus: { onChange: () => () => undefined }, blobs, targets: () => ({ workflows: null }), now: () => 9 });
    reconciler.reconcileAll();
    await tick();
    reconciler.close();
  });
  expect([payload(conn, stands).state, payload(conn, stale).state]).toEqual(['open', 'settled']);
});
});
