import { workflowProblems } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection, storeAt } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('051 drops delivery check steps from host workflows and project overrides, closes positions up and leaves release and thinking alone', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 50));
  db.exec(`
    INSERT INTO projects (id, name, path, position, created_at, title, updated_at) VALUES ('p1', 'P', '/tmp/p', 0, 1, 'P', 1);
    INSERT INTO workflows (id, project_id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES
      ('d', NULL, 'd', 'D', 'delivery', 1, 'pause_owner', 0, 1),
      ('d-p1', 'p1', 'd', 'D', 'delivery', 1, 'pause_owner', 0, 1),
      ('r', NULL, 'r', 'R', 'release', 0, 'pause_owner', 0, 1),
      ('t', NULL, 't', 'T', 'thinking', 0, 'pause_owner', 0, 1);
    INSERT INTO workflow_steps (id, workflow_id, position, step_name, step_type, adapter, enabled) VALUES
      (1, 'd', 0, 'build', 'agent', NULL, 1),
      (2, 'd', 1, 'test', 'command', 'project-check', 1),
      (3, 'd', 2, 'merge', 'merge', 'merge-queue', 1),
      (11, 'd-p1', 0, 'test', 'command', 'project-check', 1),
      (12, 'd-p1', 1, 'build', 'agent', NULL, 1),
      (13, 'd-p1', 2, 'merge', 'merge', 'merge-queue', 1),
      (21, 'r', 0, 'verify', 'command', 'project-check', 1),
      (31, 't', 0, 'think', 'agent', NULL, 1),
      (32, 't', 1, 'check', 'command', 'project-check', 1);
  `);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  const steps = (workflowId: string) => db.prepare('SELECT step_name, position FROM workflow_steps WHERE workflow_id = ? ORDER BY position').all(workflowId);
  const buildThenMerge = [{ step_name: 'build', position: 0 }, { step_name: 'merge', position: 1 }];
  expect([steps('d'), steps('d-p1'), steps('r'), steps('t')]).toEqual([
    buildThenMerge,
    buildThenMerge,
    [{ step_name: 'verify', position: 0 }],
    [{ step_name: 'think', position: 0 }, { step_name: 'check', position: 1 }],
  ]);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const { workflows } = storeAt(db, { now: 1 });
  const delivery = [...workflows.list(), ...workflows.list('p1')].map((scoped) => scoped.workflow).filter((workflow) => workflow.kind === 'delivery');
  expect(delivery.some((workflow) => workflow.id === 'd-p1')).toBe(true);
  for (const workflow of delivery) expect([workflow.slug, workflowProblems(workflow)]).toEqual([workflow.slug, []]);
});
