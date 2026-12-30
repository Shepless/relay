import { DEFAULT_WORKFLOW_TEMPLATES, workflowProblems } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('051 drops delivery check steps, closes positions up and leaves release verify alone', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 50));
  db.exec(`
    INSERT INTO workflows (id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES
      ('d', 'd', 'D', 'delivery', 1, 'pause_owner', 0, 1),
      ('r', 'r', 'R', 'release', 0, 'pause_owner', 0, 1);
    INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, adapter, enabled) VALUES
      (1, 'd', 0, 'build', 'agent', NULL, 1),
      (2, 'd', 1, 'test', 'command', 'project-check', 1),
      (3, 'd', 2, 'merge', 'merge', 'merge-queue', 1),
      (4, 'r', 0, 'verify', 'command', 'project-check', 1);
  `);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  expect(db.prepare('SELECT step_name, position FROM workflow_steps WHERE workflow_id = ? ORDER BY position').all('d'))
    .toEqual([{ step_name: 'build', position: 0 }, { step_name: 'merge', position: 1 }]);
  expect(db.prepare('SELECT step_name FROM workflow_steps WHERE workflow_id = ?').all('r')).toEqual([{ step_name: 'verify' }]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  for (const template of Object.values(DEFAULT_WORKFLOW_TEMPLATES).filter((found) => found.kind === 'delivery')) {
    expect(workflowProblems({ ...template, steps: template.steps })).toEqual([]);
  }
});
