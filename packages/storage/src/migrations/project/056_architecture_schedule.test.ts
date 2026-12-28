import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('the schedule columns arrive empty and existing auto-refresh settings are kept', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 55));
  seedProject(db);
  db.exec('UPDATE project_settings SET architecture_auto_refresh = 0');
  const before = db.prepare('SELECT count(*) AS n FROM project_settings WHERE architecture_auto_refresh = 0').get() as { n: number };
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('SELECT count(*) AS n FROM project_settings WHERE architecture_auto_refresh = 0 AND architecture_schedule_json IS NULL AND architecture_schedule_updated_at IS NULL').get()).toEqual(before);
  expect(before.n).toBeGreaterThan(0);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
