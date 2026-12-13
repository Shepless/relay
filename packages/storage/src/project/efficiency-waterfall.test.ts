import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { readSliceWaterfall } from './efficiency-waterfall';
import { migratedProjectDb } from './fixture';

test('slice waterfall: each step carries its latest worker session, null when it had none', () => {
  const db = migratedProjectDb();
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'First', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('w', 'm1', 'Waterfall', 1, 'active', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 'w', 'Go', '[]', 'active', 10, 10);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, created_at, updated_at) VALUES
      ('build', 'r1', 'build', 'agent', 1, 'feature', 'delivery', 'done', 10, 10),
      ('review-a', 'r1', 'review_a', 'review', 1, 'feature', 'delivery', 'done', 20, 20),
      ('review-b', 'r1', 'review_b', 'review', 1, 'feature', 'delivery', 'done', 20, 20),
      ('merge', 'r1', 'merge', 'merge', 1, 'feature', 'delivery', 'done', 30, 30);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES
      ('s-build-old', 'builder', 'claude', 'build', 'ended', 11, 11), ('s-build', 'builder', 'claude', 'build', 'ended', 12, 12),
      ('s-a', 'reviewer', 'codex', 'review-a', 'ended', 21, 21), ('s-b', 'reviewer', 'claude', 'review-b', 'ended', 22, 22);
  `);
  const steps = readSliceWaterfall(plainConnection(db), 'w')?.steps ?? [];
  expect(steps.map((step) => [step.stepName, step.sessionId])).toEqual([['build', 's-build'], ['review_a', 's-a'], ['review_b', 's-b'], ['merge', null]]);
});
