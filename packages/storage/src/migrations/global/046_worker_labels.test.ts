import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('046 starts every paired worker and this computer with no labels, and holds only JSON', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 45));
  db.prepare("INSERT INTO workers (id, name, credential_hash, created_at) VALUES ('w1', 'box', ?, 1)").run('a'.repeat(64));

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT labels_json AS labels FROM workers').all()).toEqual([{ labels: '[]' }]);
  expect(db.prepare('SELECT local_labels_json AS labels FROM settings').all()).toEqual([{ labels: '[]' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(() => db.exec("UPDATE workers SET labels_json = 'xcode'")).toThrow(/CHECK/);
});
