import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb } from '../../project/fixture';

test('a slice is marked while it sits on its own milestone\'s branch, on upgrade and through every later write', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 42));
  const slice = (id: string, milestone: string, landed: string | null) => db.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, landed_branch, created_at, updated_at)
    VALUES (?, ?, 'S', 1, 'completed', ?, 1, 1)`).run(id, milestone, landed);
  db.exec(`INSERT INTO milestones (id, title, position, branch_name, created_at, updated_at) VALUES ('m', 'M', 1, 'milestone/m', 1, 1), ('n', 'N', 2, NULL, 1, 1)`);
  slice('landed', 'm', 'main');
  slice('none', 'm', null);
  slice('own', 'm', 'milestone/m');
  migrate(plainConnection(db), PROJECT_MIGRATIONS);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);

  const marked = () => db.prepare('SELECT id FROM slices WHERE on_own_branch = 1 ORDER BY id').all().map((row) => row.id);
  expect(marked()).toEqual(['own']);
  slice('added', 'm', 'milestone/m');
  db.exec("UPDATE slices SET landed_branch = 'milestone/m' WHERE id = 'none'; UPDATE slices SET milestone_id = 'n' WHERE id = 'own'");
  expect(marked()).toEqual(['added', 'none']);
  db.exec("UPDATE slices SET landed_branch = 'main' WHERE id = 'none'; UPDATE milestones SET branch_name = 'milestone/m' WHERE id = 'n'");
  expect(marked()).toEqual(['added', 'own']);
  db.exec("UPDATE milestones SET branch_name = NULL WHERE id = 'm'");
  expect(marked()).toEqual(['own']);
});
