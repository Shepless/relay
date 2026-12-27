import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('upgrading turns auto-push on for an existing project, and only on or off is accepted', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 48));

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(db.prepare('SELECT auto_push AS autoPush FROM project_settings').get()).toEqual({ autoPush: 1 });
  expect(() => db.exec('UPDATE project_settings SET auto_push = 2')).toThrow(/CHECK/);
});
