import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('archiving slices is added by upgrading: nothing starts archived, and its partial indexes exist', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 52));
  seedProject(db);
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('SELECT count(*) AS n FROM slices WHERE archived_at IS NOT NULL').get()).toEqual({ n: 0 });
  expect(db.prepare('SELECT count(*) AS n FROM slices').get()).not.toEqual({ n: 0 });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM slices WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, id DESC').all())).toContain('slices_archived');
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'slices_active_quick'").all()).toHaveLength(1);
  db.close();
});
