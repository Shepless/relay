import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { backfillQuestionSummaries, backfillToolCallSummaries, BlobStore, ItemPayloads, pruneWorkerItems, sweepOrphanBlobs } from '../index';
import { count, migratedProjectDb, seedProject } from '../project/fixture';
import { plainConnection } from '../roadmap/fixture';

const DAY = 86_400_000;
const LARGE = JSON.stringify({ text: 'x'.repeat(5000) });

let dir = '';
let blobs: BlobStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'relay-blobs-'));
  blobs = new BlobStore(join(dir, 'blobs'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Adds item `id` to `session` (its turn 1 when `turn` is given). */
function addItem(db: DatabaseSync, id: number, session: string, turn: number | null = null, kind = 'message'): void {
  db.prepare('INSERT INTO items (id, session_id, turn_id, item_key, ordinal, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)')
    .run(id, session, turn, `k${id}`, id, kind);
}

/** A finished ACP tool call (as the engine stores one) whose output, `a` and 6000 `é`s, is too large to keep inline. */
const LONG_CALL = JSON.stringify({ toolCallId: 'c9', title: 'npm test', kind: 'execute', status: 'failed', rawOutput: { output: `a${'é'.repeat(6000)}` } });
// 512 bytes would end inside the 256th `é`, so the summary stops before it.
const LONG_CALL_SUMMARY = { callId: 'c9', title: 'npm test', toolKind: 'execute', state: 'failed', rawOutput: `a${'é'.repeat(255)}` };
const inlineOf = (db: DatabaseSync, id: number): unknown => {
  const { payload } = db.prepare('SELECT payload_json AS payload FROM items WHERE id = ?').get(id) as { payload: string | null };
  return payload === null ? null : JSON.parse(payload);
};

test('large payloads go to deduplicated blobs named by item_blobs, and the sweep deletes unreferenced ones without reading items', async () => {
  const db = migratedProjectDb();
  seedProject(db);
  for (const id of [10, 11, 12]) addItem(db, id, 'w');
  const payloads = new ItemPayloads(plainConnection(db), blobs, () => 2);

  payloads.write(10, '{"small":true}');
  payloads.write(11, LARGE);
  payloads.write(12, LARGE);
  expect(count(db, 'items', 'id IN (11, 12) AND payload_json IS NULL')).toBe(2);
  expect(db.prepare('SELECT DISTINCT hash, size_bytes FROM item_blobs WHERE item_id IN (11, 12)').all()).toHaveLength(1);
  expect(blobs.list()).toHaveLength(1); // two items, one blob
  expect([payloads.read(10), payloads.read(12)]).toEqual(['{"small":true}', LARGE]);

  const checkOutput = blobs.put('check output '.repeat(400)).hash;
  db.prepare('UPDATE check_runs SET output_hash = ? WHERE id = 1').run(checkOutput);
  const mailBody = blobs.put('a long report '.repeat(400)).hash;
  db.prepare('UPDATE agent_mail SET body_hash = ? WHERE id = 1').run(mailBody);
  db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('rh', 'Run', '[]', 'done', 1, 1)");
  const handoff = blobs.put('step handoff '.repeat(400)).hash;
  db.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, handoff_blob_hash, created_at, updated_at) VALUES ('dh', 'rh', 'build', 'agent', 'done', ?, 1, 1)").run(handoff);
  const stray = blobs.put('left by a failed write '.repeat(400)).hash;
  payloads.write(11, '{}'); // item 11 shrinks back inline; item 12 still holds the shared blob

  // One query over every blob on disk; its plan (checked by the budget) may walk only its own candidate list, so it
  // reaches item_blobs, check_runs and agent_mail by index and never names items.
  const swept = await withinBudget(db, { maxQueries: 1, allowScans: { c: 'the candidate hashes themselves' } }, (counted) =>
    sweepOrphanBlobs(plainConnection(counted), blobs),
  );
  expect(swept).toBe(1);
  expect(blobs.list().sort()).toEqual([checkOutput, mailBody, handoff, blobs.put(LARGE).hash].sort());
  expect(blobs.list()).not.toContain(stray);

  // Removing the mail reference frees its blob on the next sweep while check_runs and item_blobs keep theirs.
  db.exec('DELETE FROM agent_mail WHERE id = 1');
  expect(sweepOrphanBlobs(plainConnection(db), blobs)).toBe(1);
  expect(blobs.list().sort()).toEqual([checkOutput, handoff, blobs.put(LARGE).hash].sort());
  db.exec('DELETE FROM step_dispatches');
  expect(sweepOrphanBlobs(plainConnection(db), blobs)).toBe(1);
  expect(blobs.list()).not.toContain(handoff);

  // The project's limit decides: 3000 bytes stays inline under the default 4096 and goes to a blob under 2048.
  const middling = JSON.stringify({ text: 'm'.repeat(3000) });
  payloads.write(10, middling);
  expect(count(db, 'item_blobs', 'item_id = 10')).toBe(0);
  db.exec('UPDATE project_settings SET inline_payload_max_bytes = 2048');
  payloads.write(10, middling);
  expect([count(db, 'item_blobs', 'item_id = 10'), payloads.read(10)]).toEqual([1, middling]);
  expect(() => payloads.write(99, '{}')).toThrow(/No such item: 99/);
});

test('the sweep keeps a checkpoint blob while any architecture snapshot names it, and deletes it after the last one goes', () => {
  const db = migratedProjectDb();
  const kept = blobs.put('verified replies '.repeat(400)).hash;
  blobs.put('replaced replies '.repeat(400));
  const save = db.prepare(`INSERT INTO architecture_snapshots
    (id, commit_sha, window_days, file_count, health_pct, watch_pct, trouble_pct, trouble_count, watch_count, cycle_count, outdated_doc_count, snapshot_json, scanned_at)
    VALUES (?, 'abc', 30, 1, 100, 0, 0, 0, 0, 0, 0, ?, 1)`);
  for (const id of ['a', 'b']) save.run(id, JSON.stringify({ review: { completedPasses: { replyHash: kept } } }));

  expect(sweepOrphanBlobs(plainConnection(db), blobs)).toBe(1);
  db.exec("DELETE FROM architecture_snapshots WHERE id = 'a'");
  expect(sweepOrphanBlobs(plainConnection(db), blobs, [kept])).toBe(0);
  expect(blobs.list()).toEqual([kept]);
  db.exec("UPDATE architecture_snapshots SET snapshot_json = json_remove(snapshot_json, '$.review.completedPasses')");
  expect(sweepOrphanBlobs(plainConnection(db), blobs, [kept])).toBe(1);
  expect(blobs.list()).toEqual([]);
});

test('the sweep keeps a blob while any audit slot names it, and deletes it after the last one goes', () => {
  const db = migratedProjectDb();
  const kept = blobs.put('slot replies '.repeat(400)).hash;
  blobs.put('orphan replies '.repeat(400));
  const save = db.prepare('INSERT INTO architecture_audit_slots (window_days, slot_key, plan_id, blob_hash) VALUES (30, ?, ?, ?)');
  for (const slot of ['a', 'b']) save.run(slot, 'p'.repeat(64), kept);

  expect(sweepOrphanBlobs(plainConnection(db), blobs)).toBe(1);
  db.exec("DELETE FROM architecture_audit_slots WHERE slot_key = 'a'");
  expect(sweepOrphanBlobs(plainConnection(db), blobs, [kept])).toBe(0);
  expect(blobs.list()).toEqual([kept]);
  db.exec('DELETE FROM architecture_audit_slots');
  expect(sweepOrphanBlobs(plainConnection(db), blobs, [kept])).toBe(1);
  expect(blobs.list()).toEqual([]);
});

test('a streaming payload stays inline whatever its size, and each write sweeps the blob it replaced unless another item names it', () => {
  const db = migratedProjectDb();
  seedProject(db);
  for (const id of [10, 11]) addItem(db, id, 'w');
  const payloads = new ItemPayloads(plainConnection(db), blobs);
  const revision = (n: number): string => JSON.stringify({ text: `${n} ${'r'.repeat(5000)}` });

  payloads.write(10, revision(1), { streaming: true });
  expect([blobs.list(), payloads.read(10)]).toEqual([[], revision(1)]);
  for (const n of [2, 3, 4]) payloads.write(10, revision(n));
  expect([blobs.list(), payloads.read(10)]).toEqual([[blobs.put(revision(4)).hash], revision(4)]);

  payloads.write(11, revision(4)); // shares item 10's blob
  payloads.write(10, '{}');
  expect(blobs.list()).toEqual([blobs.put(revision(4)).hash]);
  payloads.write(11, revision(5), { streaming: true });
  expect(blobs.list()).toEqual([]);
});

test('retention pruning deletes aged worker items and their blobs, keeping Lead chats, recent runs, turns, tokens and file changes', async () => {
  const db = migratedProjectDb();
  seedProject(db); // run r1 with worker session w (turn 1, item 1, file change), led by Lead session `lead`
  db.exec(`
    DELETE FROM item_blobs; -- the seed's blob has no file
    UPDATE project_settings SET worker_retention_days = 7;
    UPDATE runs SET ended_at = 0 WHERE id = 'r1';
    UPDATE turns SET input_tokens = 900 WHERE id = 1;
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('r2', 'Later', '[]', 'done', 1, 1, ${5 * DAY});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d2', 'r2', 'build', 'agent', 'done', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('w2', 'Coder', 'codex', 'd2', 'done', 1, 1);
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r3', 'Still going', '[]', 'running', 0, 0);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('d3', 'r3', 'build', 'agent', 'running', 0, 0);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES ('w3', 'Coder', 'codex', 'd3', 'running', 0, 0);
  `);
  addItem(db, 2, 'w', 1);
  addItem(db, 3, 'lead');
  addItem(db, 4, 'w2');
  addItem(db, 5, 'w3');
  const payloads = new ItemPayloads(plainConnection(db), blobs);
  payloads.write(1, JSON.stringify({ only: 'w'.repeat(5000) }));
  payloads.write(2, LARGE);
  payloads.write(3, LARGE); // the Lead chat shares item 2's blob
  const workerOnly = blobs.list().filter((hash) => hash !== blobs.put(LARGE).hash);

  // Day 8: r1 ended 8 days ago (past the 7-day setting), r2 only 3, and r3, begun on day 0, has not ended.
  // BEGIN, three statements, COMMIT, one sweep.
  const pruned = await withinBudget(
    db,
    { maxQueries: 6, allowScans: { h: 'the walk over sessions still holding items, one index seek each', a: 'the session ids', c: 'the candidate hashes' } },
    (counted) => pruneWorkerItems(plainConnection(counted), blobs, 8 * DAY),
  );

  expect(pruned).toEqual({ sessions: 1, items: 2, blobs: 1 });
  expect(count(db, 'items', "session_id = 'w'")).toBe(0);
  expect(['lead', 'w2', 'w3'].map((session) => count(db, 'items', `session_id = '${session}'`))).toEqual([1, 1, 1]);
  expect(blobs.list()).not.toContain(workerOnly[0]);
  expect(payloads.read(3)).toBe(LARGE);
  expect(db.prepare("SELECT count(*) AS sessions FROM sessions WHERE id = 'w'").get()).toEqual({ sessions: 1 });
  expect(db.prepare('SELECT input_tokens FROM turns WHERE id = 1').get()).toEqual({ input_tokens: 900 });
  expect(count(db, 'file_changes', 'turn_id = 1')).toBe(1);
  expect(pruneWorkerItems(plainConnection(db), blobs, 8 * DAY)).toEqual({ sessions: 0, items: 0, blobs: 0 });
});

test('an externalized tool call keeps a clipped summary inline while read returns its whole payload; other kinds keep none', () => {
  const db = migratedProjectDb();
  seedProject(db);
  addItem(db, 10, 'w', null, 'tool_call');
  addItem(db, 11, 'w');
  const payloads = new ItemPayloads(plainConnection(db), blobs);
  const contentCall = JSON.stringify({ callId: 'c12', title: 'git push', toolKind: 'execute', state: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'refused '.repeat(700) } }] });

  payloads.write(10, LONG_CALL);
  payloads.write(11, LARGE);
  expect([inlineOf(db, 10), inlineOf(db, 11), payloads.read(10)]).toEqual([LONG_CALL_SUMMARY, null, LONG_CALL]);
  payloads.write(10, contentCall);
  expect(inlineOf(db, 10)).toEqual({ callId: 'c12', title: 'git push', toolKind: 'execute', state: 'failed',
    rawOutput: 'refused '.repeat(64) });
  // A command can make a title as long as the output: the summary keeps no more of it than of the output.
  payloads.write(10, JSON.stringify({ callId: 'c13', title: `run ${'é'.repeat(5000)}`, toolKind: 'execute', state: 'failed' }));
  expect(inlineOf(db, 10)).toEqual({ callId: 'c13', title: `run ${'é'.repeat(254)}`, toolKind: 'execute', state: 'failed' });
  payloads.write(10, '{"toolCallId":"c9","status":"completed"}'); // small again: the payload itself is inline
  expect([inlineOf(db, 10), count(db, 'item_blobs', 'item_id = 10')]).toEqual([{ toolCallId: 'c9', status: 'completed' }, 0]);
});

test('the backfill summarises blob-held tool calls lacking a summary once, keeping updated_at, then costs one lookup', async () => {
  const db = migratedProjectDb();
  seedProject(db);
  addItem(db, 10, 'w', null, 'tool_call');
  addItem(db, 11, 'w');
  const payloads = new ItemPayloads(plainConnection(db), blobs, () => 7);
  payloads.write(10, LONG_CALL);
  payloads.write(11, LARGE);
  db.exec('UPDATE items SET payload_json = NULL WHERE id = 10'); // as a store written before summaries were kept
  const reads = vi.spyOn(blobs, 'read');

  backfillToolCallSummaries(plainConnection(db), blobs);
  expect([inlineOf(db, 10), inlineOf(db, 11), reads.mock.calls.length]).toEqual([LONG_CALL_SUMMARY, null, 1]);
  expect(db.prepare('SELECT updated_at FROM items WHERE id = 10').get()).toEqual({ updated_at: 7 });
  await withinBudget(db, { maxQueries: 1 }, (counted) => backfillToolCallSummaries(plainConnection(counted), blobs));
  expect(reads).toHaveBeenCalledTimes(1);
});

/** An approval card too large to keep inline, asked by the owner to be claimed once answered. */
const card = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  sessionUpdate: 'question', title: 'Remove slice?', questionKind: 'approval', state: 'open', answer: null,
  binding: { kind: 'slice', id: 's1' }, approval: { tool: 'slice', args: { note: 'x'.repeat(5000) } }, ...extra,
});
const CARD_SUMMARY = { title: 'Remove slice?', questionKind: 'approval', state: 'open', binding: { kind: 'slice', id: 's1' }, approval: {} };
// Migration 018's predicate, spelled as readers spell it so the partial index serves the list.
const OPEN_CARDS = `SELECT id FROM items INDEXED BY items_open_questions WHERE kind = 'question' AND (payload_json IS NULL
  OR NOT json_valid(payload_json) OR json_extract(payload_json, '$.state') IS NULL OR json_extract(payload_json, '$.state') = 'open')`;

test('a blob-held question card keeps a summary inline, so open cards are listed exactly without reading its blob', () => {
  const db = migratedProjectDb();
  seedProject(db);
  for (const id of [10, 11]) addItem(db, id, 'w', null, 'question');
  const payloads = new ItemPayloads(plainConnection(db), blobs);
  const settled = card({ state: 'answered', answer: 'Remove slice', answeredBy: 7 });
  payloads.write(10, card());
  payloads.write(11, settled);
  const reads = vi.spyOn(blobs, 'read');

  expect(db.prepare(OPEN_CARDS).all()).toEqual([{ id: 10 }]);
  expect([inlineOf(db, 10), inlineOf(db, 11)]).toEqual([CARD_SUMMARY, { ...CARD_SUMMARY, state: 'answered', answeredBy: 7 }]);
  expect(reads).not.toHaveBeenCalled();
  expect([payloads.read(10), payloads.read(11)]).toEqual([card(), settled]);
});

test('the backfill summarises blob-held question cards lacking a summary once, keeping updated_at', async () => {
  const db = migratedProjectDb();
  seedProject(db);
  addItem(db, 10, 'w', null, 'question');
  new ItemPayloads(plainConnection(db), blobs, () => 7).write(10, card());
  db.exec('UPDATE items SET payload_json = NULL WHERE id = 10'); // as a store written before summaries were kept
  const reads = vi.spyOn(blobs, 'read');

  backfillQuestionSummaries(plainConnection(db), blobs);
  expect(inlineOf(db, 10)).toEqual(CARD_SUMMARY);
  expect(db.prepare('SELECT updated_at FROM items WHERE id = 10').get()).toEqual({ updated_at: 7 });
  await withinBudget(db, { maxQueries: 1 }, (counted) => backfillQuestionSummaries(plainConnection(counted), blobs));
  expect(reads).toHaveBeenCalledTimes(1);
});

test('recently put or read blobs are served from memory, the least recently used leave past capacity, and remove forgets one', () => {
  const store = new BlobStore(join(dir, 'blobs'), 25);
  const onDisk = (hash: string): string => join(dir, 'blobs', hash.slice(0, 2), hash);
  const [a, b, c] = ['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10)].map((content) => store.put(content).hash) as [string, string, string];
  // 30 bytes put into 25: a, the least recently used, left the cache when c arrived.
  for (const hash of [a, b, c]) rmSync(onDisk(hash)); // from here on only memory can answer
  expect(() => store.read(a)).toThrow(/ENOENT/);
  expect(store.read(b)).toBe('b'.repeat(10)); // b is now the most recently used, so c goes next
  store.put('d'.repeat(10));
  expect(() => store.read(c)).toThrow(/ENOENT/);
  expect(store.read(b)).toBe('b'.repeat(10));

  // A read from disk is cached too, and remove drops it from memory as well as from the disk.
  const e = new BlobStore(join(dir, 'blobs')).put('e'.repeat(10)).hash;
  expect(store.read(e)).toBe('e'.repeat(10));
  rmSync(onDisk(e));
  expect(store.read(e)).toBe('e'.repeat(10));
  store.remove(e);
  expect(() => store.read(e)).toThrow(/ENOENT/);
});
