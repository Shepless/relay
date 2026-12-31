import { RPC_CATALOG, type EngineToServer, type SessionId } from '@relay-v3/contract';
import { sweepOrphanBlobs } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { addModelSwitch, handoffBlob, handoffSummary, handoffSummaryWithMeta, prepareHandoff, stageHandover, type HandoffSource } from './chat-items';
import { ChatReads } from './chat-reads';
import { LEAD_CHAT, rpc, seedMigratedChat, seedPrimaryLead, testEngine } from './fixture';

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
