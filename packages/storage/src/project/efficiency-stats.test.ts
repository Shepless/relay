// project.db 015's efficiency reads: each check command's stats and each runner's abort rate over a time window, each
// one query through its index, proved on a 10,000-row fixture by its plan and by the rows it reads.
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
 * on no runner: a `command` step). Of each 40 codex ones, one aborted with no verdict and one errored; of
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
        CASE i % 40 WHEN 2 THEN 'no_verdict' WHEN 4 THEN 'runner_error' END,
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
  expect(plan).toMatch(/^SEARCH c USING INDEX check_runs_created \(created_at>\? AND created_at<\?\)/);
  expect(plan).toMatch(/^SEARCH d USING INDEX sqlite_autoindex_step_dispatches_1 \(id=\?\)/m);
  expect(plan).not.toMatch(/^SCAN|AUTOMATIC/m);

  // 1000 runs in the window, 250 per command, none run by a step (a baseline); the longest-running command first.
  expect(rows.map((row) => [row.command, row.phase, row.runs])).toEqual([['npm test 3', 'baseline', 250], ['npm test 2', 'baseline', 250], ['npm test 1', 'baseline', 250], ['npm test 0', 'baseline', 250]]);
  const zero = rows.find((row) => row.command === 'npm test 0');
  // i % 4 = 0 in [4000, 5000), all measured: i % 100 = 0 did not run (10), the other i % 20 = 0 timed out (40).
  expect(zero).toEqual({
    cwd: '.', command: 'npm test 0', phase: 'baseline', runs: 250, passed: 200, failed: 50, timedOut: 40, didNotRun: 10,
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

  const counted = await withinBudget(db, { maxQueries: 1 }, (budgeted) => new EfficiencyStore(plainConnection(budgeted)).checkStats(WINDOW));
  expect(counted).toEqual(rows);
  expect(new EfficiencyStore(plainConnection(db)).checkStats({ since: ROWS, until: ROWS * 2 })).toEqual([]);
  db.close();
});

test('checkStats() splits one command by the phase it ran in and leaves out the docs-only check that ran nothing', () => {
  const db = migratedProjectDb();
  db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
      VALUES ('test', 'r', 'test', 'command', 1, 'done', 4000, 4000, 4001), ('merge', 'r', 'merge', 'merge', 1, 'done', 4000, 4000, 4001),
      ('built', 'r', 'merge', 'merge', 2, 'done', 4000, 4000, 4001), ('rebased', 'r', 'merge', 'merge', 3, 'done', 4000, 4000, 4001);
    INSERT INTO check_runs (command, outcome, classification, duration_ms, dispatch_id, created_at) VALUES
      ('npm test', 'passed', 'passed', 300, 'test', 4100), ('npm test', 'failed', 'tests_failed', 200, 'merge', 4100),
      ('npm test', 'failed', 'tests_failed', 100, 'rebased', 4100), ('npm test', 'passed', 'passed', 50, NULL, 4100),
      ('npm test', 'passed', 'passed', 70, 'built', 4100), ('docs-scoped-check', 'passed', 'passed', 0, 'test', 4100);`);
  db.exec(`UPDATE step_dispatches SET config_json = json_object('mergeCheck', json_object('basis', 'as_built')) WHERE id = 'built';
    UPDATE step_dispatches SET config_json = json_object('mergeCheck', json_object('basis', 'rebased')) WHERE id = 'rebased'`);
  // `merge` keeps no merge check record (legacy): it is a re-test, like the rebased one; the as-built one is a first check.
  const rows = new EfficiencyStore(plainConnection(db)).checkStats(WINDOW);
  expect(rows.map(({ command, phase, runs, failed, totalDurationMs }) => ({ command, phase, runs, failed, totalDurationMs }))).toEqual([
    { command: 'npm test', phase: 'initial', runs: 2, failed: 0, totalDurationMs: 370 },
    { command: 'npm test', phase: 'merge_retest', runs: 2, failed: 2, totalDurationMs: 300 },
    { command: 'npm test', phase: 'baseline', runs: 1, failed: 0, totalDurationMs: 50 },
  ]);
  db.close();
});

test('checkStats() keeps one command run in different folders as separate rows, each through the one indexed query', () => {
  const db = migratedProjectDb();
  db.exec(`INSERT INTO check_runs (command, cwd, outcome, classification, duration_ms, created_at) VALUES
    ('npm test', '.', 'passed', 'passed', 100, 4100), ('npm test', 'game', 'failed', 'tests_failed', 300, 4100),
    ('npm test', 'game', 'passed', 'passed', 200, 4100), ('npm test', 'ticket fetcher', 'passed', 'passed', 50, 4100);`);
  const { rows, sql } = readAndPlan(db, (store) => store.checkStats(WINDOW));
  expect(sql).toHaveLength(1);
  expect(planOf(db, sql[0] ?? '', [WINDOW.since, WINDOW.until])).toMatch(/^SEARCH c USING INDEX check_runs_created/);
  expect(rows.map(({ cwd, command, runs, failed, totalDurationMs }) => ({ cwd, command, runs, failed, totalDurationMs }))).toEqual([
    { cwd: 'game', command: 'npm test', runs: 2, failed: 1, totalDurationMs: 500 },
    { cwd: '.', command: 'npm test', runs: 1, failed: 0, totalDurationMs: 100 },
    { cwd: 'ticket fetcher', command: 'npm test', runs: 1, failed: 0, totalDurationMs: 50 },
  ]);
  db.close();
});

test('runnerAbortStats() reads only the window through step_dispatches_efficiency_time, one query with no table scan, on 10,000 dispatches', async () => {
  const db = bigProject();
  const { rows, sql } = readAndPlan(db, (store) => store.runnerAbortStats(WINDOW));
  expect(sql).toHaveLength(1);
  const plan = planOf(db, sql[0] ?? '', [WINDOW.since, WINDOW.until]);
  expect(plan).toMatch(/^SEARCH d USING INDEX step_dispatches_efficiency_time \(created_at>\? AND created_at<\?\)/);
  expect(plan).not.toMatch(/^SCAN|AUTOMATIC/m);

  // In [4000, 5000): 800 dispatches ran on a runner, 400 each; 25 + 25 codex ones aborted, 20 claude ones errored.
  expect(rows).toEqual([
    { runner: 'codex', model: 'gpt-5', dispatches: 400, aborts: 50, noVerdict: 25, runnerError: 25, abortRate: 50 / 400 },
    { runner: 'claude', model: 'opus', dispatches: 400, aborts: 20, noVerdict: 0, runnerError: 20, abortRate: 20 / 400 },
  ]);

  const counted = await withinBudget(db, { maxQueries: 1 }, (budgeted) => new EfficiencyStore(plainConnection(budgeted)).runnerAbortStats(WINDOW));
  expect(counted).toEqual(rows);
  db.close();
});

test('the rankings keep walking their own index beside 015\'s step-time index, which reads command steps too', () => {
  const db = bigProject();
  const { sql } = readAndPlan(db, (store) => [store.stepRankings(WINDOW), store.stepRankings({ ...WINDOW, workflowSlug: 'feature' })]);
  const rankingPlan = (statement: string, ...filters: string[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all({ $until: WINDOW.until }, WINDOW.since, ...filters) as { detail: string }[])
      .map((row) => row.detail).join('\n');
  const ranked = rankingPlan(sql[0] ?? '');
  expect(ranked).toMatch(/INDEX step_dispatches_efficiency_time\b/);
  // A mixed dispatch's reported share is read from its own turns, never a scan of them.
  expect(ranked).toMatch(/SEARCH t USING INDEX turns_dispatch \(dispatch_id=\?\)/);
  // Post-repair rework and final-pass lookups seek step_dispatches_run_created with no scan or subquery temp B-tree.
  expect(ranked).toMatch(/SEARCH r USING INDEX step_dispatches_run_created \(run_id=\? AND created_at>\? AND created_at<\?\)/);
  expect(ranked).not.toMatch(/^SCAN|AUTOMATIC/m);
  expect(ranked.match(/USE TEMP B-TREE.*/g)).toEqual(['USE TEMP B-TREE FOR GROUP BY', 'USE TEMP B-TREE FOR ORDER BY']);
  expect(ranked).toMatch(/SEARCH intervening USING INDEX step_dispatches_run_created/);
  const pinned = rankingPlan(sql[1] ?? '', 'feature');
  expect(pinned).toMatch(/INDEX step_dispatches_efficiency_workflow\b/);
  expect(pinned).not.toMatch(/^SCAN|AUTOMATIC/m);
  expect(pinned.match(/USE TEMP B-TREE.*/g)).toEqual(ranked.match(/USE TEMP B-TREE.*/g));

  const stepTime = 'SELECT step_name, count(*) FROM step_dispatches WHERE ended_at IS NOT NULL AND created_at >= ? AND created_at < ? GROUP BY workflow_slug, step_name';
  expect(planOf(db, stepTime, [WINDOW.since, WINDOW.until])).toMatch(/^SEARCH step_dispatches USING INDEX step_dispatches_step_time\b/);
  expect(db.prepare(stepTime).all(WINDOW.since, WINDOW.until)).toEqual([{ step_name: 'review', 'count(*)': 800 }, { step_name: 'test', 'count(*)': 200 }]);
  db.close();
});

test('healthRuns() reads the passing runs of a span by id, a first read taking only the newest 2,000 runs', () => {
  const db = bigProject();
  const { rows, sql } = readAndPlan(db, (store) => store.healthRuns(store.checkRunsSince(null)));
  expect(sql).toHaveLength(2);
  expect(planOf(db, sql[1] ?? '', [0, 1])).toBe('SEARCH c USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)');
  expect(rows).toHaveLength(1_760);
  expect(rows.at(-1)).toMatchObject({ command: 'npm test 3', createdAt: 9_999, cpuMs: null, passed: null });

  const store = new EfficiencyStore(plainConnection(db));
  expect(store.checkRunsSince(9_990)).toEqual({ after: 9_990, last: 10_000 });
  db.exec('DELETE FROM check_runs WHERE id > 9000'); // the freed ids are used again
  expect(store.checkRunsSince(9_990)).toEqual({ after: 9_000, last: 9_000 });
});

test('unchangedRepairs() reads only failed checks whose own command passed next, a repair between them committing nothing, with no table scan', () => {
  const db = migratedProjectDb();
  db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'done', 0, 0)");
  const step = db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, head_commit, created_at, updated_at, ended_at)
    VALUES (?, 'r', ?, ?, ?, 'ended', ?, ?, ?, ?)`);
  const check = db.prepare('INSERT INTO check_runs (dispatch_id, cwd, command, outcome, classification, output_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  type Ran = readonly [cwd: string, command: string, classification?: string];
  let at = 0;
  const add = (type: string, head: string | null = null, ran: readonly Ran[] = []) => {
    at += 1;
    step.run(`d${at}`, type, type, at, head, at, at, at);
    for (const [cwd, command, failure] of ran) check.run(`d${at}`, cwd, command, failure ? 'failed' : 'passed', failure ?? 'passed', String(at).padStart(64, '0'), at);
    return at;
  };
  /** A check step running `failed`, a repair at `head`, then a check step running `next`; answers when it failed. */
  const cycle = (failed: readonly Ran[], head: string | null, next: readonly Ran[]) => {
    const failedAt = add('command', null, failed);
    add('repair', head);
    add('command', null, next);
    return failedAt;
  };
  const API = ['api', 'pytest'] as const;
  const FAILED = ['api', 'pytest', 'tests_failed'] as const;
  add('build', 'c1');
  const sameHead = cycle([FAILED], 'c1', [API]);
  // A merge step's check failure answered by a repair counts like a legacy test step's.
  const viaMerge = add('merge', null, [FAILED]);
  add('repair', 'c1');
  add('merge', null, [API]);
  const besideAnother = cycle([FAILED, ['web', 'npm test', 'tests_failed']], null, [API, ['web', 'npm test', 'tests_failed']]);
  add('review');
  cycle([FAILED], null, [['web', 'npm test']]); // skipped: only another folder's check ran next
  cycle([FAILED], null, [['.', 'docs-scoped-check']]);
  cycle([FAILED], null, [['api', 'pytest -x']]); // replaced by another command
  cycle([FAILED], null, [FAILED]); // still failing
  add('review');
  cycle([['api', 'pytest', 'timed_out']], null, [API]);
  cycle([API], null, [API]); // the step failed on something else
  cycle([FAILED], 'c2', [API]); // a commit fixed it
  add('command', null, [FAILED]); add('command', null, [API]); // no repair
  // a worker's failure overruled here: the check passed, so the later repair answered nothing it found
  const overruled = cycle([FAILED, API], null, [API]);
  db.prepare(`UPDATE step_dispatches SET config_json = json_object('overruled', json_object('v', 1, 'workerId', 'w')) WHERE id = ?`).run(`d${overruled}`);

  const { rows, sql } = readAndPlan(db, (store) => store.unchangedRepairs({ after: 0, last: 1_000 }, 0));
  expect(rows).toEqual([besideAnother, viaMerge, sameHead].map((failedAt) => ({ cwd: 'api', workId: 'r', outputHash: String(failedAt).padStart(64, '0'), createdAt: failedAt })));
  const plan = planOf(db, sql[0] ?? '', [0, 1_000, 0]);
  expect(plan).toMatch(/^SEARCH p USING INTEGER PRIMARY KEY/);
  expect(plan).not.toMatch(/^SCAN|AUTOMATIC|TEMP B-TREE/m);

  // The overruled worker's passed run is read by id within the span and its dispatch by key, never a scan.
  const overruledRead = readAndPlan(db, (store) => store.overruledRuns({ after: 0, last: 1_000 }));
  expect(overruledRead.rows).toEqual([{ workerId: 'w', workId: 'r', createdAt: expect.any(Number) }]);
  const overruledPlan = planOf(db, overruledRead.sql[0] ?? '', [0, 1_000]);
  expect(overruledPlan).toMatch(/^SEARCH c USING INTEGER PRIMARY KEY/);
  expect(overruledPlan).toMatch(/SEARCH d USING (INTEGER )?PRIMARY KEY|SEARCH d USING INDEX/);
  expect(overruledPlan).not.toMatch(/^SCAN|AUTOMATIC|TEMP B-TREE/m);
});
