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
      ('review-a', 'r1', 'review', 'review', 1, 'feature', 'delivery', 'done', 20, 20),
      ('review-b', 'r1', 'review', 'review', 2, 'feature', 'delivery', 'done', 20, 20),
      ('merge', 'r1', 'merge', 'merge', 1, 'feature', 'delivery', 'done', 30, 30);
    INSERT INTO sessions (id, agent_name, runner_kind, dispatch_id, state, created_at, updated_at) VALUES
      ('s-build-old', 'builder', 'claude', 'build', 'ended', 11, 11), ('s-build', 'builder', 'claude', 'build', 'ended', 12, 12),
      ('s-a', 'reviewer', 'codex', 'review-a', 'ended', 21, 21), ('s-b', 'reviewer', 'claude', 'review-b', 'ended', 22, 22);
  `);
  const steps = readSliceWaterfall(plainConnection(db), 'w')?.steps ?? [];
  expect(steps.map((step) => [step.stepName, step.sessionId])).toEqual([['build', 's-build'], ['review', 's-a'], ['review', 's-b'], ['merge', null]]);
});

test('slice waterfall: parallel lanes share a round and keep their own ruling and summary; a re-review is round 2', () => {
  const db = migratedProjectDb();
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'First', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('w', 'm1', 'Waterfall', 1, 'active', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 'w', 'Go', '[]', 'active', 10, 10);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, config_json, verdict, summary, workflow_slug, workflow_kind, state, created_at, updated_at) VALUES
      ('l1', 'r1', 'review', 'review', 1, '{"round":"x","lane":0}', 'changes_needed', 'Fix it.\n\nApproved.', 'feature', 'delivery', 'done', 20, 20),
      ('l2', 'r1', 'review', 'review', 2, '{"round":"x","lane":1}', 'approve', 'Approved.', 'feature', 'delivery', 'done', 20, 20),
      ('l3', 'r1', 'review', 'review', 3, '{"round":"y","lane":0}', 'approve', 'Fixed.', 'feature', 'delivery', 'done', 40, 40);
    UPDATE step_dispatches SET config_json = json_set(config_json, '$.own.summary', 'Fix it.') WHERE id = 'l1';
  `);
  const steps = readSliceWaterfall(plainConnection(db), 'w')?.steps ?? [];
  expect(steps.map(({ attempt, round, lane, laneCount, verdict, summary }) => [attempt, round, lane, laneCount, verdict, summary])).toEqual([
    [1, 1, 1, 2, 'changes_needed', 'Fix it.'],
    [2, 1, 2, 2, 'approve', 'Approved.'],
    [3, 2, undefined, undefined, 'approve', 'Fixed.'],
  ]);
});

test('slice waterfall: a step shows all 32 checks a project may configure', () => {
  const db = migratedProjectDb();
  db.exec(`
    INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m1', 'First', 1, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('w', 'm1', 'Waterfall', 1, 'active', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r1', 'w', 'Go', '[]', 'active', 10, 10);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, created_at, updated_at)
      VALUES ('build', 'r1', 'build', 'agent', 1, 'feature', 'delivery', 'done', 10, 10);
    WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 32)
    INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, duration_ms, created_at)
      SELECT 'w', 'build', 'check ' || n, 'passed', 1, n FROM k;
  `);
  const shown = readSliceWaterfall(plainConnection(db), 'w');
  expect(shown?.steps[0]?.checkRuns).toHaveLength(32);
  expect(shown?.truncated).toBe(false);
});
