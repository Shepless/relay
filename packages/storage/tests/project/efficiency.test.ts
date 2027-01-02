import { withinBudget } from '@relay-v3/storage/testing';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { plainConnection } from '../../src/global/fixture';
import { EfficiencyStore } from '../../src/index';
import { readSliceWaterfall } from '../../src/project/efficiency-waterfall';
import { migratedProjectDb } from '../../src/project/fixture';

describe('Efficiency', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 100 * DAY;

  /** One dispatch to seed; each field left out takes its value from `FIRST_PASS_BUILD`. */
  interface Dispatch {
    id: string;
    /** Its own run unless given. */
    run?: string;
    workflow?: [slug: string, kind: string];
    step?: string;
    stepType?: 'agent' | 'review' | 'repair' | 'command' | 'merge';
    route?: [runner: string, model: string, effort: string | null];
    attempt?: number;
    /** The parallel round this dispatch ran as a side-by-side lane of, tagged as the engine tags it in `config_json`. */
    lane?: string;
    outcome?: string;
    repair?: 0 | 1;
    /** input, cache read, cache write */
    tokens?: [number, number, number];
    telemetry?: 'full' | 'partial';
    cost?: number;
    /** NULL for a dispatch costed before 017 stamped its source. */
    source?: 'reported' | 'estimated' | 'mixed' | null;
    activeMs?: number;
    createdAt?: number;
    /** Finished a millisecond after it was created; false leaves it running. */
    ended?: boolean;
    heartbeatAt?: number | null;
  }

  const FIRST_PASS_BUILD: Required<Omit<Dispatch, 'id' | 'run' | 'createdAt' | 'lane'>> = {
    workflow: ['feature', 'delivery'], step: 'build', stepType: 'agent', route: ['claude', 'opus', 'high'], attempt: 1, outcome: 'succeeded', repair: 0,
    tokens: [0, 0, 0], telemetry: 'full', cost: 1, source: null, activeMs: 1000, ended: true, heartbeatAt: null,
  };

  /** A project with the dispatches given, created a day before `NOW` unless they say otherwise. */
  function projectWith(dispatches: Dispatch[]): DatabaseSync {
    const db = migratedProjectDb();
    const addRun = db.prepare("INSERT OR IGNORE INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, 'Build', '[]', 'active', 1, 1)");
    const insert = db.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, slice_kind,
      runner_kind, model_id, effort, outcome, required_repair, input_tokens, cache_read_tokens, cache_write_tokens, telemetry_quality,
      cost_usd, cost_source, active_ms, state, created_at, updated_at, ended_at, last_heartbeat_at, config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'feature', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?, ?, ?, ?, ?)`);
    dispatches.forEach((given, n) => {
      const d = { ...FIRST_PASS_BUILD, run: `run-${given.id}`, createdAt: NOW - DAY + n, ...given };
      addRun.run(d.run);
      insert.run(d.id, d.run, d.step, d.stepType, d.attempt, ...d.workflow, ...d.route, d.outcome, d.repair, ...d.tokens, d.telemetry, d.cost, d.source,
        d.activeMs, d.createdAt, d.createdAt, d.ended ? d.createdAt + 1 : null, d.heartbeatAt,
        d.lane ? JSON.stringify({ round: d.lane, lane: 0, firstTry: true }) : '{}');
    });
    return db;
  }

  const rank = (db: DatabaseSync, filter?: Parameters<EfficiencyStore['stepRankings']>[0]) =>
    withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted), () => NOW).stepRankings(filter));

  test('step rankings group by workflow, step, model and effort in one indexed query, with a cache hit rate over full telemetry or reported cache reads', async () => {
    const db = projectWith([
      { id: 'a', tokens: [100, 300, 100], cost: 2, source: 'estimated', activeMs: 1000 }, // first pass, 60% cache hits; priced by Relay
      { id: 'b', repair: 1, tokens: [0, 5000, 0], telemetry: 'partial', cost: 4, activeMs: 2000 }, // needed a repair; partial, but its cache reads count
      // a fallback that only ever ran a retry: no first-pass rate, ranked after rated models; partial with no cache reads: no cache rate
      { id: 'c', route: ['codex', 'gpt-5', null], attempt: 2, tokens: [100, 0, 0], telemetry: 'partial', cost: 1 },
      { id: 'd', attempt: 2 }, // a retry is never a first pass, nor counted against one
      { id: 'e', workflow: ['research', 'thinking'], step: 'answer' },
      { id: 'running', ended: false }, // not finished: not ranked
      { id: 'old', createdAt: NOW - 40 * DAY }, // outside the default 30-day window
    ]);

    const rows = await rank(db);
    expect(rows.map((row) => [row.workflowSlug, row.stepName, row.runner, row.model, row.dispatches])).toEqual([
      ['feature', 'build', 'claude', 'opus', 3],
      ['feature', 'build', 'codex', 'gpt-5', 1],
      ['research', 'answer', 'claude', 'opus', 1],
    ]);
    expect(rows[0]).toEqual({
      workflowSlug: 'feature', workflowKind: 'delivery', stepType: 'agent', stepName: 'build', runner: 'claude', model: 'opus', effort: 'high', speed: null,
      firstAttemptCount: 2, firstAttemptCostUsd: 6, firstAttemptActiveMs: 3000, firstAttemptTokens: 5500, reworkTokens: 0,
      dispatches: 3, firstPassCount: 1, firstPassRate: 1 / 2, finalPassRate: 1 / 2, repairCount: 1, repairRate: 1 / 3,
      totalCostUsd: 7, avgCostUsd: 7 / 3, reportedCostUsd: 5, estimatedCostUsd: 2, costSource: 'mixed',
      effectiveCostUsd: 3, reworkCostUsd: 0, reworkActiveMs: 0, totalActiveMs: 4000, avgActiveMs: 1333,
      inputTokens: 100, outputTokens: 0, cacheReadTokens: 5300, cacheWriteTokens: 100, cacheHitRate: 5300 / 5500,
    });
    // Dollars costed before 017 stamped a source were the runner's own; retry-only routes have no first-pass or effective rate.
    expect(rows[1]).toMatchObject({ effort: null, firstPassRate: null, finalPassRate: null, effectiveCostUsd: null, reworkCostUsd: 0, reworkActiveMs: 0, cacheHitRate: null, reportedCostUsd: 1, estimatedCostUsd: 0, costSource: 'reported' });

    // Every filter, alone or together, stays one indexed query.
    expect((await rank(db, { workflowKind: 'thinking' })).map((row) => row.workflowSlug)).toEqual(['research']);
    expect(await rank(db, { workflowSlug: 'feature', stepName: 'build', sliceKind: 'feature' })).toHaveLength(2);
    expect(await rank(db, { workflowSlug: 'feature', stepName: 'review' })).toEqual([]);
    expect(await rank(db, { since: 0 })).toHaveLength(3); // the old dispatch joins its group
    expect((await rank(db, { since: 0 }))[0]?.dispatches).toBe(4);
    db.close();
  });

  test('the watchdog finds running dispatches gone quiet, and run measures add up a run, each in one indexed query', async () => {
    const cutOff = NOW - 60_000;
    const db = projectWith([
      { id: 'quiet', run: 'r1', step: 'review', ended: false, heartbeatAt: cutOff - 1 },
      { id: 'alive', ended: false, heartbeatAt: cutOff + 1 },
      { id: 'never-beat', ended: false, createdAt: cutOff - 5 },
      { id: 'just-started', ended: false, createdAt: cutOff + 5 },
      { id: 'finished', run: 'r1', heartbeatAt: cutOff - 1_000, cost: 0.5, activeMs: 300, tokens: [10, 20, 5] },
    ]);
    // Thinking tokens sit inside output tokens, so they add nothing to a run's total.
    db.exec("UPDATE step_dispatches SET output_tokens = 7, thought_tokens = 4 WHERE id = 'finished'");

    const stale = await withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).findStaleDispatches(cutOff));
    expect(stale).toEqual([
      { id: 'quiet', runId: 'r1', createdAt: NOW - DAY, lastHeartbeatAt: cutOff - 1 },
      { id: 'never-beat', runId: 'run-never-beat', createdAt: cutOff - 5, lastHeartbeatAt: null },
    ]);

    const measures = (runId: string) => withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).runMeasures(runId));
    expect(await measures('r1')).toEqual({ activeMs: 1300, waitMs: 0, heldMs: 0, tokens: 42, costUsd: 1.5 });
    expect(await measures('missing')).toEqual({ activeMs: 0, waitMs: 0, heldMs: 0, tokens: 0, costUsd: 0 });
    db.close();
  });

  test('a dispatch costs each turn on its own: reported dollars stay, unreported turns are estimated, unpriced models stay uncosted', async () => {
    const db = migratedProjectDb();
    db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at)
      VALUES ('mixed', 'r', 'build', 'agent', 'done', 1, 1), ('unpriced', 'r', 'review', 'agent', 'done', 1, 1), ('none', 'r', 'plan', 'agent', 'done', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('s', 'Coder', 'agy', 'open', 1, 1);
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, model_id, input_tokens, cost_usd, cost_source, telemetry_quality) VALUES
      ('s', 'mixed', 1, 'task', 'done', 1, 'gemini-4-neon', 1000, 0.5, 'reported', 'full'),
      ('s', 'mixed', 2, 'task', 'done', 1, 'gemini-4-neon', 1000000, 7, 'estimated', 'partial'),
      ('s', 'unpriced', 3, 'task', 'done', 1, 'gemini-4-neon', 1000000, 0, NULL, 'full');`);
    const telemetry = (id: string) =>
      withinBudget(db, { maxQueries: 1 }, (counted) => new EfficiencyStore(plainConnection(counted)).dispatchTelemetry(id));

    const mixed = await telemetry('mixed');
    expect(mixed).toMatchObject({ turnCount: 2, inputTokens: 1_001_000, costSource: 'mixed', telemetryQuality: 'partial' });
    // The saved $7 stands, though today's price for those tokens is $3.
    expect(mixed.costUsd).toBeCloseTo(7.5, 9);
    expect(await telemetry('unpriced')).toMatchObject({ turnCount: 1, costUsd: 0, costSource: null });
    expect(await telemetry('none')).toMatchObject({ turnCount: 0, costUsd: 0, costSource: null, telemetryQuality: null });
  });

  test('step rankings compute effectiveCostUsd, finalPassRate, reworkCostUsd and reworkActiveMs from run sequences', async () => {
    const db = projectWith([
      // Run 1: build passes first time ($1.00).
      { id: 'r1-b1', run: 'r1', route: ['claude', 'opus', 'high'], cost: 1, source: 'reported', activeMs: 1000, createdAt: NOW - DAY + 1 },
      // Run 2: build needs repair ($0.50), then repair runs ($0.40, 2000ms) and succeeds.
      { id: 'r2-b1', run: 'r2', route: ['claude', 'opus', 'high'], repair: 1, cost: 0.5, source: 'reported', activeMs: 1000, createdAt: NOW - DAY + 10 },
      { id: 'r2-fix', run: 'r2', step: 'repair', stepType: 'repair', route: ['codex', 'gpt-5', null], cost: 0.4, source: 'estimated', activeMs: 2000, createdAt: NOW - DAY + 20 },
      // Run 3: review needs repair ($0.20), repair runs ($0.30, 1500ms), re-review succeeds ($0.25, 800ms).
      { id: 'r3-rev1', run: 'r3', step: 'review', stepType: 'review', route: ['agy', 'gemini', null], repair: 1, tokens: [10, 20, 1], cost: 0.2, source: 'estimated', activeMs: 500, createdAt: NOW - DAY + 30 },
      { id: 'r3-fix', run: 'r3', step: 'repair', stepType: 'repair', route: ['codex', 'gpt-5', null], cost: 0.3, source: 'estimated', activeMs: 1500, createdAt: NOW - DAY + 30 },
      { id: 'r3-rev2', run: 'r3', step: 'review', stepType: 'review', route: ['agy', 'gemini', null], attempt: 2, tokens: [12, 30, 2], cost: 0.25, source: 'estimated', activeMs: 800, createdAt: NOW - DAY + 50 },
      // Run 4: unpriced build failed with no repair.
      { id: 'r4-b1', run: 'r4', route: ['codex', 'unpriced', null], outcome: 'failed', cost: 0, source: null, activeMs: 900, createdAt: NOW - DAY + 60 },
    ]);

    const rows = await rank(db);
    const byKey = new Map(rows.map((r) => [`${r.stepName}:${r.model}`, r]));
    expect(byKey.get('build:opus')).toMatchObject({
      dispatches: 2, firstPassRate: 0.5, finalPassRate: 1, avgCostUsd: 0.75,
      effectiveCostUsd: 0.95, reworkCostUsd: 0.4, reworkActiveMs: 2000,
    });
    expect(byKey.get('review:gemini')).toMatchObject({
      dispatches: 2, firstPassRate: 0, finalPassRate: 1, avgCostUsd: 0.225,
      firstAttemptCount: 1, firstAttemptCostUsd: 0.2, firstAttemptActiveMs: 500, firstAttemptTokens: 31, reworkTokens: 44,
      effectiveCostUsd: 0.75, reworkCostUsd: 0.55, reworkActiveMs: 2300,
    });
    expect(byKey.get('build:unpriced')).toMatchObject({
      dispatches: 1, firstPassRate: 0, finalPassRate: 0, effectiveCostUsd: null, reworkCostUsd: 0, reworkActiveMs: 0,
    });
    db.close();
  });

  test('only the failing step owns its retry or repair, even with tied timestamps and later failures', async () => {
    const db = projectWith([
      { id: 'plan', run: 'r', step: 'plan', outcome: 'failed' },
      { id: 'build', run: 'r', outcome: 'failed' },
      { id: 'retry', run: 'r', attempt: 2, cost: 0.1, activeMs: 100 },
      { id: 'review', run: 'r', step: 'review', stepType: 'review', repair: 1, createdAt: NOW - 1 },
      { id: 'repair', run: 'r', step: 'repair', stepType: 'repair', cost: 0.4, activeMs: 400, createdAt: NOW - 1 },
      { id: 'later', run: 'r', step: 'review', stepType: 'review', attempt: 2, createdAt: NOW },
    ]);
    const rows = await rank(db, { until: NOW });
    const step = (name: string) => rows.find((row) => row.stepName === name);
    expect(step('plan')).toMatchObject({ finalPassRate: 0, reworkCostUsd: 0 });
    expect(step('build')).toMatchObject({ finalPassRate: 1, effectiveCostUsd: 1.1, reworkCostUsd: 0.1, reworkActiveMs: 100 });
    expect(step('review')).toMatchObject({ finalPassRate: 0, effectiveCostUsd: 1.4, reworkCostUsd: 0.4, reworkActiveMs: 400 });
    expect(rows.reduce((sum, row) => sum + row.reworkCostUsd, 0)).toBe(0.5);
    db.close();
  });

  test('side-by-side lanes of a first round are first tries with no rework; a later round after a repair is rework', async () => {
    const untagged = ['a', 'b', 'c'].map((id, n): Dispatch => ({ id, run: 'one', step: 'review', stepType: 'review', route: ['claude', `m${n}`, null], attempt: n + 1 }));
    const lanes = untagged.map((lane): Dispatch => ({ ...lane, lane: 'r1' }));
    const rows = await rank(projectWith(lanes.map((lane) => (lane.id === 'b' ? { ...lane, outcome: 'failed' } : lane))));
    expect(rows.map((row) => [row.model, row.firstAttemptCount, row.reworkCostUsd, row.finalPassRate]).sort()).toEqual([['m0', 1, 0, 1], ['m1', 1, 0, 0], ['m2', 1, 0, 1]]);
    expect(rows.find((row) => row.model === 'm1')?.firstPassRate).toBe(0);
    // Legacy: the same shape without the tag still counts attempts 2 and 3 as retries.
    const legacy = await rank(projectWith(untagged));
    expect(legacy.reduce((n, row) => n + row.firstAttemptCount, 0)).toBe(1);

    // Two lanes ask for changes, a repair runs, and round 2 re-reviews: round 2 is rework owned by round 1, never a first try.
    const round1 = lanes.slice(0, 2).map((lane): Dispatch => ({ ...lane, run: 'two', repair: 1 }));
    const fix: Dispatch = { id: 'fix', run: 'two', step: 'repair', stepType: 'repair', attempt: 3 };
    const round2 = round1.map((lane, n): Dispatch => ({ ...lane, id: `${lane.id}2`, attempt: n + 4, repair: 0, lane: 'r2' }));
    const rounds = (await rank(projectWith([...round1, fix, ...round2]))).filter((row) => row.stepName === 'review');
    expect(rounds.map((row) => [row.model, row.dispatches, row.firstAttemptCount, row.reworkCostUsd, row.finalPassRate]).sort()).toEqual([['m0', 2, 1, 2, 1], ['m1', 2, 1, 2, 1]]);
  });
});

// project.db 015's efficiency reads: each check command's stats and each runner's abort rate over a time window, each
// one query through its index, proved on a 10,000-row fixture by its plan and by the rows it reads.
describe('Efficiency stats', () => {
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
});

describe('Slice waterfall', () => {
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
});
