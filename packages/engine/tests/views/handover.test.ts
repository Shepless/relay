import type { SessionId } from '@relay-v3/contract';
import { BlobStore, ItemPayloads, openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { assembleEngine, waitUntil } from '../_helpers/assembled';
import { tempRepo } from '../_helpers/git';
import { addSlice, testProject } from '../_helpers/pipeline';
import { seedPrimaryLead } from '../_helpers/views';
import { sessionRuntimeRoot, sweepSessionRuntime } from '../../src/acp/runtime-dir';
import { keepMail } from '../../src/pipeline/mail';
import { LEAD_CHAT } from '../../src/pipeline/playbook-runner';
import { ToolServer } from '../../src/tools/server';
import { stageHandover } from '../../src/views/chat-items';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { assertDeletableChats, ChatWrites, findReply, recordReply } from '../../src/views/chat-writes';
import { commitHandover, conversationMark, type Cutover, handoverPreamble, reserveHandover } from '../../src/views/handover-cutover';
import { handoverHealth } from '../../src/views/handover-health';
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

const APPROVAL = '"approval":{"approveLabel":"Go"}';
const BLOCKERS: readonly (readonly [string, string | null, (conn: SqlConnection) => void])[] = [
  ['a running turn', 'busy', (conn) => turns(conn, 1, { state: 'running' })],
  ['an unclaimed approval', 'needs_owner', (conn) => item(conn, 'question', `{"state":"answered",${APPROVAL}}`)],
  ['a slice gate', 'needs_owner', (conn) => slice(conn, 's1', 'active', "queued_by_session_id = 'lead', hold_code = 'waiting_owner', hold_message = 'w', hold_since = 1")],
  ['another chat\'s slice gate and card', null, (conn) => {
    slice(conn, 's1', 'active', "queued_by_session_id = 'other', hold_code = 'waiting_owner', hold_message = 'w', hold_since = 1");
    item(conn, 'question', '{"state":"open"}', 'other');
  }],
];

test.each(BLOCKERS)('%s gives the blocker %s', (_name, blockedBy, seed) => {
  const conn = project();
  compact(conn, 10);
  seed(conn);
  expect(health(conn)).toMatchObject({ blockedBy, suggest: blockedBy === null });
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
