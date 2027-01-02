import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS, readProjectChecks } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('070 keeps every saved check, unnamed, and accepts a name that is not blank', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 69));
  db.exec("INSERT INTO project_checks (position, cwd, command) VALUES (0, '.', 'npm run lint'), (1, 'game', 'cargo test')");

  migrate(plainConnection(db), PROJECT_MIGRATIONS);

  expect(readProjectChecks(plainConnection(db))).toEqual([{ cwd: '.', command: 'npm run lint' }, { cwd: 'game', command: 'cargo test' }]);
  expect(() => db.exec("UPDATE project_checks SET name = '  ' WHERE position = 0")).toThrow(/CHECK/);
  db.exec("UPDATE project_checks SET name = 'lint' WHERE position = 0");
  expect(readProjectChecks(plainConnection(db))[0]).toEqual({ cwd: '.', command: 'npm run lint', name: 'lint' });
});
