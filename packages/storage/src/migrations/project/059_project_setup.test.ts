import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

test('setup columns arrive with empty defaults, keep existing settings, and reject malformed values', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 58));
  seedProject(db);
  const before = db.prepare('SELECT work_source AS w, github_pr_alerts AS a FROM project_settings').get();
  migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 59));
  expect(db.prepare('SELECT work_source AS w, github_pr_alerts AS a FROM project_settings').get()).toEqual(before);
  expect(db.prepare('SELECT machine_setup_json AS m, workspace_setup_command AS c, local_files_json AS l, legacy_setup AS s FROM project_settings').get())
    .toEqual({ m: null, c: null, l: '[]', s: 'pending' });
  const set = (column: string, value: string): unknown => db.prepare(`UPDATE project_settings SET ${column} = ?`).run(value);
  expect(() => set('workspace_setup_command', '   ')).toThrow();
  expect(() => set('machine_setup_json', '[]')).toThrow();
  expect(() => set('machine_setup_json', 'nope')).toThrow();
  expect(() => set('local_files_json', '{}')).toThrow();
  expect(() => set('legacy_setup', 'other')).toThrow();
  expect(() => set('machine_setup_json', '{"os":"linux"}')).not.toThrow();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
