import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('047 starts every paired worker and this computer with no signed-out tools, and holds only JSON', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 46));
  db.prepare("INSERT INTO workers (id, name, credential_hash, created_at) VALUES ('w1', 'box', ?, 1)").run('a'.repeat(64));

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT ignored_tools_json AS tools FROM workers').all()).toEqual([{ tools: '[]' }]);
  expect(db.prepare('SELECT local_ignored_tools_json AS tools FROM settings').all()).toEqual([{ tools: '[]' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(() => db.exec("UPDATE workers SET ignored_tools_json = 'claude'")).toThrow(/CHECK/);
});
