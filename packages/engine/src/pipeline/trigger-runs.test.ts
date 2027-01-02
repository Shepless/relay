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
  const { runs: [run] } = await readTriggerRuns(counted as never, TRIGGER as never, 5, undefined, () => '');
  const [step] = run!.steps;
  expect(step?.status).toBe('succeeded');
  expect([step?.summary, step?.artifacts.map(({ path }) => path)]).toEqual(['Kept report "Findings": reports/a.md', ['reports/a.md']]);
  expect(step?.lanes?.map(({ lane, state, artifacts }) => [lane, state, artifacts.length])).toEqual([[0, 'succeeded', 1], [1, 'failed', 0]]);
  expect(statements).toHaveLength(4);
});

test('a run card kept in blobs/ still gives the run its records and error', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO sessions (id, agent_name, title, runner_kind, state, is_primary_lead, created_at, updated_at) VALUES ('lead', 'Lead', 'Lead', 'claude', 'idle', 1, 1, 1)`);
  conn.db.exec(`INSERT INTO runs (id, lead_session_id, objective, pipeline_json, state, workflow_kind, created_at, updated_at, ended_at)
    VALUES ('${RUN}', 'lead', 'o', '{"steps":[{"step_name":"design","step_type":"agent","adapter":null,"enabled":true}]}', 'failed', 'thinking', 1, 2, 3)`);
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, cron_expr, created_at, updated_at) VALUES ('${TRIGGER}', 'w', 'o', '* * * * *', 1, 1)`);
  conn.db.exec(`UPDATE runs SET trigger_id = '${TRIGGER}'`);
  conn.db.exec(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at) VALUES ('lead', 'playbook:${RUN}', 1, 'notice', NULL, 1, 1);
    INSERT INTO item_blobs (item_id, hash, size_bytes) SELECT id, '${'a'.repeat(64)}', 5000 FROM items`);
  const card = { steps: [{ name: 'design', artifacts: [{ type: 'report', path: 'reports/a.md' }] }], error: 'out of time' };
  const { runs: [run] } = await readTriggerRuns(conn, TRIGGER as never, 5, undefined, () => JSON.stringify({ text: JSON.stringify(card) }));
  expect([run?.error, run?.reportPath]).toEqual(['out of time', 'reports/a.md']);
});
