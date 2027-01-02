import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { PROJECT_MIGRATIONS } from '../../src/migrations/project';
import { migrate } from '../../src/migrations/runner';
import { migratedProjectDb, primaryLeadDb, seedPrimaryLead, seedProject } from '../../src/project/fixture';

const BEFORE = PROJECT_MIGRATIONS.slice(0, 38);
const upgrade = (db: DatabaseSync): number => migrate(plainConnection(db), PROJECT_MIGRATIONS);
const healthy = (db: DatabaseSync): void => {
  expect(db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
};

/** Turn `n` of chat `chat`, ending at time `n * 10` with `used` tokens of `size` in context. */
const turn = (db: DatabaseSync, chat: string, n: number, used: number | null, size: number | null = 200_000, state = 'done'): void => {
  db.prepare(`INSERT INTO turns (session_id, ordinal, source, state, context_used, context_size, created_at, ended_at)
    VALUES (?, ?, 'owner', ?, ?, ?, ?, ?)`).run(chat, n, state, used, size, n * 10 - 5, n * 10);
};
const modelSwitch = (db: DatabaseSync, chat: string, n: number, createdAt: number, updatedAt: number): void => {
  db.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, 'model_switch', '{"reason":"you_chose","status":"switched"}', ?, ?)`).run(chat, `model_switch:${n}`, n, createdAt, updatedAt);
};

test('an empty 038 project upgrades once, with its records left to be indexed', () => {
  const db = migratedProjectDb(BEFORE);
  expect(upgrade(db)).toBe(PROJECT_MIGRATIONS.length - BEFORE.length);
  expect(upgrade(db)).toBe(0);
  healthy(db);
  expect(db.prepare('SELECT id, dirty FROM record_index_state').all()).toEqual([{ id: 1, dirty: 1 }]);
  db.close();
});

test('a populated 038 project keeps its rows and counts the open primary Lead\'s unexplained context drops', () => {
  const db = migratedProjectDb(BEFORE);
  seedProject(db);
  // Before handover, an ended chat could still carry the reserved Lead name.
  db.exec(`INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at, ended_at)
    VALUES ('old', 'Lead', 'claude', 0, 'idle', 1, 1, 5)`);
  // Counted: 1→2 and 8→10 (across a failed turn and one with no measure).
  turn(db, 'lead', 1, 150_000);
  turn(db, 'lead', 2, 40_000);
  // Too small to have been compacted, then a drop that is not sharp enough.
  turn(db, 'lead', 3, 90_000);
  turn(db, 'lead', 4, 30_000);
  turn(db, 'lead', 5, 160_000);
  turn(db, 'lead', 6, 120_000);
  // A switch marked after its turn ended explains the drop it was alive across.
  turn(db, 'lead', 7, 40_000);
  modelSwitch(db, 'lead', 1, 62, 75);
  turn(db, 'lead', 8, 180_000);
  turn(db, 'lead', 9, 1_000, 200_000, 'failed');
  turn(db, 'lead', 11, null);
  turn(db, 'lead', 12, 50_000);
  // Below a quarter of a large window.
  turn(db, 'lead', 13, 200_000, 1_000_000);
  turn(db, 'lead', 14, 160_000, 1_000_000);
  turn(db, 'lead', 15, 50_000, 1_000_000);
  turn(db, 'old', 1, 150_000);
  turn(db, 'old', 2, 40_000);

  expect(upgrade(db)).toBe(PROJECT_MIGRATIONS.length - BEFORE.length);
  healthy(db);
  // 1→2, 8→12 and 14→15 (160000 is under a quarter of 1000000, so it does not count).
  expect(db.prepare("SELECT id, auto_compactions AS n FROM sessions WHERE id IN ('lead', 'old', 'w') ORDER BY id").all())
    .toEqual([{ id: 'lead', n: 2 }, { id: 'old', n: 0 }, { id: 'w', n: 0 }]);
  expect(db.prepare("SELECT draft_revision, fresh_after, snooze_compactions, snooze_turns FROM sessions WHERE id = 'lead'").get())
    .toEqual({ draft_revision: 0, fresh_after: 0, snooze_compactions: 0, snooze_turns: 0 });
  expect(db.prepare('SELECT body, event_key, wake_turn_id FROM agent_mail').all()).toEqual([{ body: 'Done', event_key: null, wake_turn_id: null }]);
  db.close();
});

test('the new tables and columns refuse a second preparation, a duplicated or self link and malformed rows, and follow their foreign keys', () => {
  const db = primaryLeadDb('d');
  const history = db.prepare(`INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at, ended_at)
    VALUES (?, 'Lead history', 'claude', 'closed', 1, 1, 1)`);
  for (const id of ['a', 'b', 'c']) history.run(id);
  db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES
    (1, 'b', 'lead_handover', 1, 'lead_handover', 1, 1), (2, 'd', 'lead_handover', 1, 'lead_handover', 1, 1);
    INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (1, 'a', 1, 'owner', 'done', 1)`);

  const preparing = (source: string, request: string): void => void db.prepare(
    "INSERT INTO lead_handover (origin_turn_id, source, request, phase, started_at) VALUES (?, ?, ?, 'preparing', 1)").run(source === 'a' ? 1 : null, source, request);
  preparing('a', 'r1');
  expect(() => preparing('c', 'r2')).toThrow(/UNIQUE/);
  const commit = (source: string, target: string, brief: number): void => void db.prepare(
    "UPDATE lead_handover SET phase = 'committed', finished_at = 2, target = ?, brief_id = ? WHERE source = ?").run(target, brief, source);
  expect(() => commit('a', 'a', 1)).toThrow(/CHECK/);
  commit('a', 'b', 1);
  preparing('c', 'r2');
  expect(() => commit('c', 'b', 2)).toThrow(/UNIQUE/);
  expect(() => commit('c', 'd', 1)).toThrow(/UNIQUE/);
  for (const bad of ["phase = 'committed', finished_at = 2", "finished_at = 2", "phase = 'failed'", "source_mode = 'cold'", "target = 'd'"]) {
    expect(() => db.exec(`UPDATE lead_handover SET ${bad} WHERE source = 'c'`), bad).toThrow(/CHECK/);
  }
  db.exec("UPDATE lead_handover SET source_mode = 'transcript' WHERE source = 'c'");
  for (const endpoint of ['a', 'b']) expect(() => db.exec(`DELETE FROM sessions WHERE id = '${endpoint}'`)).toThrow(/FOREIGN KEY/);
  db.exec('DELETE FROM turns WHERE id = 1');
  expect(db.prepare("SELECT origin_turn_id AS origin FROM lead_handover WHERE source = 'a'").get()).toEqual({ origin: null });

  db.exec(`INSERT INTO lead_background VALUES ('review', 'run', 1, '{}'); INSERT INTO lead_watch VALUES ('review', 'run', 'd')`);
  expect(() => db.exec("INSERT INTO lead_watch VALUES ('landing', 'run', 'd')")).toThrow(/FOREIGN KEY/);
  expect(() => db.exec(`INSERT INTO lead_background VALUES ('landing', 'big', 1, '"${'é'.repeat(1024)}"')`)).toThrow(/CHECK/);
  expect(() => db.exec("INSERT INTO lead_background VALUES ('build', 'x', 1, '{}')")).toThrow(/CHECK/);
  db.exec("DELETE FROM lead_background");
  expect(db.prepare('SELECT count(*) AS n FROM lead_watch').get()).toEqual({ n: 0 });

  expect(() => db.exec("UPDATE sessions SET fresh_after = -2 WHERE id = 'd'")).toThrow(/CHECK/);
  const mail = "INSERT INTO agent_mail (recipient_session_id, kind, body, created_at, event_key) VALUES ('d', 'report', 'x', 1, 'e1')";
  db.exec(mail);
  expect(() => db.exec(mail)).toThrow(/UNIQUE/);
  healthy(db);
});

test('each handover lookup searches its index', () => {
  const db = primaryLeadDb();
  const open = "state IN ('done', 'completed') AND source IN ('owner', 'user', 'answer', 'retry', 'steer', 'system') AND replaced_kind IS NULL";
  const lookups: readonly (readonly [sql: string, index: string])[] = [
    [`SELECT id FROM items WHERE session_id = ? AND kind = 'question' AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'state' IN ('answered', 'skipped')
      AND json_type(payload_json, '$.approval') = 'object' AND json_extract(payload_json, '$.approval.settledAt') IS NULL ELSE 0 END`, 'unclaimed_approval'],
    [`SELECT ordinal FROM items WHERE session_id = ? AND kind = 'model_switch' AND hidden = 0 AND CASE WHEN json_valid(payload_json)
      THEN payload_json ->> 'reason' = 'compacted' AND payload_json ->> 'status' = 'switched' ELSE 0 END LIMIT 100`, 'fresh_compacts'],
    [`SELECT count(*) FROM turns WHERE session_id = ? AND ${open}`, 'fresh_exchanges'],
    [`SELECT ordinal FROM turns INDEXED BY fresh_exchanges WHERE session_id = ? AND ${open} AND source <> 'system' ORDER BY ordinal LIMIT 201`, 'fresh_exchanges'],
    ['SELECT id FROM runs WHERE lead_session_id = ? AND ended_at IS NULL', 'owned_open_runs'],
    ["SELECT id FROM slices WHERE queued_by_session_id = ? AND (state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL)", 'owned_live_slices'],
    [`SELECT id FROM runs WHERE lead_session_id = ? AND slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
      AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' ELSE 0 END`, 'unsettled_trials'],
    ["SELECT id FROM items WHERE session_id = ? AND kind = 'notice' AND updated_at >= ?", 'changed_cards'],
    ['SELECT id FROM agent_mail WHERE recipient_session_id = ? AND read_at IS NULL ORDER BY id', 'agent_mail_unread'],
    ['SELECT id FROM agent_mail WHERE wake_turn_id = ?', 'mail_turn'],
    ['SELECT id FROM agent_mail WHERE event_key = ?', 'mail_event'],
    ["SELECT path FROM saved_record WHERE kind = 'report' ORDER BY mtime_ms DESC, path LIMIT 3", 'recent_records'],
    ['SELECT work_key FROM lead_watch WHERE session_id = ?', 'watch_chat'],
    ['SELECT source FROM lead_handover WHERE origin_turn_id = ?', 'handover_origin'],
    ["SELECT source FROM lead_handover WHERE phase = 'preparing'", 'one_transfer'],
  ];
  for (const [sql, index] of lookups) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join('\n');
    expect(plan, sql).toMatch(new RegExp(`SEARCH \\w+ USING (COVERING )?INDEX ${index} `));
    expect(plan, sql).not.toMatch(/SCAN|TEMP B-TREE/);
  }
});

test('a switchover that fails part way rolls back whole, leaving the old primary and its addresses', () => {
  const db = primaryLeadDb('a');
  db.exec(`UPDATE sessions SET draft_text = 'unsent' WHERE id = 'a';
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) VALUES ('a', 'report', 'x', 1);
    INSERT INTO lead_background VALUES ('review', 'run', 1, '{}'); INSERT INTO lead_watch VALUES ('review', 'run', 'a');
    INSERT INTO lead_handover (source, request, phase, started_at) VALUES ('a', 'r1', 'preparing', 1)`);
  const state = () => ['sessions', 'items', 'agent_mail', 'lead_watch', 'lead_handover'].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const before = state();

  expect(() => plainConnection(db).transaction(() => {
    db.exec("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 2, archived_at = 2, draft_text = '' WHERE id = 'a'");
    seedPrimaryLead(db, 'b');
    db.exec(`INSERT INTO items (id, session_id, item_key, ordinal, kind, created_at, updated_at) VALUES (1, 'b', 'lead_handover', 1, 'lead_handover', 2, 2);
      UPDATE agent_mail SET recipient_session_id = 'b'; UPDATE lead_watch SET session_id = 'b';
      UPDATE lead_handover SET phase = 'committed', finished_at = 2, target = 'b', brief_id = 1`);
    seedPrimaryLead(db, 'c'); // a second primary
  })).toThrow(/primary Lead/);
  expect(state()).toEqual(before);
  healthy(db);
});
