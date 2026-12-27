import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('042 adds the worker tables and routes existing projects locally, with every link indexed', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 41));
  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'A', '/w/a', 0, 1, 'A', 1)");

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT remote_mode AS mode, remote_needs_json AS needs FROM projects').all()).toEqual([{ mode: 'local', needs: '[]' }]);
  expect(db.prepare("SELECT name FROM pragma_table_list WHERE name IN ('workers', 'worker_projects') AND strict = 1").all()).toHaveLength(2);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(({ detail }) => detail);
  expect(plan("DELETE FROM worker_projects WHERE project_id = 'p1'")).toEqual([expect.stringContaining('worker_projects_project')]);
  expect(plan("SELECT id FROM workers WHERE credential_hash = 'x'")).toEqual([expect.stringContaining('(credential_hash=?)')]);
});
