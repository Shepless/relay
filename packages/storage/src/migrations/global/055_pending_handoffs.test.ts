import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('055 preserves host state, fences handoffs and indexes ordered recovery pages', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 54));
  db.exec(`
    INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p', 'P', '/p', 0, 1, 'P', 1);
    INSERT INTO previews (project_id, state) VALUES ('p', 'failed');
    INSERT INTO github_pulls (project_id, repo, pr_number, pr_kind, local_id, title, url, branch, next_at)
      VALUES ('p', 'o/r', 1, 'slice', 's', 't', 'u', 'b', 42);
    INSERT INTO trigger_wake_hints (project_id, has_preview_trigger) VALUES ('p', 1);
  `);
  const conn = plainConnection(db);
  const migrations = GLOBAL_MIGRATIONS.slice(0, 55);
  expect(migrate(conn, migrations)).toBe(1);
  expect(migrate(conn, migrations)).toBe(0);
  expect(db.prepare('SELECT state, failure_occurrence FROM previews').get()).toEqual({ state: 'failed', failure_occurrence: 0 });
  expect(db.prepare('SELECT next_at, sync_generation, sync_due_at FROM github_pulls').get()).toEqual({ next_at: 42, sync_generation: 0, sync_due_at: null });
  expect(db.prepare('SELECT has_preview_trigger, child_generation, unclean_since FROM trigger_wake_hints').get())
    .toEqual({ has_preview_trigger: 1, child_generation: null, unclean_since: null });

  const enqueue = db.prepare('INSERT INTO pending_handoffs (project_id, occurred_at, detail, due_at) VALUES (?, 1, ?, 1)');
  expect(() => enqueue.run('missing', 'failed')).toThrow(/FOREIGN KEY/);
  expect(() => enqueue.run('p', 'é'.repeat(1025))).toThrow(/CHECK/);
  const first = enqueue.run('p', 'failed').lastInsertRowid;
  expect(() => db.exec("UPDATE pending_handoffs SET detail = 'changed'")).toThrow(/immutable/);
  db.exec('DELETE FROM pending_handoffs');
  const second = enqueue.run('p', 'failed').lastInsertRowid;
  expect(second).toBeGreaterThan(first);
  const stamp = db.prepare('UPDATE previews SET failure_occurrence = ?');
  stamp.run(second);
  expect(() => stamp.run(first)).toThrow(/cannot decrease/);

  expect(() => db.exec('UPDATE github_pulls SET sync_due_at = 1')).toThrow(/CHECK/);
  db.exec('UPDATE github_pulls SET sync_generation = 1, sync_due_at = 1');
  expect(() => db.exec('UPDATE trigger_wake_hints SET child_generation = 1, unclean_since = 1')).toThrow(/CHECK/);
  db.exec('UPDATE trigger_wake_hints SET next_schedule_at = 2, child_generation = 1, unclean_since = 1');
  expect(() => db.exec('UPDATE trigger_wake_hints SET child_generation = NULL')).toThrow(/CHECK/);

  const indexed = (index: string, sql: string) => {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql} LIMIT 10`).all();
    expect(plan.map((row) => row.detail)).toEqual([expect.stringMatching(new RegExp(`^SEARCH .* USING (COVERING )?INDEX ${index} `))]);
  };
  indexed('pending_handoffs_project', "SELECT sequence, detail FROM pending_handoffs WHERE project_id = 'p' AND sequence > 0 ORDER BY sequence");
  indexed('pending_handoffs_due', 'SELECT project_id FROM pending_handoffs WHERE due_at <= 5 ORDER BY due_at, project_id, sequence');
  indexed('github_pulls_sync_due', 'SELECT project_id, pr_number, sync_generation FROM github_pulls WHERE sync_due_at <= 5 ORDER BY sync_due_at, project_id, pr_number');
  indexed('trigger_wake_unclean', 'SELECT project_id FROM trigger_wake_hints WHERE unclean_since <= 5 ORDER BY unclean_since, project_id');
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  db.exec("DELETE FROM projects WHERE id = 'p'");
  expect(db.prepare('SELECT sequence FROM pending_handoffs').all()).toEqual([]);
  db.close();
});
