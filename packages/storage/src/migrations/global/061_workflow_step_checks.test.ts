import { expect, test } from 'vitest';
import { migratedGlobalDb, plainConnection, storeAt } from '../../global/fixture';
import { migrate } from '../runner';
import { GLOBAL_MIGRATIONS } from './index';

test('061 keeps every saved workflow, whose steps run all checks, and refuses names that are not JSON', () => {
  const db = migratedGlobalDb(GLOBAL_MIGRATIONS.slice(0, 60));
  db.exec(`
    INSERT INTO workflows (id, slug, title, kind, uses_worktree, on_failure, built_in, updated_at) VALUES ('a', 'a', 'A', 'delivery', 1, 'pause_owner', 0, 1);
    INSERT INTO workflow_steps (workflow_id, position, step_name, step_type, adapter, timeout_ms) VALUES
      ('a', 0, 'checks', 'command', 'project-check', 1000), ('a', 1, 'merge', 'merge', 'merge-queue', 1000);
  `);

  migrate(plainConnection(db), GLOBAL_MIGRATIONS);

  const steps = storeAt(db, { now: 1 }).workflows.list()[0]!.workflow.steps;
  expect(steps.map((step) => step.step_name)).toEqual(['checks', 'merge']);
  expect(steps.some((step) => 'checkNames' in step)).toBe(false);
  expect(() => db.exec("UPDATE workflow_steps SET check_names_json = 'lint'")).toThrow(/CHECK/);
});
