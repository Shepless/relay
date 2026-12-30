import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('052 adds a strict pull request table that goes with its project and finds due checks by index', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 51));
  db.exec("INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'P', '/tmp/p', 0, 1, 'P', 1)");

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  const insert = (kind: string, summary = '{}') =>
    db.prepare("INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch, summary_json) VALUES ('p1', 'o/r', 1, ?, 's1', 't', 'u', 'b', ?)").run(kind, summary);
  expect(() => insert('other')).toThrow(/CHECK/);
  expect(() => insert('slice', 'not json')).toThrow(/CHECK/);
  insert('slice');
  expect(() => insert('milestone')).toThrow(/UNIQUE|PRIMARY/);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const plan = db
    .prepare("EXPLAIN QUERY PLAN SELECT project_id, repo, pr_number, failures FROM github_pulls WHERE resolved_at IS NULL AND next_at <= 5 ORDER BY next_at, project_id, pr_number LIMIT 10")
    .all()
    .map((row) => String(row.detail));
  expect(plan).toEqual([expect.stringContaining('USING INDEX github_pulls_due')]);

  db.exec("DELETE FROM projects WHERE id = 'p1'");
  expect(db.prepare('SELECT count(*) AS n FROM github_pulls').get()).toEqual({ n: 0 });
});
