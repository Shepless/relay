import type { RpcOutput } from '@relay-v3/contract';
import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { plainConnection, testProject } from '../pipeline/fixture';
import { projectHandlers } from '../views/project-handlers';
import { adviseEfficiency, type BadActorStats } from './advisor';
import { efficiencyReport } from './report';
import { stepTimes } from './rollups';

type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];
type RunnerAbort = BadActorStats['runnerAborts'][number];

const WINDOW = { since: 0, until: 1_000 };

/** A check that trips no rule: a few quick, passing, well-behaved runs. */
const check = (command: string, over: Partial<CheckStat> = {}): CheckStat => ({
  command, runs: 10, passed: 10, failed: 0, timedOut: 0, didNotRun: 0,
  totalDurationMs: 100_000, avgDurationMs: 10_000, maxDurationMs: 12_000, measuredRuns: 10,
  avgLeaseWaitMs: 0, maxLeaseWaitMs: 0, avgCpuBudget: 2, cpuMs: 150_000, cpuParallelism: 1.5,
  peakRssMb: 512, peakProcs: 4, avgHostLoadBefore: 1, maxHostLoadPeak: 2, ...over,
});
const aborts = (runner: string, model: string | null, dispatches: number, aborted: number): RunnerAbort => ({
  runner, model, dispatches, aborts: aborted, noVerdict: aborted, runnerError: 0, toolBlockedBlank: 0, abortRate: aborted / dispatches,
});

const advise = (checkStats: CheckStat[], runnerAborts: RunnerAbort[] = []) =>
  adviseEfficiency([], [], { checkStats, runnerAborts }).map(({ kind, command, route }) => ({ kind, command, route }));

test('stepTimes ranks runner-less command and merge steps beside model steps, through step_dispatches_step_time', async () => {
  const conn = testProject();
  conn.db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1)");
  const insert = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, runner_kind,
      model_id, active_ms, wait_ms, held_ms, cost_usd, state, created_at, updated_at, ended_at)
    VALUES (?, 'r', ?, ?, ?, 'feature', 'delivery', ?, ?, ?, ?, 0, ?, 'done', 10, 10, ?)`);
  insert.run('build', 'build', 'agent', 1, 'claude', 'opus', 20_000, 0, 1, 20);
  insert.run('check', 'check', 'command', 1, null, null, 90_000, 30_000, 0, 20);
  insert.run('merge', 'merge', 'merge', 1, null, null, 40_000, 0, 0, 20);
  insert.run('running', 'check', 'command', 2, null, null, 999_000, 0, 0, null);

  const steps = await withinBudget(conn.db, { maxQueries: 1 }, (db) => stepTimes(plainConnection(db), WINDOW));
  expect(steps.map((step) => [step.stepName, step.activeMs + step.waitMs])).toEqual([['check', 120_000], ['merge', 40_000], ['build', 20_000]]);
  const plan = conn.db.prepare(`EXPLAIN QUERY PLAN SELECT count(*) FROM step_dispatches INDEXED BY step_dispatches_step_time
    WHERE ended_at IS NOT NULL AND workflow_slug IS NOT NULL AND created_at >= 0 AND created_at < 1000`).all() as { detail: string }[];
  expect(plan.map((row) => row.detail).join('\n')).toContain('step_dispatches_step_time');

  const bottlenecks = adviseEfficiency([], steps).filter((s) => s.kind === 'bottleneck').map((s) => s.stepName);
  expect(bottlenecks).toEqual(['check', 'merge', 'build']);
});

test('each bad-actor rule fires on its own signal, with an actionable detail', () => {
  const found = adviseEfficiency([], [], {
    checkStats: [
      check('npm test', { cpuParallelism: 6, avgCpuBudget: 2 }),
      check('npm run e2e', { avgLeaseWaitMs: 45_000, maxLeaseWaitMs: 90_000, avgDurationMs: 60_000 }),
      check('pytest', { runs: 10, passed: 7, timedOut: 3 }),
      check('cargo test', { peakRssMb: 6_000, peakProcs: 12 }),
      check('make check', { avgDurationMs: 400_000, maxDurationMs: 500_000, totalDurationMs: 4_000_000 }),
    ],
    runnerAborts: [aborts('agy', 'gemini', 10, 4), aborts('claude', 'opus', 10, 0)],
  });
  expect(found.map(({ kind, command, route }) => ({ kind, command, route }))).toEqual([
    { kind: 'check_oversubscribed', command: 'npm test', route: null },
    { kind: 'check_contention', command: 'npm run e2e', route: null },
    { kind: 'check_flaky_timeouts', command: 'pytest', route: null },
    { kind: 'check_high_memory', command: 'cargo test', route: null },
    { kind: 'check_slow', command: 'make check', route: null },
    { kind: 'runner_abort_rate', command: null, route: 'agy/gemini' },
  ]);
  expect(found[0]?.detail).toContain('RELAY_CPU_BUDGET');
  expect(found[1]?.detail).toContain('45s');
  expect(found[2]?.detail).toContain('Timed out 3 of 10');
  expect(found[3]?.detail).toContain('6000 MB');
  expect(found[4]?.detail).toContain('400s');
  expect(found[5]?.detail).toContain('Aborted 4 of 10');
});

test('no bad-actor rule fires below its sample threshold or just under its trip point', () => {
  expect(advise([
    // Too few measured runs to judge CPU, lease wait or memory; too few runs to judge duration or timeouts.
    check('few', { runs: 2, passed: 1, timedOut: 1, measuredRuns: 2, cpuParallelism: 9, avgLeaseWaitMs: 999_000, peakRssMb: 9_000, avgDurationMs: 999_000 }),
    // Just under each trip point.
    check('near', {
      cpuParallelism: 3, avgCpuBudget: 2, avgLeaseWaitMs: 29_999, peakRssMb: 4_095, avgDurationMs: 299_999,
      runs: 10, passed: 9, timedOut: 1,
    }),
    // Waits long, but briefly next to how long it runs.
    check('long', { avgLeaseWaitMs: 40_000, avgDurationMs: 100_000 }),
    // Times out every run: broken, not flaky.
    check('hung', { runs: 5, passed: 0, failed: 5, timedOut: 5 }),
    // Never measured.
    check('blind', { measuredRuns: 0, cpuParallelism: null, avgCpuBudget: null, avgLeaseWaitMs: null, peakRssMb: null }),
  ], [aborts('agy', 'gemini', 4, 4), aborts('codex', 'mini', 10, 1)])).toEqual([]);

  // And each fires exactly at its trip point.
  expect(advise([
    check('at', { measuredRuns: 3, cpuParallelism: 3.01, avgCpuBudget: 2, avgLeaseWaitMs: 30_000, avgDurationMs: 300_000, peakRssMb: 4_096, runs: 10, passed: 8, timedOut: 2 }),
  ], [aborts('codex', null, 5, 1)]).map((s) => s.kind)).toEqual([
    'check_oversubscribed', 'check_flaky_timeouts', 'check_high_memory', 'check_slow', 'runner_abort_rate',
  ]);
});

test('bad-actor suggestions come worst first, ties by name, the same whatever order the stats arrive in', () => {
  const checks = [
    check('b', { avgDurationMs: 400_000 }), check('a', { avgDurationMs: 400_000 }), check('c', { avgDurationMs: 900_000 }),
  ];
  const runners = [aborts('x', 'm', 10, 3), aborts('y', 'm', 10, 6), aborts('w', 'm', 20, 6)];
  const expected = [
    { kind: 'check_slow', command: 'c', route: null }, { kind: 'check_slow', command: 'a', route: null }, { kind: 'check_slow', command: 'b', route: null },
    { kind: 'runner_abort_rate', command: null, route: 'y/m' }, { kind: 'runner_abort_rate', command: null, route: 'w/m' },
    { kind: 'runner_abort_rate', command: null, route: 'x/m' },
  ];
  expect(advise(checks, runners)).toEqual(expected);
  expect(advise([...checks].reverse(), [...runners].reverse())).toEqual(expected);
});

test('efficiency.report reads check stats and runner aborts into its suggestions, and its handler is the same report', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 'Build', '[]', 'active', 1, 1)`);
  const dispatch = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, runner_kind,
      model_id, failure_kind, active_ms, state, created_at, updated_at, ended_at)
    VALUES (?, 'r', 'review', 'review', ?, 'feature', 'delivery', 'agy', 'gemini', ?, 1000, 'done', 10, 10, 20)`);
  for (let i = 1; i <= 5; i += 1) dispatch.run(`d${i}`, i, i <= 2 ? 'no_verdict' : null);
  const run = conn.prepare(`INSERT INTO check_runs (command, outcome, classification, duration_ms, cpu_ms, cpu_budget, lease_wait_ms, peak_rss_mb, created_at)
    VALUES ('npm test', ?, ?, 10000, 60000, 2, 0, 256, 50)`);
  for (let i = 0; i < 4; i += 1) run.run('passed', 'passed');

  const input = { ...WINDOW };
  const report = efficiencyReport(conn, () => 500, input);
  expect(report.checkStats).toMatchObject([{ command: 'npm test', runs: 4, cpuParallelism: 6 }]);
  expect(report.suggestions?.map((s) => s.kind)).toEqual(['bottleneck', 'check_oversubscribed', 'runner_abort_rate']);
  expect(await projectHandlers(conn, () => 500)['efficiency.report'](input)).toEqual(report);
  expect(efficiencyReport(conn, () => 500, { ...input, includeSuggestions: false })).toEqual({ ...report, suggestions: undefined });
});
