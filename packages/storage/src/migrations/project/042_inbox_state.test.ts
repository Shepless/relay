import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('upgrading adds the sparse Inbox state, open to any item kind, and its indexes', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 41));
  db.exec(`INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('told', 'A', 1, 'released', 1, 90), ('untold', 'B', 1, 'completed', 1, 80), ('open', 'C', 1, 'active', 1, 70);
    INSERT INTO pipeline_events (slice_id, kind, from_state, to_state, at) VALUES ('told', 'complete', 'active', 'completed', 40), ('told', 'released', 'completed', 'released', 90);
    INSERT INTO workflow_triggers (id, workflow_slug, cron_expr, objective, created_at, updated_at, name) VALUES ('t', 'audit', '0 0 * * *', 'o', 1, 1, 'T');
    INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at, trigger_id) VALUES ('r', 'o', '{}', 'completed', 'thinking', 1, 1, 30, 't')`);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const insert = db.prepare('INSERT INTO inbox_state (kind, entity_id, occurrence) VALUES (?, ?, ?)');
  insert.run('github_pr', '12', 'a');
  expect(() => insert.run('', '12', 'a')).toThrow(/CHECK/);
  expect(() => insert.run('github_pr', '12', 'b')).toThrow(/UNIQUE/);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((row) => row.name);
  expect(indexes).toEqual(expect.arrayContaining(
    ['inbox_state_snooze', 'slices_hold_recent', 'slices_unpinned_recent', 'runs_thinking_recent', 'sessions_unread'],
  ));

  // when each slice was finished, and when a trigger's newest run ended: taken from history, then kept by later writes
  const finished = () => db.prepare('SELECT id, completed_at AS at FROM slices ORDER BY id').all();
  const result = () => db.prepare('SELECT last_result_at AS at FROM workflow_triggers').get();
  expect([finished(), result()]).toEqual([[{ id: 'open', at: null }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 30 }]);
  db.exec(`UPDATE slices SET state = 'completed', updated_at = 95 WHERE id = 'open'; UPDATE slices SET state = 'released', updated_at = 99;
    INSERT INTO slices (id, title, position, state, created_at, updated_at) VALUES ('imported', 'D', 1, 'completed', 1, 60);
    UPDATE runs SET ended_at = 50 WHERE id = 'r'`);
  expect([finished(), result()]).toEqual([[{ id: 'imported', at: 60 }, { id: 'open', at: 95 }, { id: 'told', at: 40 }, { id: 'untold', at: 80 }], { at: 50 }]);
});
