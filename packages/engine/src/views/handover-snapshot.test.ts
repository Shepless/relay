import type { AuditProgress } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { AuditStore } from '../architecture/audit-store';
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

test('every live, held and queued slice is carried past the rail\'s 50, held first, with releases and the last shipment', async () => {
  const p = project();
  slices(p.conn, 'q', 60, 'queued');
  slices(p.conn, 'a', 1, 'active');
  slices(p.conn, 'h', 1, 'planned');
  hold(p.conn, 'h1');
  p.conn.db.exec(`INSERT INTO releases (id, idempotency_key, title, target, state, version, created_at, updated_at, released_at) VALUES
    ('open', 'open', 'Next', 'x', 'held', 'v2', 1, 2, NULL), ('old', 'old', 'First', 'x', 'released', 'v0', 1, 1, 10),
    ('last', 'last', 'Second', 'x', 'released', 'v1', 1, 1, 20)`);
  slices(p.conn, 'c', 25, 'completed');
  p.conn.db.exec("UPDATE slices SET release_id = 'open' WHERE id = 'c1'");

  const facts = await p.snapshot();

  expect(facts.liveSlices).toHaveLength(62);
  expect(facts.liveSlices.slice(0, 3)).toMatchObject([
    { sliceId: 'h1', status: 'Paused · usage limit', holdReason: 'No quota', heldSince: 5 },
    { sliceId: 'a1', status: 'Running' },
    { sliceId: 'q1', status: 'Queued', queuePosition: 1 },
  ]);
  expect(facts.liveSlices.at(-1)).toMatchObject({ sliceId: 'q60', queuePosition: 60 });
  expect(facts.milestones).toEqual([{ milestoneId: 'm1', code: 'M1', title: 'Engine' }]);
  expect(facts.openReleases).toMatchObject([{ releaseId: 'open', state: 'held', version: 'v2', members: [{ sliceId: 'c1' }] }]);
  expect(facts.lastShipment).toEqual({ releaseId: 'last', version: 'v1', title: 'Second', releasedAt: 20 });
  expect(facts.awaitingRelease).toMatchObject({ total: 24, more: '4 more: read the roadmap' });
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

  expect(facts.activeRuns).toEqual([
    { runId: 'play', chatId: 'lead', kind: 'playbook', objective: 'Research', state: 'awaiting_gate', initiator: 'lead' },
    { runId: 'live', chatId: 'lead', kind: 'A/B test', objective: 'Try', state: 'running', initiator: 'owner' },
  ]);
  expect(facts.pendingDecisions).toEqual([{ runId: 'trial', objective: 'Compare', state: 'stopped' }]);
  expect(facts.backgroundWork).toEqual([{ workId: 'w', startedAt: 3, kind: 'Architecture review', reportsHere: true, depth: 'deep', progressPct: 40 }]);
  expect(facts.reminders).toEqual([{ reminderId: 'rem', note: 'Check CI', dueAt: 99 }]);
  expect(facts.previousChat.unreadReports).toBe(1);
  expect(facts.latestReports.map((report) => report.title)).toEqual(['Note 4', 'Note 3', 'Note 2']);
  expect(facts.latestDesigns).toEqual([]);
});

test('Architecture facts come from the published map, and running progress never makes a handover stale', async () => {
  const p = project();
  const health = async (now?: number) => (await p.snapshot(now)).architecture;
  expect(await health()).toEqual({ status: 'off' });
  p.conn.db.exec('UPDATE project_settings SET architecture_enabled = 1');
  expect(await health()).toEqual({ status: 'never scanned' });

  const store = new AuditStore(p.conn, 'project');
  const commitSha = 'a'.repeat(40);
  const coverage = { state: 'unknown', checked: 0, total: null, unresolved: 0, excluded: 0 } as const;
  const run = (runId: string, state: AuditProgress['state']): AuditProgress => ({
    runId, rev: 1, source: 'manual', state, startedAt: 40, commitSha: 'b'.repeat(40), checkedAreas: 0, totalAreas: null, checkedFiles: 0, totalFiles: null,
    completedChunks: 0, remainingChunks: null, starts: 0, inputBytes: 0, outputBytes: 0, interval: { deadline: null, inputRemaining: 0, outputRemaining: 0 },
    usage: null, route: null, reason: null, message: null, canResume: false, mayHaveSpent: false,
  });
  store.begin('first', 'digest');
  store.checkpoint(run('first', 'scanning'), null);
  expect(await health()).toEqual({ status: 'never scanned' });
  const summary = store.read({ op: 'summary' }, 1);
  store.publish('first', 'digest', summary, { branch: 'main', ownersRev: 0, commitSha, scannedAt: 5, boundaryBreaks: 0, uncoveredFolders: 0,
    coverage: { inventory: coverage, references: coverage, rules: coverage, folders: coverage, docs: coverage, history: coverage } });
  expect(await health()).toMatchObject({ status: 'mapped, review not finished', mapRunId: 'first', commit: commitSha, scannedAt: 5, openIssues: 0 });
  store.amend('first', { state: 'complete' });
  expect(await health()).toMatchObject({ status: 'reviewed' });

  // A later run is pinned to another commit. What is handed over still describes the map that can be read.
  const before = snapshotRevision(p.conn, 'lead', 1);
  store.begin('second', 'digest');
  store.checkpoint(run('second', 'scanning'), null);
  store.amend('second', { state: 'planning', checkedFiles: 9, totalFiles: 9 });
  expect(await health()).toMatchObject({ status: 'reviewed', mapRunId: 'first', commit: commitSha, scannedAt: 5 });
  expect(snapshotRevision(p.conn, 'lead', 1)).toBe(before);

  // An ignored issue is open again at its expiry, not a moment later.
  p.conn.db.exec(`INSERT INTO architecture_issues (id, kind, responsibility, anchor, rev, material_digest, first_seen, last_seen, last_verified_run, verified_sha, proof, decision, reason, expires_at, actor, decided_at)
    VALUES ('${'c'.repeat(64)}', 'Duplicate logic', 'Reports', '${'d'.repeat(64)}', 1, '${'e'.repeat(64)}', 1, 1, 'first', '${commitSha}', '{}', 'ignored', 'Later', 100, 'owner', 1)`);
  expect(await health(99)).toMatchObject({ openIssues: 0 });
  expect(await health(100)).toMatchObject({ openIssues: 1 });
  expect(snapshotRevision(p.conn, 'lead', 99)).not.toBe(snapshotRevision(p.conn, 'lead', 100));
  expect(snapshotRevision(p.conn, 'lead', 100)).toBe(snapshotRevision(p.conn, 'lead', 101));
});

test('100 queued slices and a 40-slice release with real-sized ids and titles fit: titles are cut before the handover is refused', async () => {
  const p = project();
  p.conn.db.exec("INSERT INTO releases (id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('open', 'open', 'Next', 'x', 'held', 1, 2)");
  const insert = p.conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, queued_seq, release_id, created_at, updated_at)
    VALUES (?, 'm1', 'Compute calibrated chat freshness, quiet-pause gating, and live handover snapshots', ?, ?, ?, ?, 1, 1)`);
  const ids = Array.from({ length: 140 }, (_, n) => `05058c46-2834-423c-b069-${String(n).padStart(12, '0')}`);
  ids.forEach((id, n) => (n < 100 ? insert.run(id, n, 'queued', n + 1, null) : insert.run(id, n, 'completed', null, 'open')));

  const facts = await p.snapshot();

  expect(facts.liveSlices.map((slice) => slice['sliceId'])).toEqual(ids.slice(0, 100));
  expect(facts.openReleases[0]?.['members']).toHaveLength(40);
  expect(facts.liveSlices[0]).toEqual({
    sliceId: ids[0], code: 'M1-1', title: expect.stringMatching(/^Compute calibrated.*…$/) as string, status: 'Queued', queuePosition: 1,
  });
  expect(Buffer.byteLength(JSON.stringify(facts))).toBeLessThanOrEqual(20 * 1024);
});

test('facts past a limit refuse the handover instead of being dropped, as does an oversized snapshot or brief', async () => {
  const many = project();
  slices(many.conn, 'q', 101, 'queued');
  await expect(many.snapshot()).rejects.toMatchObject({ category: 'slices' });

  const long = project();
  slices(long.conn, 'q', 100, 'queued');
  long.conn.prepare('UPDATE slices SET delivery_branch = ?').run('b'.repeat(200));
  await expect(long.snapshot()).rejects.toMatchObject({ category: 'snapshot' });

  const brief = { from: 'a', to: 'b', capturedAt: 1, sourceOrdinal: 2, snapshot: await project().snapshot() };
  expect(JSON.parse(handoverEnvelope({ ...brief, conversation: { focus: 'f' } }))).toMatchObject({ version: 1, from: 'a', snapshot: { liveSlices: [] } });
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
