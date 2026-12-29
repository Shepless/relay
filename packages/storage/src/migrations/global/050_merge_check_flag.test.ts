import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('050 lifts delivery merge limits to cover the check step and renames clashing custom steps', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 49));
  db.exec(`
    INSERT INTO workflows (id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES
      ('a', 'a', 'A', 'delivery', 1, 'pause_owner', 0, 1),
      ('b', 'b', 'B', 'delivery', 1, 'pause_owner', 0, 1),
      ('c', 'c', 'C', 'delivery', 1, 'pause_owner', 0, 1);
    INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, adapter, enabled, timeout_ms) VALUES
      (1, 'a', 0, 'test', 'command', 'project-check', 0, 1800000),
      (2, 'a', 1, 'merge', 'merge', 'merge-queue', 1, 600000),
      (3, 'b', 0, 'test', 'command', 'project-check', 1, NULL),
      (4, 'b', 1, 'merge', 'merge', 'merge-queue', 1, 600000),
      (5, 'c', 0, 'check_repair', 'repair', NULL, 1, NULL),
      (6, 'c', 1, 'post_rebase_repair', 'repair', NULL, 1, NULL),
      (7, 'c', 2, 'merge', 'merge', 'merge-queue', 1, 600000);
  `);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare("SELECT id, timeout_ms AS wall FROM workflow_steps WHERE step_type = 'merge' ORDER BY id").all())
    .toEqual([{ id: 2, wall: 1_800_000 }, { id: 4, wall: null }, { id: 7, wall: 1_200_000 }]);
  expect(db.prepare('SELECT step_name FROM workflow_steps WHERE workflow_id = ? ORDER BY position').all('c'))
    .toEqual([{ step_name: 'check_repair_step' }, { step_name: 'post_rebase_repair_step' }, { step_name: 'merge' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
