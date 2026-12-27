import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('upgrading keeps existing worktrees set up and dispatches on this computer', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 47));
  db.exec(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('w', NULL, 'build', '/w', 'b', 'c', 'ready', 1)`);

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('SELECT setup_pending AS pending FROM worktrees').get()).toEqual({ pending: 0 });
  expect(() => db.exec('UPDATE worktrees SET setup_pending = 2')).toThrow(/CHECK/);
  expect(db.prepare("SELECT count(*) AS n FROM pragma_table_info('step_dispatches') WHERE name = 'worker_id'").get()).toEqual({ n: 1 });
});
