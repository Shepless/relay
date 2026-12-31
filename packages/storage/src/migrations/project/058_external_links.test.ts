import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('external links and Work Source settings arrive; existing data is kept and the table is constrained and indexed', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 57));
  seedProject(db);
  const slices = db.prepare('SELECT count(*) AS n FROM slices').get();
  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 58));
  expect(db.prepare('SELECT count(*) AS n FROM slices').get()).toEqual(slices);
  expect(db.prepare('SELECT work_source AS w, github_pr_alerts AS a, github_issue_filter_json AS f FROM project_settings').get()).toEqual({ w: 'local', a: 1, f: '{}' });
  const insert = (id: string, provider: string, path: string | null, slice: string | null = 's1'): unknown =>
    db.prepare("INSERT INTO external_links (id, provider, scope_id, kind, remote_id, external_key, url, title_cache, record_path, slice_id, updated_at) VALUES (?, ?, 'o/r', 'issue', '1', 'o/r#1', 'u', 't', ?, ?, 1)").run(id, provider, path, slice);
  insert('a', 'github', 'reports/external_a.md');
  expect(() => insert('b', 'github', 'reports/external_a.md')).toThrow(); // one link per snapshot file
  expect(() => insert('c', 'gitlab', null)).toThrow();
  expect(() => insert('d', 'github', null, 'nope')).toThrow(); // foreign keys are on
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id FROM external_links WHERE provider = 'github' AND scope_id = 'o/r' AND kind = 'issue' AND remote_id = '1'").all();
  expect(JSON.stringify(plan)).not.toContain('SCAN');
});
