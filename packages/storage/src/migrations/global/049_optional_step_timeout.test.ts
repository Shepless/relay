import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('049 uncaps AI steps and raises short idle limits while preserving model links and adapter limits', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 48));
  db.exec(`
    INSERT INTO workflows (id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at)
      VALUES ('w', 'custom', 'Custom', 'delivery', 1, 'pause_owner', 0, 1);
    INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, timeout_ms, idle_timeout_ms) VALUES
      (10, 'w', 0, 'build', 'agent', 3600000, 600000),
      (11, 'w', 1, 'review', 'review', 900000, NULL),
      (12, 'w', 2, 'repair', 'repair', 900000, 1800000),
      (13, 'w', 3, 'test', 'command', 900000, 300000),
      (14, 'w', 4, 'approve', 'gate', 86400000, NULL),
      (15, 'w', 5, 'merge', 'merge', 600000, NULL);
    INSERT INTO workflow_step_models (step_id, position, runner, model) VALUES (10, 0, 'claude', 'opus');
  `);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS.slice(0, 49));

  expect(db.prepare('SELECT id, timeout_ms AS wall, idle_timeout_ms AS idle FROM workflow_steps ORDER BY id').all()).toEqual([
    { id: 10, wall: null, idle: 1_200_000 },
    { id: 11, wall: null, idle: null },
    { id: 12, wall: null, idle: 1_800_000 },
    { id: 13, wall: 900_000, idle: 300_000 },
    { id: 14, wall: 86_400_000, idle: null },
    { id: 15, wall: 600_000, idle: null },
  ]);
  expect(db.prepare('SELECT step_id, model FROM workflow_step_models').all()).toEqual([{ step_id: 10, model: 'opus' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(() => db.exec('UPDATE workflow_steps SET timeout_ms = 0')).toThrow(/CHECK/);
});
