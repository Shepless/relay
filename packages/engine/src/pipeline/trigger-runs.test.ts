import { plainConnection, testProject } from './fixture';
import { expect, test } from 'vitest';
import { readTriggerRuns } from './trigger-runs';

const TRIGGER = '00000000-0000-4000-8003-000000000001';
const RUN = '00000000-0000-4000-8002-000000000001';

test('a trigger run reads a parallel step as succeeded with every lane, in the same statements as a single-model step', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, workflow_kind, trigger_id, created_at, updated_at, ended_at)
    VALUES ('${RUN}', 'o', '{"steps":[{"step_name":"design","step_type":"agent","adapter":null,"enabled":true}]}', 'completed', 'thinking', NULL, 1, 2, 3)`);
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, cron_expr, created_at, updated_at) VALUES ('${TRIGGER}', 'w', 'o', '* * * * *', 1, 1)`);
  conn.db.exec(`UPDATE runs SET trigger_id = '${TRIGGER}'`);
  const insert = conn.db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, outcome, summary, config_json, attempt, created_at, updated_at, ended_at)
    VALUES (?, ?, 'design', 'agent', 'ended', ?, ?, ?, ?, 3, 4, 4)`);
  insert.run('l0', RUN, 'succeeded', 'Kept report "Findings": reports/a.md', '{"round":"r","lane":0}', 1);
  insert.run('l1', RUN, 'failed', 'timed out', '{"round":"r","lane":1}', 2);
  const statements: string[] = [];
  const counted = { ...plainConnection(conn.db), prepare: (text: string) => (statements.push(text), conn.db.prepare(text)) };
  const [run] = await readTriggerRuns(counted as never, TRIGGER as never, 5, undefined);
  const [step] = run!.steps;
  expect(step?.status).toBe('succeeded');
  expect([step?.summary, step?.artifacts.map(({ path }) => path)]).toEqual(['Kept report "Findings": reports/a.md', ['reports/a.md']]);
  expect(step?.lanes?.map(({ lane, state, artifacts }) => [lane, state, artifacts.length])).toEqual([[0, 'succeeded', 1], [1, 'failed', 0]]);
  expect(statements).toHaveLength(3);
});
