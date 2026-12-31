import { expect, onTestFinished, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('retire-prose-066 rolls back archive collisions and retires only the final saved rules and setup note', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 65));
  onTestFinished(() => db.close());
  const upgrade = () => migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 66));
  const insert = db.prepare('INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, 1)');
  const records = db.prepare('SELECT key, value, created_at FROM standing_consents ORDER BY key');
  const note = JSON.stringify({ state: 'done', note: '  Keep this\r\nexactly.  ' });
  insert.run('setup:rules', 'Rules', note);
  insert.run('setup:checks', 'Checks', 'untouched');
  db.exec("UPDATE project_settings SET house_rules = 'earlier'");
  for (const key of ['archive:setup:rules', 'archive:house_rules']) {
    insert.run(key, 'Unrelated', 'occupied');
    const before = records.all();
    expect(upgrade).toThrow(/UNIQUE constraint failed: standing_consents.key/);
    expect(records.all()).toEqual(before);
    expect(db.prepare('SELECT house_rules FROM project_settings').get()).toEqual({ house_rules: 'earlier' });
    db.prepare('DELETE FROM standing_consents WHERE key = ?').run(key);
  }

  const final = '  café\r\n'.repeat(1024);
  db.prepare('UPDATE project_settings SET house_rules = ?').run(final);
  expect(upgrade()).toBe(1);
  expect(records.all()).toEqual([
    { key: 'archive:house_rules', value: final, created_at: 0 },
    { key: 'archive:setup:rules', value: note, created_at: 1 },
    { key: 'setup:checks', value: 'untouched', created_at: 1 },
  ]);
  expect(db.prepare("SELECT 1 FROM pragma_table_info('project_settings') WHERE name = 'house_rules'").get()).toBeUndefined();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
