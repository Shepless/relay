import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('upgrading adds the sparse Inbox state, open to any item kind, and its indexes', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 41));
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
});
