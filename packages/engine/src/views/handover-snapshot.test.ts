import type { SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ArchifyStore } from '../architecture/archify-store';
import { testProject } from '../pipeline/fixture';
import { handoverEnvelope, handoverSnapshot, HandoverTooLargeError, snapshotRevision } from './handover-snapshot';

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
