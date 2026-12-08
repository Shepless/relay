// project.db 015's efficiency reads: each check command's stats and each runner's abort rate over a time window, each
// one query through its index, proved on a 10,000-row fixture by its plan and by the rows it reads.
import { RPC_CATALOG } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { plainConnection } from '../global/fixture';
import { EfficiencyStore } from '../index';
import { migratedProjectDb } from './fixture';

const ROWS = 10_000;
/** The window the reads ask for: rows created in [4000, 5000), a tenth of the fixture. */
const WINDOW = { since: 4_000, until: 5_000 };

/**
 * 10,000 check runs over 4 commands, one created each millisecond: every 25th did not run, every other 10th timed out, every
 * other one measured (CPU, memory, load and lease wait); and 10,000 finished dispatches over 2 runners (every 5th
 * on no runner: a `command` step). Of each 40 codex ones, one aborted with no verdict and one was blocked blank; of
 * each 50 claude ones, one errored (an abort) and one failed its tests (not an abort).
 */
function bigProject(): DatabaseSync {
  const db = migratedProjectDb();
  db.exec(`
    INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'done', 0, 0);
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO check_runs (command, outcome, classification, duration_ms, lease_wait_ms, cpu_budget, cpu_ms, peak_rss_mb, peak_procs,
        host_load_before, host_load_peak, created_at)
      SELECT 'npm test ' || (i % 4),
        CASE WHEN i % 10 = 0 OR i % 25 = 0 THEN 'failed' ELSE 'passed' END,
        CASE WHEN i % 25 = 0 THEN 'did_not_run' WHEN i % 10 = 0 THEN 'timed_out' ELSE 'passed' END,
        1000 + i % 4 * 100,
        CASE WHEN i % 2 = 0 THEN i % 7 * 10 END,
        CASE WHEN i % 2 = 0 THEN 2 END,
        CASE WHEN i % 2 = 0 THEN (i % 4 + 1) * 1000 END,
        CASE WHEN i % 2 = 0 THEN 100 + i % 300 END,
        CASE WHEN i % 2 = 0 THEN 1 + i % 9 END,
        CASE WHEN i % 2 = 0 THEN 0.5 END,
        CASE WHEN i % 2 = 0 THEN 1.0 + (i % 5) END,
        i
      FROM n;
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS - 1})
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, runner_kind, model_id, state,
        failure_kind, created_at, updated_at, ended_at)
      SELECT 'd' || i, 'r', CASE WHEN i % 5 = 0 THEN 'test' ELSE 'review' END, CASE WHEN i % 5 = 0 THEN 'command' ELSE 'review' END,
        i + 1, 'feature', 'delivery',
        CASE WHEN i % 5 = 0 THEN NULL WHEN i % 2 = 0 THEN 'codex' ELSE 'claude' END,
        CASE WHEN i % 5 = 0 THEN NULL WHEN i % 2 = 0 THEN 'gpt-5' ELSE 'opus' END,
        'ended',
        CASE i % 40 WHEN 2 THEN 'no_verdict' WHEN 4 THEN 'tool_blocked_blank' END,
        i, i, i + 1
      FROM n;
    UPDATE step_dispatches SET failure_kind = 'runner_error' WHERE created_at % 50 = 1;
    UPDATE step_dispatches SET failure_kind = 'tests_failed' WHERE created_at % 50 = 3;
    ANALYZE;`);
  return db;
}

const planOf = (db: DatabaseSync, sql: string, args: readonly number[]): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail).join('\n');

/** Runs `read` on a store over `db` and records each statement it prepares, so its plan can be asked for. */
function readAndPlan<T>(db: DatabaseSync, read: (store: EfficiencyStore) => T): { rows: T; sql: string[] } {
  const conn = plainConnection(db);
  const sql: string[] = [];
  const prepare = conn.prepare.bind(conn);
  conn.prepare = ((text: string) => (sql.push(text), prepare(text))) as typeof conn.prepare;
  return { rows: read(new EfficiencyStore(conn, () => WINDOW.until)), sql };
}

test('checkStats() reads only the window through check_runs_created, one query with no table scan, on 10,000 check runs', async () => {
  const db = bigProject();
  const { rows, sql } = readAndPlan(db, (store) => store.checkStats(WINDOW));
  expect(sql).toHaveLength(1);
  const plan = planOf(db, sql[0] ?? '', [WINDOW.since, WINDOW.until]);
  expect(plan).toMatch(/^SEARCH check_runs USING INDEX check_runs_created \(created_at>\? AND created_at<\?\)/);
  expect(plan).not.toMatch(/^SCAN check_runs\b|AUTOMATIC/m);

  // 1000 runs in the window, 250 per command; the longest-running command first.
  expect(rows.map((row) => [row.command, row.runs])).toEqual([['npm test 3', 250], ['npm test 2', 250], ['npm test 1', 250], ['npm test 0', 250]]);
  const zero = rows.find((row) => row.command === 'npm test 0');
  // i % 4 = 0 in [4000, 5000), all measured: i % 100 = 0 did not run (10), the other i % 20 = 0 timed out (40).
  expect(zero).toEqual({
    command: 'npm test 0', runs: 250, passed: 200, failed: 50, timedOut: 40, didNotRun: 10,
    totalDurationMs: 250_000, avgDurationMs: 1000, maxDurationMs: 1000, measuredRuns: 250,
    avgLeaseWaitMs: expect.any(Number) as number, maxLeaseWaitMs: 60, avgCpuBudget: 2, cpuMs: 250_000, cpuParallelism: 1,
    peakRssMb: 396, peakProcs: 9, avgHostLoadBefore: 0.5, maxHostLoadPeak: 5,
  });
  // `npm test 2`: twice the CPU time over a little more wall time, on a budget of 2.
  expect(rows.find((row) => row.command === 'npm test 2')?.cpuParallelism).toBeCloseTo(3000 / 1200);
  // The odd commands were never measured: their measures are unknown, not zero.
  expect(rows.find((row) => row.command === 'npm test 1')).toMatchObject({
    measuredRuns: 0, avgLeaseWaitMs: null, maxLeaseWaitMs: null, avgCpuBudget: null, cpuMs: null, cpuParallelism: null,
    peakRssMb: null, peakProcs: null, avgHostLoadBefore: null, maxHostLoadPeak: null,
  });
  // What it answers is what the `efficiency.report` contract carries.
  expect(() => RPC_CATALOG['efficiency.report'].output.parse({ since: WINDOW.since, until: WINDOW.until, rows: [], checkStats: rows })).not.toThrow();

  const counted = await withinBudget(db, { maxQueries: 1 }, (budgeted) => new EfficiencyStore(plainConnection(budgeted)).checkStats(WINDOW));
  expect(counted).toEqual(rows);
  expect(new EfficiencyStore(plainConnection(db)).checkStats({ since: ROWS, until: ROWS * 2 })).toEqual([]);
  db.close();
});

test('runnerAbortStats() reads only the window through step_dispatches_efficiency_time, one query with no table scan, on 10,000 dispatches', async () => {
  const db = bigProject();
  const { rows, sql } = readAndPlan(db, (store) => store.runnerAbortStats(WINDOW));
  expect(sql).toHaveLength(1);
  const plan = planOf(db, sql[0] ?? '', [WINDOW.since, WINDOW.until]);
  expect(plan).toMatch(/^SEARCH step_dispatches USING INDEX step_dispatches_efficiency_time \(created_at>\? AND created_at<\?\)/);
  expect(plan).not.toMatch(/^SCAN step_dispatches\b|AUTOMATIC/m);

  // In [4000, 5000): 800 dispatches ran on a runner, 400 each; 25 + 25 codex ones aborted, 20 claude ones errored.
  expect(rows).toEqual([
    { runner: 'codex', model: 'gpt-5', dispatches: 400, aborts: 50, noVerdict: 25, runnerError: 0, toolBlockedBlank: 25, abortRate: 50 / 400 },
    { runner: 'claude', model: 'opus', dispatches: 400, aborts: 20, noVerdict: 0, runnerError: 20, toolBlockedBlank: 0, abortRate: 20 / 400 },
  ]);

  const counted = await withinBudget(db, { maxQueries: 1 }, (budgeted) => new EfficiencyStore(plainConnection(budgeted)).runnerAbortStats(WINDOW));
  expect(counted).toEqual(rows);
  db.close();
});

test('the rankings keep walking their own index beside 015\'s step-time index, which reads command steps too', () => {
  const db = bigProject();
  const { sql } = readAndPlan(db, (store) => [store.stepRankings(WINDOW), store.stepRankings({ ...WINDOW, workflowSlug: 'feature' })]);
  expect(planOf(db, sql[0] ?? '', [WINDOW.since, WINDOW.until])).toMatch(/INDEX step_dispatches_efficiency_time\b/);
  expect(planOf(db, sql[1] ?? '', [WINDOW.since, WINDOW.until, 0])).toMatch(/INDEX step_dispatches_efficiency_workflow\b/);

  const stepTime = 'SELECT step_name, count(*) FROM step_dispatches WHERE ended_at IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY workflow_slug, step_name';
  expect(planOf(db, stepTime, [WINDOW.since, WINDOW.until])).toMatch(/^SEARCH step_dispatches USING INDEX step_dispatches_step_time\b/);
  expect(db.prepare(stepTime).all(WINDOW.since, WINDOW.until)).toEqual([{ step_name: 'review', 'count(*)': 800 }, { step_name: 'test', 'count(*)': 200 }]);
  db.close();
});
