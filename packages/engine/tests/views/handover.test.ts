import type { SessionId } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, migrate, openConnection, openProjectDatabase, PROJECT_MIGRATIONS, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { assembleEngine, waitUntil } from '../_helpers/assembled';
import { tempRepo } from '../_helpers/git';
import { addSlice, testProject } from '../_helpers/pipeline';
import { seedPrimaryLead } from '../_helpers/views';
import { makeSessionDir, sessionRuntimeRoot, sweepSessionRuntime } from '../../src/acp/runtime-dir';
import { ArchifyStore } from '../../src/architecture/archify-store';
import { keepMail } from '../../src/pipeline/mail';
import { LEAD_CHAT } from '../../src/pipeline/playbook-runner';
import { ToolServer } from '../../src/tools/server';
import { stageHandover } from '../../src/views/chat-items';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { assertDeletableChats, ChatWrites, findReply, recordReply } from '../../src/views/chat-writes';
import { commitHandover, conversationMark, type Cutover, handoverPreamble, reserveHandover, settleHandover } from '../../src/views/handover-cutover';
import { deferHandoverSuggestion, handoverHealth } from '../../src/views/handover-health';
import { recoverHandovers } from '../../src/views/handover-recovery';
import { handoverEnvelope, handoverSnapshot, HandoverTooLargeError, snapshotRevision } from '../../src/views/handover-snapshot';

describe('handover-cutover', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const id = (letter: string): string => `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`;
const [A, B, C] = [id('a'), id('b'), id('c')];

/** A project whose primary Lead chat `A` owns one of everything that must follow it. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-cutover-'));
  dirs.push(dir);
  const conn = testProject();
  const blobs = new BlobStore(dir);
  addSlice(conn, 'live', 'queued');
  addSlice(conn, 'gone', 'released');
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, speed, title, is_primary_lead, draft_text, draft_revision, state, external_thread_id, created_at, updated_at)
      VALUES ('${A}', 'Lead', 'claude', 'opus', 'high', 'fast', 'Lead', 1, 'unsent', 3, 'idle', 'thread-a', 1, 1);
    INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${A}', 1, 'owner', 'done', 1);
    UPDATE slices SET queued_by_session_id = '${A}';
    INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at) VALUES
      ('play', '${A}', 'Research', '{}', 'running', 'thinking', 1, 1, NULL),
      ('trial', '${A}', 'A/B', '{"card":{"state":"done","decision":null}}', 'done', 'delivery', 1, 1, 2),
      ('old', '${A}', 'Old', '{}', 'done', 'thinking', 1, 1, 2);
    INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('review', 'rev', 1, '{}'), ('landing', 'land', 1, '{"milestoneId":"m1"}');
    INSERT INTO lead_watch (kind, work_key, session_id) VALUES ('review', 'rev', '${A}'), ('landing', 'land', '${A}');
    INSERT INTO chat_reminders (id, session_id, note, due_at, enabled, fire_count, created_at, updated_at) VALUES
      ('on', '${A}', 'Check CI', 99, 1, 2, 1, 1), ('off', '${A}', 'Done', NULL, 0, 1, 1, 1);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, read_at) VALUES ('${A}', 'report', 'unread', 1, NULL), ('${A}', 'report', 'read', 1, 2)`);
  const card = conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'notice', '{"noticeKind":"x"}', 1, 1) RETURNING id`);
  const ids = ['playbook:play', 'abtest:trial', 'architecture:rev', 'playbook:old'].map((key, at) => (card.get(A, key, at + 1) as { id: number }).id);
  const blob = blobs.put('{"noticeKind":"big"}');
  conn.prepare('INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)').run(ids[0] as number, blob.hash, blob.sizeBytes);
  return { conn, blobs };
}

type Project = ReturnType<typeof project>;

const guards = ({ blobs, conn }: Project, sessionId: string) => ({
  sessionId, busy: () => false, readBlob: (hash: string) => blobs.read(hash), now: 100,
  draftRevision: (conn.prepare('SELECT draft_revision AS n FROM sessions WHERE id = ?').get(sessionId) as { n: number }).n,
});

/** Reserves the handover of `from` and readies all the commit needs, as the runner does before it. */
function prepared(p: Project, from: string, to: string, requestId: string): Cutover {
  reserveHandover(p.conn, { ...guards(p, from), requestId, previousRequestId: null });
  const said = { focus: 'Ship it', decisions: 'x'.repeat(2500), deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' };
  const text = handoverEnvelope({ from, to, capturedAt: 100, sourceOrdinal: 4, snapshot: {} as never, conversation: said });
  const brief = stageHandover(p.blobs, { from: from as never, capturedAt: 100, sourceMode: 'fork' }, text);
  return {
    ...guards(p, from), requestId, successorId: to, mark: conversationMark(p.conn, from), revision: snapshotRevision(p.conn, from, 100), brief, sourceMode: 'fork',
  };
}

const TABLES = ['sessions', 'items', 'item_blobs', 'slices', 'runs', 'lead_watch', 'chat_reminders', 'agent_mail', 'lead_handover'];
const dump = (conn: SqlConnection): unknown => TABLES.map((table) => conn.db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all());
const all = (conn: SqlConnection, sql: string): unknown[] => conn.db.prepare(sql).all();

test('the commit swaps the chats and moves every live address, leaving history behind', () => {
  const p = project();
  p.conn.db.exec(`CREATE TEMP TRIGGER watch_successor AFTER INSERT ON sessions BEGIN
    INSERT INTO lead_watch (kind, work_key, session_id) VALUES ('review', 'rev', new.id);
  END`);
  expect(commitHandover(p.conn, prepared(p, A, B, 'r1'))).toBe('committed');

  expect(all(p.conn, `SELECT id, agent_name AS agent, is_primary_lead AS lead, state, ended_at AS ended, archived_at AS archived, draft_text AS draft, draft_revision AS rev,
      runner_kind AS runner, model_id AS model, effort, speed, external_thread_id AS thread FROM sessions ORDER BY id`)).toEqual([
    { id: A, agent: 'Lead history', lead: 0, state: 'closed', ended: 100, archived: 100, draft: '', rev: 4, runner: 'claude', model: 'opus', effort: 'high', speed: 'fast', thread: 'thread-a' },
    { id: B, agent: 'Lead', lead: 1, state: 'idle', ended: null, archived: null, draft: 'unsent', rev: 3, runner: 'claude', model: 'opus', effort: 'high', speed: 'fast', thread: null },
  ]);
  expect(all(p.conn, `SELECT item_key AS key, ordinal FROM items WHERE session_id = '${B}' ORDER BY ordinal`)).toEqual([
    { key: 'lead_handover', ordinal: 1 }, { key: 'playbook:play', ordinal: 2 }, { key: 'abtest:trial', ordinal: 3 }, { key: 'architecture:rev', ordinal: 4 },
  ]);
  expect(all(p.conn, `SELECT count(*) AS n FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id WHERE i.session_id = '${B}'`)).toEqual([{ n: 2 }]);
  expect(all(p.conn, `SELECT count(*) AS n FROM items WHERE session_id = '${A}'`)).toEqual([{ n: 4 }]);
  expect(all(p.conn, 'SELECT id, queued_by_session_id AS chat, updated_at AS at FROM slices ORDER BY id'))
    .toEqual([{ id: 'gone', chat: A, at: 1 }, { id: 'live', chat: B, at: 1 }]);
  expect(all(p.conn, 'SELECT id, lead_session_id AS chat FROM runs ORDER BY id'))
    .toEqual([{ id: 'old', chat: A }, { id: 'play', chat: B }, { id: 'trial', chat: B }]);
  expect(all(p.conn, 'SELECT kind, work_key, session_id AS chat FROM lead_watch ORDER BY kind')).toEqual([
    { kind: 'landing', work_key: 'land', chat: B }, { kind: 'review', work_key: 'rev', chat: B },
  ]);
  expect(all(p.conn, 'SELECT id, session_id AS chat, due_at AS due, fire_count AS fired FROM chat_reminders ORDER BY id'))
    .toEqual([{ id: 'off', chat: A, due: null, fired: 1 }, { id: 'on', chat: B, due: 99, fired: 2 }]);
  expect(all(p.conn, 'SELECT body, recipient_session_id AS chat FROM agent_mail ORDER BY id'))
    .toEqual([{ body: 'unread', chat: B }, { body: 'read', chat: A }]);
  expect(handoverPreamble(p.conn, (hash) => p.blobs.read(hash), B)).toContain('"focus":"Ship it"');
  expect(all(p.conn, 'PRAGMA synchronous')).toEqual([{ synchronous: 1 }]);
});

test.each([
  ['demoting the old chat', 'BEFORE UPDATE OF is_primary_lead ON sessions'],
  ['adding the successor', 'BEFORE INSERT ON sessions'],
  ['taking the draft', 'BEFORE UPDATE OF draft_text ON sessions'],
  ['adding the brief', "BEFORE INSERT ON items WHEN new.kind = 'lead_handover'"],
  ['copying a card', "BEFORE INSERT ON items WHEN new.kind = 'notice'"],
  ['keeping a blob', 'BEFORE INSERT ON item_blobs'],
  ['moving runs', 'BEFORE UPDATE ON runs'],
  ['moving slices', 'BEFORE UPDATE ON slices'],
  ['moving watches', 'BEFORE UPDATE ON lead_watch'],
  ['moving reminders', 'BEFORE UPDATE ON chat_reminders'],
  ['moving mail', 'BEFORE UPDATE ON agent_mail'],
  ['committing the link', "BEFORE UPDATE ON lead_handover WHEN new.phase = 'committed'"],
])('a failure while %s changes nothing', (_what, event) => {
  const p = project();
  const cutover = prepared(p, A, B, 'r1');
  const before = dump(p.conn);
  p.conn.db.exec(`CREATE TEMP TRIGGER boom ${event} BEGIN SELECT raise(ABORT, 'boom'); END`);

  expect(() => commitHandover(p.conn, cutover)).toThrow('boom');
  expect(dump(p.conn)).toEqual(before);
  expect(all(p.conn, 'PRAGMA synchronous')).toEqual([{ synchronous: 1 }]);
});

test.each([
  ['a cancel that committed first', 'cancelled', (p: Project) => settleHandover(p.conn, A, 'r1', 'cancelled', 1)],
  ['a new message', 'changed', (p: Project) => p.conn.db.exec(
    `INSERT INTO items (session_id, item_key, ordinal, kind, created_at, updated_at) VALUES ('${A}', 'm', 9, 'assistant_message', 1, 1)`)],
  ['a saved draft', 'draft_changed', (p: Project) => p.conn.db.exec('UPDATE sessions SET draft_revision = 9')],
  ['an answer awaiting execution alongside an open card', 'needs_owner', (p: Project) => p.conn.db.exec(
    `INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${A}', 'question:pending', 6, 'question', '{"state":"answered","approval":{}}', 1, 1)`)],
  ['a skipped blob approval awaiting execution alongside an open card', 'needs_owner', (p: Project) => {
    const { id } = p.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, created_at, updated_at)
      VALUES (?, 'question:pending', 8, 'question', 1, 1) RETURNING id`).get(A) as { id: number };
    new ItemPayloads(p.conn, p.blobs, () => 10).write(id, JSON.stringify({ state: 'skipped', approval: { note: 'x'.repeat(9000) } }));
  }],
  ['a queued turn', 'queued', (p: Project) => p.conn.db.exec(
    `INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${A}', 2, 'system', 'queued', 1)`)],
])('%s stops the commit', (_what, reason, happen) => {
  const p = project();
  p.conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 'question:ship', 7, 'question', '{"title":"Ship?","state":"open"}', 1, 1)`).run(A);
  const cutover = prepared(p, A, B, 'r1');
  happen(p);
  const before = dump(p.conn);
  expect(() => commitHandover(p.conn, cutover)).toThrow(expect.objectContaining({ reason }) as Error);
  expect(dump(p.conn)).toEqual(before);
});

test('live facts that moved are reported stale, writing nothing', () => {
  const p = project();
  const cutover = prepared(p, A, B, 'r1');
  p.conn.db.exec("UPDATE slices SET title = 'Renamed' WHERE id = 'live'");
  const before = dump(p.conn);
  expect(commitHandover(p.conn, cutover)).toBe('stale');
  expect(dump(p.conn)).toEqual(before);
});

const card = { title: 'Remove?', questionKind: 'approval', state: 'open', binding: { kind: 'slice', id: 'live' },
  approval: { tool: 'slice', action: 'remove', args: { note: 'x'.repeat(9000) }, approveLabel: 'Remove' } };

test('a chain A to B to C keeps linked history read-only and lets the owner answer each transferred card once', () => {
  const p = project();
  const reads = new ChatReads(p.conn, (hash) => p.blobs.read(hash));
  p.conn.prepare("UPDATE sessions SET state = 'needs_user' WHERE id = ?").run(A);
  const payloads = new ItemPayloads(p.conn, p.blobs, () => 10);
  const add = p.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, created_at, updated_at)
    VALUES (?, 1, ?, ?, 'question', 1, 1) RETURNING id`);
  const question = (add.get(A, 'question:choice', 5) as { id: number }).id;
  const approval = (add.get(A, 'question:remove', 6) as { id: number }).id;
  payloads.write(question, JSON.stringify({ title: 'Which view?', state: 'open' }));
  const expectBlocked = () => {
    expect(reads.item(A).chat.handover?.health?.blockedBy).toBe('needs_owner');
    expect(() => reserveHandover(p.conn, { ...guards(p, A), requestId: 'blocked', previousRequestId: null }))
      .toThrow(expect.objectContaining({ reason: 'needs_owner' }) as Error);
  };
  payloads.write(approval, JSON.stringify(card));
  p.conn.db.exec("UPDATE runs SET state = 'awaiting_gate' WHERE id = 'play'");
  expectBlocked();
  p.conn.db.exec("UPDATE runs SET state = 'running' WHERE id = 'play'");
  const hide = p.conn.prepare('UPDATE items SET hidden = ? WHERE id = ?');
  hide.run(1, approval);
  expectBlocked();
  hide.run(0, approval);
  expect(reads.item(A).chat.handover?.health?.blockedBy).toBeNull();
  p.conn.prepare("INSERT INTO inbox_state (kind, entity_id, occurrence, snoozed_until) VALUES ('approval', ?, '10:2', 500)").run(String(approval));
  commitHandover(p.conn, prepared(p, A, B, 'r1'));
  commitHandover(p.conn, prepared(p, B, C, 'r2'));

  expect(all(p.conn, 'SELECT source, target FROM lead_handover ORDER BY source')).toEqual([{ source: A, target: B }, { source: B, target: C }]);
  expect(all(p.conn, `SELECT count(*) AS n FROM slices WHERE queued_by_session_id = '${C}'`)).toEqual([{ n: 1 }]);
  const writes = new ChatWrites(p.conn, new ChatQueue(p.conn, p.blobs, () => 1), () => 1);
  expect(reads.item(C).chat.state).toBe('waiting');
  for (const chat of [A, B]) {
    expect(reads.item(chat).chat).toMatchObject({ role: 'Lead history', done: true, isPrimaryLead: false });
    expect(() => assertDeletableChats(p.conn, [chat])).toThrow('kept as history');
    expect(() => writes.open({ kind: 'resume', sessionId: chat as never, mode: 'resume' })).toThrow('only be read');
    expect(() => writes.update({ set: 'archived', sessionId: chat as never, archived: false })).toThrow('only be read');
    expect(() => writes.send({ kind: 'message', sessionId: chat as never, text: 'late' })).toThrow('only be read');
  }
  expect(all(p.conn, `SELECT id, session_id, turn_id, revision FROM items WHERE kind = 'question' ORDER BY ordinal`))
    .toEqual([question, approval].map((id) => ({ id, session_id: C, turn_id: 1, revision: 2 })));
  expect(all(p.conn, `SELECT snoozed_until FROM inbox_state AS s JOIN items AS i ON s.entity_id = CAST(i.id AS TEXT)
    JOIN item_blobs AS b ON b.item_id = i.id WHERE s.occurrence = i.updated_at || ':' || i.revision`)).toEqual([{ snoozed_until: 500 }]);
  expect(JSON.parse(payloads.read(approval) ?? 'null')).toEqual(card);
  answerOnce(p.conn, writes, payloads, question, approval);
});

function answerOnce(conn: SqlConnection, writes: ChatWrites, payloads: ItemPayloads, question: number, approval: number) {
  const answer = { kind: 'answer', sessionId: C as never, cardIds: [question, approval], answers: { 'Which view?': 'Work', 'Remove?': 'Remove' } } as const;
  writes.send(answer);
  expect(() => writes.send(answer)).toThrow('no longer open');
  expect(all(conn, "SELECT session_id, state FROM turns WHERE source = 'answer'")).toEqual([{ session_id: C, state: 'queued' }]);
  expect(JSON.parse(payloads.read(approval) ?? 'null')).toMatchObject({ state: 'answered', answer: 'Remove' });
  expect(all(conn, 'SELECT * FROM inbox_state')).toEqual([]);
}

test('migration-062-upgrade-safe lets the primary answer migrated cards exactly once', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-upgrade-'));
  dirs.push(dir);
  const conn = openConnection(':memory:');
  onTestFinished(() => conn.db.close());
  migrate(conn, PROJECT_MIGRATIONS.slice(0, 61));
  conn.db.exec(`INSERT INTO sessions (id,agent_name,is_primary_lead,runner_kind,state,created_at,updated_at) VALUES
      ('${C}','Lead',1,'claude','idle',1,1), ('${A}','Lead',0,'claude','needs_user',2,2);
    INSERT INTO turns (session_id,ordinal,source,state,created_at) VALUES ('${A}',1,'owner','done',1);
    INSERT INTO items (id,session_id,turn_id,item_key,ordinal,kind,created_at,updated_at) VALUES
      (1,'${A}',1,'question:choice',1,'question',1,1), (2,'${A}',1,'question:remove',2,'question',1,1);`);
  const blobs = new BlobStore(dir);
  const payloads = new ItemPayloads(conn, blobs, () => 10);
  payloads.write(1, JSON.stringify({ title: 'Which view?', state: 'open' }));
  payloads.write(2, JSON.stringify(card));
  conn.db.exec("INSERT INTO inbox_state (kind,entity_id,occurrence,snoozed_until) VALUES ('approval','2','10:2',500)");
  migrate(conn, PROJECT_MIGRATIONS);
  const writes = new ChatWrites(conn, new ChatQueue(conn, blobs, () => 11), () => 11);
  answerOnce(conn, writes, payloads, 1, 2);
});

test('a failed attempt never holds up deleting its chat', () => {
  const p = project();
  p.conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES (?, 'Reviewer', 'claude', 'idle', 1, 1)").run(B);
  p.conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at, finished_at) VALUES (?, 'r', 'failed', 1, 2)").run(B);
  new ChatWrites(p.conn, new ChatQueue(p.conn, p.blobs, () => 1), () => 1).end({ how: 'delete', sessionIds: [B as never] });
  expect(all(p.conn, 'SELECT id FROM sessions')).toEqual([{ id: A }]);
});

test('a chat being handed over may only read, and cancel, through its tools, and a retired one not even that', async () => {
  const tools = new ToolServer({ chat: () => 'ran' });
  const token = tools.grant({ role: 'lead', sessionId: A, dispatchId: null });
  const release = tools.fence(A);
  await expect(tools.call(token, 'chat', { action: 'rename', chatId: B, title: 'x' })).resolves.toMatchObject({ ok: false });
  await expect(tools.call(token, 'chat', { action: 'handover_status', chatId: A })).resolves.toEqual({ ok: true, value: 'ran' });
  release();
  await expect(tools.call(token, 'chat', { action: 'rename', chatId: B, title: 'x' })).resolves.toEqual({ ok: true, value: 'ran' });
  tools.revokeSession(A);
  expect(tools.has(token)).toBe(false);
});

test('a pairing conversation never reaches Lead, keeps its unread reply over a restart, and stays locked once handed off or discarded', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-pair-'));
  dirs.push(dir);
  const P = id('d');
  const p = project();
  onTestFinished(() => p.conn.db.close());
  p.conn.prepare("UPDATE slices SET state = 'planned' WHERE id = 'live'").run();
  p.conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES (?, 'Pair', 'claude', 'running', 5, 50)").run(P);
  p.conn.prepare("INSERT INTO worktree_sessions (session_id, slice_id, created_at) VALUES (?, 'live', 1)").run(P);
  const writes = new ChatWrites(p.conn, new ChatQueue(p.conn, p.blobs, () => 1), () => 1);
  writes.send({ kind: 'message', sessionId: P as never, text: 'edit' });
  const reads = new ChatReads(p.conn, (hash) => p.blobs.read(hash));
  const listed = reads.list({ includeDone: true, archived: 'all' });
  expect([listed.chats.map((chat) => chat.sessionId), listed.running]).toEqual([[A], undefined]);
  expect(reads.sent({}).messages).not.toContain('edit');
  expect(reads.sent({ sessionId: P as never }).messages).toEqual(['edit']);
  // Coordinator, release and playbook mail, and opening Lead, land on A, never on the pairing chat.
  expect(p.conn.prepare(LEAD_CHAT).get()).toEqual({ id: A });
  expect(writes.open({ kind: 'lead' })).toEqual({ sessionId: A });

  // A finished reply marks it unread, and that survives reopening the database.
  p.conn.db.exec(`UPDATE sessions SET state = 'idle' WHERE id = '${P}'`);
  const turn = (p.conn.prepare(`INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, 9, 'owner', 'done', 1) RETURNING id`).get(P) as { id: number }).id;
  p.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, 'r1', 90, 'assistant_message', '{"text":"Done."}', 2, 2)`).run(P, turn);
  const reply = findReply(p.conn, P, turn);
  expect(reply && p.conn.transaction(() => recordReply(p.conn, reply, 'Done.'))).toBe(true);
  const file = join(dir, 'project.db');
  p.conn.db.exec(`VACUUM INTO '${file}'`);
  const reopened = openProjectDatabase(file, () => 1);
  try {
    expect(new ChatReads(reopened, (hash) => p.blobs.read(hash)).item(P).chat.unread).toBe(true);
  } finally {
    reopened.db.close();
  }

  // Handed to Lead, it is locked until unlocked.
  p.conn.db.exec('UPDATE worktree_sessions SET locked_for_lead_at = 7');
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'late' })).toThrow('click Unlock to keep editing');
  p.conn.db.exec('UPDATE worktree_sessions SET locked_for_lead_at = NULL');
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'more' })).not.toThrow();

  // Handing the slice off locks it for good: putting the slice back or deleting it never re-opens it.
  p.conn.db.exec("UPDATE slices SET state = 'queued' WHERE id = 'live'");
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'late' })).toThrow('handed off to review');
  p.conn.db.exec("UPDATE slices SET state = 'planned' WHERE id = 'live'");
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'late' })).toThrow('handed off to review');
  p.conn.db.exec("UPDATE worktree_sessions SET locked_for_lead_at = 8");
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'late' })).toThrow('handed off to review');
  p.conn.db.exec("UPDATE worktree_sessions SET discarded_at = 9");
  expect(() => writes.send({ kind: 'message', sessionId: P as never, text: 'late' })).toThrow('discarded');
  expect(() => writes.update({ set: 'read', sessionId: P as never, upTo: 90 } as never)).not.toThrow();
});

describe('handover recovery after a kill', () => {
  // A real engine restarted over the same `project.db` and `blobs/` after being killed at each point of a handover. A kill
  // inside the commit leaves what a rollback leaves, so it is made by a statement that fails there.

  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const SOURCE = '00000000-0000-4000-8000-00000000000a' as SessionId;
  const NEXT = '00000000-0000-4000-8000-00000000000b' as SessionId;
  const REQUEST = '00000000-0000-4000-8000-0000000000f1';

  /** An engine on a fresh project whose primary Lead chat has one exchange and a report it has not read. */
  function project() {
    const { root, repo, cleanup } = tempRepo();
    cleanups.push(cleanup);
    const prompts: string[] = [];
    /** A turn that never ends: the engine is killed under it. */
    const hang = { turns: false };
    const boot = () => {
      const engine = assembleEngine({
        root, repo,
        onTurn({ prompt }) {
          prompts.push(prompt);
          if (hang.turns) return new Promise<void>(() => undefined);
        },
      });
      // A killed engine's close fails on its closed database.
      cleanups.push(() => engine.close().catch(() => undefined));
      return engine;
    };
    const engine = boot();
    seedPrimaryLead(engine.conn, SOURCE, { model: 'opus', title: 'Lead' });
    engine.conn.db.exec(`INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES ('${SOURCE}', 1, 'owner', 'done', 1);
    INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      VALUES ('${SOURCE}', 1, 'm', 1, 'user_message', '{"text":"Ship it"}', 1, 1)`);
    engine.conn.transaction(() => keepMail(engine.conn, {
      route: 'quick', eventKey: '1'.padStart(64, '0'), to: SOURCE, body: 'The build passed', at: 1,
    }));

    /** The restart, in the order `main.ts` recovers: then the host's snapshots are in and unread mail wakes its chat. */
    const restart = async (killed: ReturnType<typeof boot>) => {
      killed.crashClose();
      sweepSessionRuntime(sessionRuntimeRoot(root));
      const next = boot();
      recoverHandovers(next.conn, next.blobs);
      await next.coordinator.recover();
      next.scheduler.recover();
      return next;
    };
    return { root, engine, prompts, hang, restart };
  }

  type Engine = ReturnType<typeof project>['engine'];

  const one = (engine: Engine, sql: string): unknown => engine.conn.db.prepare(sql).get();
  const unread = (engine: Engine): unknown => one(engine, 'SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL');
  const draftRevision = 0;

  const guards = (engine: Engine) => ({ sessionId: SOURCE, draftRevision, busy: () => false, readBlob: (hash: string) => engine.blobs.read(hash), now: 100 });
  const reserve = (engine: Engine) => reserveHandover(engine.conn, { ...guards(engine), requestId: REQUEST, previousRequestId: null });

  /** The brief written and staged, long enough for `blobs/`, and never released: what the runner holds at its commit. */
  function staged(engine: Engine): Cutover {
    const conversation = { focus: 'Ship it', decisions: 'x'.repeat(2500), deferredRejected: 'None known', preferences: 'Terse', openQuestions: 'None known' };
    const text = handoverEnvelope({ from: SOURCE, to: NEXT, capturedAt: 100, sourceOrdinal: 1, snapshot: {} as never, conversation });
    return {
      ...guards(engine), requestId: REQUEST, successorId: NEXT, mark: conversationMark(engine.conn, SOURCE),
      revision: snapshotRevision(engine.conn, SOURCE, 100), brief: stageHandover(engine.blobs, { from: SOURCE, capturedAt: 100, sourceMode: 'fork' }, text), sourceMode: 'fork',
    };
  }

  function killedInCommit(engine: Engine, event: string): void {
    const cutover = staged(engine);
    engine.conn.db.exec(`CREATE TEMP TRIGGER kill ${event} BEGIN SELECT raise(ABORT, 'killed'); END`);
    expect(() => commitHandover(engine.conn, cutover)).toThrow('killed');
  }

  test.each<[string, (engine: Engine) => void]>([
    ['before the brief is staged', () => undefined],
    ['after the brief is staged', (engine) => void staged(engine)],
    ['while the old chat is demoted', (engine) => killedInCommit(engine, 'BEFORE UPDATE OF is_primary_lead ON sessions')],
    ['while the addresses move', (engine) => killedInCommit(engine, 'BEFORE UPDATE ON agent_mail')],
  ])('a kill %s leaves the old chat as it was, with no orphan file, and its mail reaches it', async (_when, reach) => {
    const p = project();
    p.engine.conn.prepare(`INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, 1, 'question:ship', 2, 'question', '{"title":"Ship?","state":"open","questionKind":"approval"}', 1, 1)`).run(SOURCE);
    reserve(p.engine);
    p.engine.conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, parent_session_id, title, state, created_at, updated_at)
    VALUES ('fork', 'Handover brief', 'claude', '${SOURCE}', 'Handover brief', 'open', 1, 1)`);
    const forkDir = makeSessionDir(sessionRuntimeRoot(p.root), 'relay-handover-');
    const halfWritten = join(p.root, 'blobs', 'half.tmp');
    reach(p.engine);
    // A write cut off midway, beside whatever was staged.
    p.engine.blobs.put('unreferenced');
    writeFileSync(halfWritten, 'half');

    const engine = await p.restart(p.engine);
    await waitUntil(() => (unread(engine) as { n: number }).n === 0);

    expect(one(engine, "SELECT session_id, payload_json ->> 'state' AS state FROM items WHERE kind = 'question'"))
      .toEqual({ session_id: SOURCE, state: 'open' });
    expect(one(engine, `SELECT agent_name, is_primary_lead AS lead, ended_at AS ended, archived_at AS archived FROM sessions WHERE id = '${SOURCE}'`))
      .toEqual({ agent_name: 'Lead', lead: 1, ended: null, archived: null });
    expect(one(engine, 'SELECT phase, reason FROM lead_handover')).toEqual({ phase: 'failed', reason: 'interrupted' });
    expect(one(engine, `SELECT count(*) AS n FROM sessions WHERE id = '${NEXT}' OR (id = 'fork' AND ended_at IS NULL)`)).toEqual({ n: 0 });
    expect(engine.blobs.list()).toEqual([]);
    expect([existsSync(forkDir), existsSync(halfWritten), readdirSync(sessionRuntimeRoot(p.root))]).toEqual([false, false, []]);
    expect(p.prompts).toHaveLength(1);
    expect(p.prompts[0]).toContain('The build passed');
    expect(p.prompts[0]).not.toContain('<handover-brief>');
  });

  test('a kill after the commit, before anyone is told, starts the successor with its brief and mail; a lost answer is not run twice', async () => {
    const p = project();
    reserve(p.engine);
    expect(commitHandover(p.engine.conn, staged(p.engine))).toBe('committed');

    const engine = await p.restart(p.engine);
    await waitUntil(() => (unread(engine) as { n: number }).n === 0);

    expect(p.prompts).toHaveLength(1);
    expect(p.prompts[0]).toContain('"focus":"Ship it"');
    expect(p.prompts[0]).toContain('The build passed');
    const reads = new ChatReads(engine.conn, (hash) => engine.blobs.read(hash));
    expect(reads.item(SOURCE).chat.handover).toMatchObject({ phase: 'committed', requestId: REQUEST, successorId: NEXT });
    expect(reads.item(NEXT).chat).toMatchObject({ isPrimaryLead: true, handover: { phase: 'idle', incoming: { from: SOURCE, sourceMode: 'fork' } } });
    expect(() => reserve(engine)).toThrow(expect.objectContaining({ reason: 'changed' }) as Error);
    expect(engine.blobs.list()).toHaveLength(1);
  });

  test('a kill during the successor\'s first prompt leaves the report unread, told again with the brief', async () => {
    const p = project();
    reserve(p.engine);
    commitHandover(p.engine.conn, staged(p.engine));
    p.hang.turns = true;
    p.engine.scheduler.notify(NEXT);
    await waitUntil(() => p.prompts.length === 1);
    expect(unread(p.engine)).toEqual({ n: 1 });
    p.hang.turns = false;

    const engine = await p.restart(p.engine);
    await waitUntil(() => (unread(engine) as { n: number }).n === 0);

    expect(p.prompts).toHaveLength(2);
    expect(p.prompts[1]).toContain('<handover-brief>');
    expect(p.prompts[1]).toContain('The build passed');
  });

  test('a kill after the turn that carried a report ended does not deliver it again', async () => {
    const p = project();
    reserve(p.engine);
    commitHandover(p.engine.conn, staged(p.engine));
    p.engine.scheduler.notify(NEXT);
    await waitUntil(() => (unread(p.engine) as { n: number }).n === 0);
    await waitUntil(() => !p.engine.chat.busy(NEXT) && !p.engine.scheduler.isDelivering(NEXT));

    const engine = await p.restart(p.engine);
    await new Promise(setImmediate);

    expect(engine.chat.busy(NEXT)).toBe(false);
    expect(p.prompts).toHaveLength(1);
  });
});
});

describe('handover-health', () => {
const DAY = 24 * 60 * 60 * 1000;
const noBlob = (): string => {
  throw new Error('no blob');
};

/** A project holding the primary Lead chat `lead` and another chat `other`. */
function project() {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES
    ('lead', 'Lead', 'claude', 1, 'idle', 7, 7), ('other', 'Chat', 'claude', 0, 'idle', 7, 7)`);
  return conn;
}

let next = 0;
function turns(conn: SqlConnection, count: number, { session = 'lead', source = 'owner', state = 'done' } = {}): void {
  const insert = conn.prepare('INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, 1)');
  for (let n = 0; n < count; n += 1) insert.run(session, (next += 1), source, state);
}

function item(conn: SqlConnection, kind: string, payload: string | null, session = 'lead'): number {
  next += 1;
  return Number(conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 1, 1)`).run(session, `${kind}:${next}`, next, kind, payload).lastInsertRowid);
}

function compact(conn: SqlConnection, manual: number, auto = 0): void {
  for (let n = 0; n < manual; n += 1) item(conn, 'model_switch', '{"reason":"compacted","status":"switched"}');
  conn.prepare("UPDATE sessions SET auto_compactions = auto_compactions + ? WHERE id = 'lead'").run(auto);
}

const health = (conn: SqlConnection, now = 1000) => handoverHealth(conn, noBlob, 'lead', now);

const slice = (conn: SqlConnection, id: string, state: string, extra = ''): void => void conn.db.exec(
  `INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('${id}', 'm1', '${id}', 1, '${state}', 1, 1);
   ${extra && `UPDATE slices SET ${extra} WHERE id = '${id}';`}`);

test('a fresh chat is suggested from 5 compactions of either kind or 300 finished owner and Relay turns', () => {
  const conn = project();
  compact(conn, 2, 2);
  item(conn, 'model_switch', '{"reason":"compacted","status":"pending"}');
  turns(conn, 297);
  turns(conn, 2, { source: 'system' });
  turns(conn, 3, { state: 'failed' });
  expect(health(conn)).toMatchObject({ compactions: 4, manualCompactions: 2, autoCompactions: 2, turns: 299, createdAt: 7, eligible: false, suggest: false });

  turns(conn, 1);
  expect(health(conn)).toMatchObject({ turns: 300, eligible: true, suggest: true, blockedBy: null });

  const compacted = project();
  compact(compacted, 3, 2);
  expect(health(compacted)).toMatchObject({ compactions: 5, turns: 0, suggest: true });
});

test.each([
  ['a queued slice', (conn: SqlConnection) => slice(conn, 's1', 'queued')],
  ['a running release', (conn: SqlConnection) => conn.db.exec(
    "INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('g', 'g', 'G', 'x', 'running', 1, 1)")],
  ['a running Playbook', (conn: SqlConnection) => conn.db.exec(
    "INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at) VALUES ('r', 'o', '{}', 'active', 'thinking', 1, 1)")],
  ['a running A/B test', (conn: SqlConnection) => conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
    VALUES ('r', 'o', '{"card":{"state":"running"}}', 'active', 'delivery', 1, 1)`)],
  ['an Architecture review', (conn: SqlConnection) => conn.db.exec(
    "INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('review', 'w', 1, '{}')")],
])('%s holds the suggestion back until 10 compactions', (_name, start) => {
  const conn = project();
  compact(conn, 5);
  start(conn);
  expect(health(conn)).toMatchObject({ eligible: true, quietProject: false, suggest: false, blockedBy: null });
  compact(conn, 0, 5);
  expect(health(conn)).toMatchObject({ compactions: 10, suggest: true });
});

test('a slice the owner stopped is no build under way, so the project is still quiet', () => {
  const conn = project();
  compact(conn, 5);
  slice(conn, 's1', 'active', "hold_code = 'stopped', hold_message = 'Stopped', hold_since = 1");
  expect(health(conn)).toMatchObject({ quietProject: true, suggest: true });
});

test('"Not now" waits a day and then for 3 more compactions or 120 more turns', () => {
  const conn = project();
  compact(conn, 5);
  turns(conn, 400);
  deferHandoverSuggestion(conn, 'lead', 1000);
  expect(health(conn, 1000 + 5 * DAY)).toMatchObject({ freshAfter: 1000 + DAY, suggest: false });

  turns(conn, 119);
  compact(conn, 2);
  expect(health(conn, 1000 + DAY).suggest).toBe(false);
  compact(conn, 0, 1);
  expect(health(conn, 999 + DAY).suggest).toBe(false);
  expect(health(conn, 1000 + DAY).suggest).toBe(true);

  deferHandoverSuggestion(conn, 'lead', 1000);
  turns(conn, 119);
  expect(health(conn, 1000 + DAY).suggest).toBe(false);
  turns(conn, 1);
  expect(health(conn, 1000 + DAY)).toMatchObject({ turns: 639, suggest: true });
});

const APPROVAL = '"approval":{"approveLabel":"Go"}';
const BLOCKERS: readonly (readonly [string, string | null, (conn: SqlConnection) => void])[] = [
  ['a running turn', 'busy', (conn) => turns(conn, 1, { state: 'running' })],
  ['a queued turn', 'queued', (conn) => turns(conn, 1, { state: 'queued' })],
  ['an open question', 'needs_owner', (conn) => item(conn, 'question', '{"state":"open"}')],
  ['an unclaimed approval', 'needs_owner', (conn) => item(conn, 'question', `{"state":"answered",${APPROVAL}}`)],
  ['a claimed approval', null, (conn) => item(conn, 'question', '{"state":"answered","approval":{"settledAt":3}}')],
  ['a Playbook gate', 'needs_owner', (conn) => conn.db.exec(`INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at)
    VALUES ('r', 'lead', 'o', '{}', 'awaiting_gate', 'thinking', 1, 1)`)],
  ['a slice gate', 'needs_owner', (conn) => slice(conn, 's1', 'active', "queued_by_session_id = 'lead', hold_code = 'waiting_owner', hold_message = 'w', hold_since = 1")],
  ['another chat\'s slice gate and card', null, (conn) => {
    slice(conn, 's1', 'active', "queued_by_session_id = 'other', hold_code = 'waiting_owner', hold_message = 'w', hold_since = 1");
    item(conn, 'question', '{"state":"open"}', 'other');
  }],
  ['a release gate', 'needs_owner', (conn) => gate(conn, '{}')],
  ['a release put off with "Not yet"', null, (conn) => gate(conn, '{"notYet":true}')],
];

function gate(conn: SqlConnection, data: string): void {
  conn.db.exec(`INSERT INTO releases (id, idempotency_key, title, target, state, data_json, created_at, updated_at)
    VALUES ('g', 'g', 'G', 'x', 'awaiting_gate', '${data}', 1, 1)`);
  slice(conn, 's1', 'completed', "queued_by_session_id = 'lead', release_id = 'g'");
}

test.each(BLOCKERS)('%s gives the blocker %s', (_name, blockedBy, seed) => {
  const conn = project();
  compact(conn, 10);
  seed(conn);
  expect(health(conn)).toMatchObject({ blockedBy, suggest: blockedBy === null });
});

test('a card kept in blobs is read to tell, and one that cannot be read blocks', () => {
  const conn = project();
  const id = item(conn, 'question', null);
  conn.prepare('INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, 1)').run(id, 'a'.repeat(64));
  const read = (raw: string) => handoverHealth(conn, () => raw, 'lead', 1).blockedBy;
  expect(read('{"state":"skipped"}')).toBeNull();
  expect(read(`{"state":"skipped",${APPROVAL}}`)).toBe('needs_owner');
  expect(read('{"state":"open"}')).toBe('needs_owner');
  expect(health(conn).blockedBy).toBe('needs_owner');
});

test('health costs the same indexed statements however long the chat', () => {
  const run = (size: number) => {
    const conn = project();
    turns(conn, size);
    compact(conn, size / 10);
    const statements: string[] = [];
    handoverHealth({ prepare: (sql) => (statements.push(sql), conn.prepare(sql)) }, noBlob, 'lead', 1);
    const plan = statements.flatMap((sql) => (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array<number>(sql.includes('?3') ? 3 : sql.includes('?') ? 1 : 0).fill(1)) as { detail: string }[]));
    return { statements: statements.length, scans: plan.filter(({ detail }) => /^SCAN (turns|items|i|sessions|slices|m)\b(?!.*INDEX)/.test(detail)) };
  };
  expect(run(10)).toEqual({ statements: 5, scans: [] });
  expect(run(1000)).toEqual({ statements: 5, scans: [] });
});
});

describe('handover-snapshot', () => {
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function project() {
  const conn = testProject();
  conn.db.exec(`UPDATE milestones SET code = 'M1';
    INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'idle', 1, 1)`);
  const recordsDir = mkdtempSync(join(tmpdir(), 'relay-snapshot-'));
  dirs.push(recordsDir);
  return { conn, recordsDir, snapshot: (now = 1) => handoverSnapshot(conn, recordsDir, 'lead', now) };
}

function slices(conn: SqlConnection, prefix: string, count: number, state: string): void {
  const insert = conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, queued_seq, created_at, updated_at)
    VALUES (?, 'm1', ?, ?, ?, ?, 1, ?)`);
  for (let n = 1; n <= count; n += 1) insert.run(`${prefix}${n}`, `${prefix} ${n}`, n, state, n, n);
}

const hold = (conn: SqlConnection, id: string): void => void conn.prepare(
  "UPDATE slices SET hold_code = 'quota', hold_message = 'No quota', hold_since = 5 WHERE id = ?").run(id);

test('live, held and queued slices are carried held first with exact queue places, releases and the last shipment', async () => {
  const p = project();
  slices(p.conn, 'q', 30, 'queued');
  slices(p.conn, 'a', 1, 'active');
  slices(p.conn, 'h', 1, 'planned');
  hold(p.conn, 'h1');
  p.conn.db.exec(`INSERT INTO releases (id, idempotency_key, title, target, state, version, created_at, updated_at, released_at) VALUES
    ('open', 'open', 'Next', 'x', 'held', 'v2', 1, 2, NULL), ('old', 'old', 'First', 'x', 'released', 'v0', 1, 1, 10),
    ('last', 'last', 'Second', 'x', 'released', 'v1', 1, 1, 20)`);
  slices(p.conn, 'c', 25, 'completed');
  p.conn.db.exec("UPDATE slices SET release_id = 'open' WHERE id = 'c1'");

  const facts = await p.snapshot();

  expect(facts.liveSlices.total).toBe(32);
  expect(facts.liveSlices.more).toBeUndefined();
  expect(facts.liveSlices.newest.slice(0, 2)).toMatchObject([
    { sliceId: 'h1', status: 'Paused · usage limit', holdReason: 'No quota', heldSince: 5 },
    { sliceId: 'q30', status: 'Queued', queuePosition: 30 },
  ]);
  expect(facts.liveSlices.newest.find((slice) => slice['sliceId'] === 'a1')).toMatchObject({ status: 'Running' });
  expect(facts.milestones).toEqual([{ milestoneId: 'm1', code: 'M1', title: 'Engine' }]);
  expect(facts.openReleases).toMatchObject({ total: 1, newest: [{ releaseId: 'open', state: 'held', version: 'v2', members: { total: 1, newest: [{ sliceId: 'c1' }] } }] });
  expect(facts.lastShipment).toEqual({ releaseId: 'last', version: 'v1', title: 'Second', releasedAt: 20 });
  expect(facts.awaitingRelease).toMatchObject({ total: 24, more: '4 more: roadmap, action status with state completed' });
});

test('runs, the chat\'s undecided tests, background work, reminders, unread mail and the newest 3 records are carried', async () => {
  const p = project();
  p.conn.db.exec(`INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at) VALUES
      ('play', 'lead', 'Research', '{"initiatedBy":"lead"}', 'awaiting_gate', 'thinking', 1, 1, NULL),
      ('live', 'lead', 'Try', '{"card":{"state":"running","initiatedBy":"owner","decision":null}}', 'active', 'delivery', 2, 2, NULL),
      ('trial', 'lead', 'Compare', '{"card":{"state":"stopped","decision":null}}', 'stopped', 'delivery', 1, 1, 9);
    INSERT INTO lead_background (kind, work_key, started_at, detail) VALUES ('review', 'w', 3, '{"depth":"deep","progressPct":40}');
    INSERT INTO lead_watch (kind, work_key, session_id) VALUES ('review', 'w', 'lead');
    INSERT INTO chat_reminders (id, session_id, note, due_at, created_at, updated_at) VALUES ('rem', 'lead', 'Check CI', 99, 1, 1);
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('lead', 'report', 'x', 1)`);
  mkdirSync(join(p.recordsDir, 'reports'));
  for (const n of [1, 2, 3, 4]) {
    writeFileSync(join(p.recordsDir, 'reports', `note-${n}.md`), 'x');
    utimesSync(join(p.recordsDir, 'reports', `note-${n}.md`), n, n);
  }

  const facts = await p.snapshot();

  expect(facts.activeRuns.newest).toEqual([
    { runId: 'live', chatId: 'lead', kind: 'A/B test', objective: 'Try', state: 'running', initiator: 'owner' },
    { runId: 'play', chatId: 'lead', kind: 'playbook', objective: 'Research', state: 'awaiting_gate', initiator: 'lead' },
  ]);
  expect(facts.pendingDecisions.newest).toEqual([{ runId: 'trial', objective: 'Compare', state: 'stopped' }]);
  expect(facts.backgroundWork.newest).toEqual([{ workId: 'w', startedAt: 3, kind: 'Architecture review', reportsHere: true, depth: 'deep', progressPct: 40 }]);
  expect(facts.reminders.newest).toEqual([{ reminderId: 'rem', note: 'Check CI', dueAt: 99 }]);
  expect(facts.previousChat.unreadReports).toBe(1);
  expect(facts.latestReports.map((report) => report.title)).toEqual(['Note 4', 'Note 3', 'Note 2']);
  expect(facts.latestDesigns).toEqual([]);
});

test('Architecture facts come from the canonical run store, and live progress never makes a handover stale', async () => {
  const p = project();
  const health = async (now?: number) => (await p.snapshot(now)).architecture;
  expect(await health()).toEqual({ status: 'off' });
  p.conn.db.exec('UPDATE project_settings SET architecture_enabled = 1');
  expect(await health()).toEqual({ status: 'never scanned' });

  const store = new ArchifyStore(p.conn);
  const commitSha = 'a'.repeat(40);
  store.saveRunProgress(null, { state: 'running', runId: 'first', phase: 'modules', done: 0, total: 4, failed: 0, error: null, startedAt: 40, currentItem: null }, 40);
  expect(await health()).toEqual({ status: 'never scanned' });

  store.saveRunProgress(commitSha, { state: 'running', runId: 'first', phase: 'modules', done: 1, total: 4, failed: 0, error: null, startedAt: 40, currentItem: 'pkg' }, 5);
  expect(await health()).toMatchObject({ status: 'mapped, review not finished', mapRunId: 'first', commit: commitSha, scannedAt: 5, openIssues: 0 });

  // Live unit progress while running does not change the handover revision.
  const beforeProgress = snapshotRevision(p.conn, 'lead', 1);
  store.saveRunProgress(commitSha, { state: 'running', runId: 'first', phase: 'concerns', done: 3, total: 4, failed: 0, error: null, startedAt: 40, currentItem: 'auth' }, 6);
  expect(snapshotRevision(p.conn, 'lead', 1)).toBe(beforeProgress);

  store.saveRunProgress(commitSha, { state: 'complete', runId: 'first', phase: null, done: 4, total: 4, failed: 0, error: null, startedAt: 40, currentItem: null }, 10);
  expect(await health()).toMatchObject({ status: 'reviewed', mapRunId: 'first', commit: commitSha });

  // An ignored finding counts as open again at its expiry timestamp, not a moment earlier.
  store.saveSmellBatch(commitSha, 'first', 'smells:1', [{
    findingId: 'F-1', category: 'duplicate', severity: 'warning', title: 'Duplicate helper',
    summary: 'Repeated logic.', whyItMatters: null, howToFix: 'Share it.', verify: null,
    provenance: 'static+ai', boxIds: ['packages/a'], edgeIds: [], where: [{ file: 'a.ts', line: 1 }], suppressedAsExpected: false,
  }], 10);
  store.saveDecision('F-1', 'ignored', 'Later', 100, 10);
  expect(await health(99)).toMatchObject({ openIssues: 0 });
  expect(await health(100)).toMatchObject({ openIssues: 1 });
  expect(snapshotRevision(p.conn, 'lead', 99)).not.toBe(snapshotRevision(p.conn, 'lead', 100));
  expect(snapshotRevision(p.conn, 'lead', 100)).toBe(snapshotRevision(p.conn, 'lead', 101));
});

test('a busy project hands over with exact totals, the newest of each list and the tool that reads the rest', async () => {
  const p = project();
  p.conn.db.exec("INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('open', 'open', 'Next', 'x', 'held', 1, 2)");
  const insert = p.conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, queued_seq, release_id, delivery_branch, created_at, updated_at)
    VALUES (?, 'm1', 'Compute calibrated chat freshness, quiet-pause gating, and live handover snapshots', ?, ?, ?, ?, ?, 1, ?)`);
  const ids = Array.from({ length: 240 }, (_, n) => `05058c46-2834-423c-b069-${String(n).padStart(12, '0')}`);
  // Branches long enough that even the named slices overrun the byte budget.
  ids.forEach((id, n) => (n < 200 ? insert.run(id, n, 'queued', n + 1, null, 'b'.repeat(600), n) : insert.run(id, n, 'completed', null, 'open', null, n)));
  const remind = p.conn.prepare("INSERT INTO chat_reminders (id, session_id, note, due_at, created_at, updated_at) VALUES (?, 'lead', 'Check CI', 99, ?, 1)");
  for (let n = 0; n < 150; n += 1) remind.run(`rem${n}`, n);
  const mail = p.conn.prepare("INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('lead', 'report', 'x', 1)");
  for (let n = 0; n < 600; n += 1) mail.run();

  const facts = await p.snapshot();

  expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(20 * 1024);
  expect(facts.previousChat.unreadReports).toBe(600);
  const named = facts.liveSlices.newest.length;
  expect(named).toBeGreaterThan(0);
  expect(facts.liveSlices).toMatchObject({ total: 200, more: `${200 - named} more: roadmap, action status` });
  // The most recently changed are named, each with its place in the whole queue.
  expect(facts.liveSlices.newest[0]).toMatchObject({ sliceId: ids[199], queuePosition: 200 });
  expect(facts.reminders.total).toBe(150);
  expect(facts.reminders.newest[0]).toMatchObject({ reminderId: 'rem149' });
  expect(facts.openReleases.newest[0]?.['members']).toMatchObject({ total: 40, more: '35 more: roadmap, action releases' });
  expect(() => handoverEnvelope({ from: 'a', to: 'b', capturedAt: 1, sourceOrdinal: 2, snapshot: facts, conversation: { focus: 'x'.repeat(10 * 1024) } })).not.toThrow();
});

test('an oversized brief is refused', async () => {
  const brief = { from: 'a', to: 'b', capturedAt: 1, sourceOrdinal: 2, snapshot: await project().snapshot() };
  expect(JSON.parse(handoverEnvelope({ ...brief, conversation: { focus: 'f' } }))).toMatchObject({ version: 1, from: 'a', snapshot: { liveSlices: { total: 0, newest: [] } } });
  expect(() => handoverEnvelope({ ...brief, conversation: { focus: 'x'.repeat(32 * 1024) } })).toThrow(HandoverTooLargeError);
});

test('the snapshot runs the same number of statements at 100x the history', async () => {
  const count = async (size: number) => {
    const p = project();
    slices(p.conn, 'c', size, 'completed');
    const prepare = p.conn.prepare.bind(p.conn);
    let statements = 0;
    await handoverSnapshot(Object.assign(Object.create(p.conn) as SqlConnection, { prepare: (sql: string) => ((statements += 1), prepare(sql)) }), p.recordsDir, 'lead', 1);
    return statements;
  };
  expect(await count(300)).toBe(await count(3));
});
});
