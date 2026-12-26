import type { SqlConnection } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { testProject } from '../pipeline/fixture';
import { deferHandoverSuggestion, handoverHealth } from './handover-health';

const DAY = 24 * 60 * 60 * 1000;
const noBlob = (): string => {
  throw new Error('no blob');
};

/** A project holding the primary Lead chat `lead` and another chat `other`. */
function project() {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES
    ('lead', 'Lead', 'claude', 1, 'idle', 7, 7), ('other', 'Lead', 'claude', 0, 'idle', 7, 7)`);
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
