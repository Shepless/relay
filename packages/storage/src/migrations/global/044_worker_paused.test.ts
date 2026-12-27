import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('044 leaves every paired worker unpaused and holds only a yes or no', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 43));
  db.prepare("INSERT INTO workers (id, name, credential_hash, created_at) VALUES ('w1', 'box', ?, 1)").run('a'.repeat(64));

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT paused FROM workers').all()).toEqual([{ paused: 0 }]);
  expect(() => db.exec('UPDATE workers SET paused = 2')).toThrow(/CHECK/);
});
