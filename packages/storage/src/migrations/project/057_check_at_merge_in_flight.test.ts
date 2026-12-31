import { expect, test } from 'vitest';
import { plainConnection } from '../../global/fixture';
import { migrate, PROJECT_MIGRATIONS } from '../../index';
import { migratedProjectDb, seedProject } from '../../project/fixture';

const step = (step_name: string, step_type: string, extra: object = {}) => ({ step_name, step_type, adapter: null, enabled: true, models: [], max_retries: 1, timeout_ms: null, idle_timeout_ms: null, ...extra });
const legacy = JSON.stringify({ steps: [
  step('build', 'agent'), step('test', 'command', { adapter: 'project-check', timeout_ms: 1800000 }), step('review', 'review'),
  step('merge', 'merge', { adapter: 'merge-queue', timeout_ms: 600000 }),
] });

test('in-flight slices leave the legacy Test step and merge repair; finished history is byte-for-byte unchanged', () => {
  const db = migratedProjectDb(PROJECT_MIGRATIONS.slice(0, 56));
  seedProject(db);
  const run = db.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES (?, ?, 'o', ?, 'running', 1, 1, ?)");
  const slice = db.prepare("INSERT INTO slices (id, milestone_id, title, position, state, current_step, created_at, updated_at) VALUES (?, 'm1', 't', 9, ?, ?, 1, 1)");
  const runtime = db.prepare('INSERT INTO pipeline_runtime (slice_id, run_id, check_repairs, updated_at) VALUES (?, ?, 2, 1)');
  for (const [id, state, current, ended] of [['a', 'active', 'test', null], ['stopped', 'active', 'test', 5], ['rebase', 'active', 'rebase_repair', null], ['done', 'completed', 'test', 5], ['rel', 'released', 'test', 5]] as const) {
    slice.run(id, state, current);
    run.run(`r-${id}`, id, legacy, ended);
    runtime.run(id, `r-${id}`);
  }
  db.prepare("UPDATE slices SET hold_code = 'stopped', hold_message = 'Stopped by the owner', hold_since = 1 WHERE id = 'stopped'").run();
  const history = (): string => JSON.stringify([
    db.prepare("SELECT * FROM slices WHERE id IN ('done', 'rel')").all(), db.prepare("SELECT * FROM runs WHERE id IN ('r-done', 'r-rel')").all(), db.prepare('SELECT * FROM step_dispatches').all(),
  ]);
  const finished = history();
  const hold = JSON.stringify(db.prepare("SELECT hold_code, hold_message FROM slices WHERE id = 'stopped'").get());

  expect(migrate(plainConnection(db), PROJECT_MIGRATIONS.slice(0, 57))).toBe(1);

  const current = (id: string): string => (db.prepare('SELECT current_step AS c FROM slices WHERE id = ?').get(id) as { c: string }).c;
  expect([current('a'), current('stopped'), current('rebase')]).toEqual(['review', 'review', 'post_rebase_repair']);
  expect(JSON.stringify(db.prepare("SELECT hold_code, hold_message FROM slices WHERE id = 'stopped'").get())).toBe(hold);
  for (const id of ['r-a', 'r-stopped']) {
    const steps = JSON.parse((db.prepare('SELECT pipeline_json AS j FROM runs WHERE id = ?').get(id) as { j: string }).j).steps;
    expect(steps.map((each: { step_name: string }) => each.step_name)).toEqual(['build', 'review', 'merge']);
    expect(steps[2]).toMatchObject({ checkBeforeMerge: true, timeout_ms: 1800000 });
  }
  expect(db.prepare("SELECT check_repairs AS n FROM pipeline_runtime WHERE slice_id = 'a'").get()).toEqual({ n: 2 });
  expect(history()).toBe(finished);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT slice_id FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id WHERE s.state IN ('queued', 'active')").all().map((row) => JSON.stringify(row)).join('\n');
  expect(plan).not.toMatch(/SCAN s\b/);
  db.close();
});
