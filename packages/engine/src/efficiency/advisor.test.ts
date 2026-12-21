import { RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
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
  command, phase: 'initial', runs: 10, passed: 10, failed: 0, timedOut: 0, didNotRun: 0,
  totalDurationMs: 100_000, avgDurationMs: 10_000, maxDurationMs: 12_000, measuredRuns: 10,
  avgLeaseWaitMs: 0, maxLeaseWaitMs: 0, avgCpuBudget: 2, cpuMs: 150_000, cpuParallelism: 1.5,
  peakRssMb: 512, peakProcs: 4, avgHostLoadBefore: 1, maxHostLoadPeak: 2, ...over,
});
const aborts = (runner: string, model: string | null, dispatches: number, aborted: number): RunnerAbort => ({
  runner, model, dispatches, aborts: aborted, noVerdict: aborted, runnerError: 0, abortRate: aborted / dispatches,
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

  const bottlenecks = adviseEfficiency([], steps).map((s) => [s.stepName, s.impactMs]);
  expect(bottlenecks).toEqual([['check', 30_000], ['merge', 0], ['build', 0]]);
});

test('each bad-actor rule fires on its own signal, with an actionable detail', () => {
  const found = adviseEfficiency([], [], {
    checkStats: [
      check('npm test', { cpuParallelism: 6, avgCpuBudget: 2 }),
      check('npm run e2e', { avgLeaseWaitMs: 45_000, maxLeaseWaitMs: 90_000, avgDurationMs: 60_000 }),
      check('pytest', { runs: 10, passed: 7, timedOut: 3 }),
      check('cargo test', { peakRssMb: 6_000, peakProcs: 12 }),
      check('make check', { avgDurationMs: 400_000, maxDurationMs: 500_000, totalDurationMs: 4_000_000 }),
      check('npm test', { phase: 'merge_retest', runs: 4, passed: 2, failed: 2 }),
    ],
    runnerAborts: [aborts('agy', 'gemini', 10, 4), aborts('claude', 'opus', 10, 0)],
  });
  expect(found.map(({ kind, command, route }) => ({ kind, command, route }))).toEqual([
    { kind: 'check_oversubscribed', command: 'npm test', route: null },
    { kind: 'check_contention', command: 'npm run e2e', route: null },
    { kind: 'check_flaky_timeouts', command: 'pytest', route: null },
    { kind: 'check_high_memory', command: 'cargo test', route: null },
    { kind: 'check_slow', command: 'make check', route: null },
    { kind: 'merge_retest_overhead', command: 'npm test', route: null },
    { kind: 'runner_abort_rate', command: null, route: 'agy/gemini' },
  ]);
  expect(found.map((s) => s.impactMs)).toEqual([undefined, 450_000, undefined, undefined, 4_000_000, 100_000, undefined]);
  expect(found[0]?.detail).toContain('RELAY_CPU_BUDGET');
  expect(found[1]?.detail).toContain('45s');
  expect(found[2]?.detail).toContain('Timed out 3 of 10');
  expect(found[3]?.detail).toContain('6000 MB');
  expect(found[4]?.detail).toContain('400s');
  expect(found[5]?.detail).toMatch(/^Merge retest: 4 retests after merging main failed 2 \(50%\)/);
  expect(found[6]?.detail).toContain('Aborted 4 of 10');
});

test('a suggestion about a check outside the repository root names its folder, and the same command in two folders is judged apart', () => {
  const found = adviseEfficiency([], [], {
    checkStats: [
      check('npm test', { cwd: 'game', phase: 'merge_retest', runs: 4, passed: 2, failed: 2 }),
      check('npm test', { cwd: '.', cpuParallelism: 6, avgCpuBudget: 2 }),
      check('npm test', { cwd: 'ticket fetcher', cpuParallelism: 6, avgCpuBudget: 2 }),
    ],
    runnerAborts: [],
  });
  expect(found.map(({ kind, cwd, detail }) => [kind, cwd, detail.split(':')[0]])).toEqual([
    ['check_oversubscribed', undefined, 'Runs 6.0 CPUs in parallel on a budget of 2.0'],
    ['check_oversubscribed', 'ticket fetcher', 'ticket fetcher'],
    ['merge_retest_overhead', 'game', 'game · Merge retest'],
  ]);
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
    // Too few merge retests, and retests just under both trip points; an initial check failing as often is no retest overhead.
    check('retest few', { phase: 'merge_retest', runs: 2, passed: 0, failed: 2, totalDurationMs: 900_000 }),
    check('retest near', { phase: 'merge_retest', runs: 10, passed: 8, failed: 2, totalDurationMs: 299_999 }),
    check('initial fails', { runs: 4, passed: 2, failed: 2, totalDurationMs: 900_000 }),
  ], [aborts('agy', 'gemini', 4, 4), aborts('codex', 'mini', 10, 1)])).toEqual([]);

  // And each fires exactly at its trip point.
  expect(advise([
    check('at', { measuredRuns: 3, cpuParallelism: 3.01, avgCpuBudget: 2, avgLeaseWaitMs: 30_000, avgDurationMs: 300_000, peakRssMb: 4_096, runs: 10, passed: 8, timedOut: 2 }),
    check('retest fails', { phase: 'merge_retest', runs: 4, passed: 3, failed: 1 }),
    check('retest long', { phase: 'merge_retest', runs: 3, totalDurationMs: 300_000 }),
  ], [aborts('codex', null, 5, 1)]).map((s) => [s.kind, s.command])).toEqual([
    ['check_oversubscribed', 'at'], ['check_flaky_timeouts', 'at'], ['check_high_memory', 'at'], ['check_slow', 'at'],
    ['merge_retest_overhead', 'retest long'], ['merge_retest_overhead', 'retest fails'], ['runner_abort_rate', null],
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

test('efficiency.report reads check stats by phase, runner aborts and every overview rollup, and its handler is the same report', async () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, version, created_at, updated_at, released_at)
      VALUES ('rel', 'm1', 'k', 'First release', 'git-tag', 'released', '1.0.0', 100, 100, 100);
    INSERT INTO slices (id, milestone_id, title, position, state, release_id, created_at, updated_at) VALUES ('s', 'm1', 'S', 1, 'released', 'rel', 1, 1);
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 's', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, state, created_at, updated_at, ended_at)
      VALUES ('m', 'r', 'merge', 'merge', 1, 'feature', 'delivery', 'done', 10, 10, 20);`);
  const dispatch = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, workflow_slug, workflow_kind, runner_kind,
      model_id, failure_kind, verdict, active_ms, state, created_at, updated_at, ended_at)
    VALUES (?, 'r', 'review', 'review', ?, 'feature', 'delivery', 'agy', 'gemini', ?, ?, 1000, 'done', 10, 10, 20)`);
  for (let i = 1; i <= 5; i += 1) dispatch.run(`d${i}`, i, i <= 2 ? 'no_verdict' : null, i <= 2 ? null : 'approve');
  const run = conn.prepare(`INSERT INTO check_runs (command, outcome, classification, duration_ms, cpu_ms, cpu_budget, lease_wait_ms, peak_rss_mb, dispatch_id, created_at)
    VALUES (?, ?, ?, 10000, ?, 2, 0, 256, ?, 50)`);
  for (let i = 0; i < 4; i += 1) run.run('npm test', 'passed', 'passed', 60_000, null); // a baseline of main, oversubscribed
  for (let i = 0; i < 3; i += 1) run.run('npm test', 'failed', 'tests_failed', null, 'm'); // every retest after the merge failed
  run.run('docs-scoped-check', 'passed', 'passed', null, 'm'); // ran nothing: never a check stat

  const input = { ...WINDOW };
  const report = efficiencyReport(conn, () => 500, input);
  expect(RPC_CATALOG['efficiency.report'].output.parse(report)).toEqual(report);
  expect(report.checkStats.map(({ command, phase, runs }) => [command, phase, runs])).toEqual([['npm test', 'baseline', 4], ['npm test', 'merge_retest', 3]]);
  expect(report.checkStats[0]).toMatchObject({ cpuParallelism: 6 });
  expect(report.suggestions?.map((s) => s.kind)).toEqual(['bottleneck', 'check_oversubscribed', 'merge_retest_overhead', 'runner_abort_rate']);
  expect(report.suggestions?.[1]?.detail).toMatch(/^Baseline on main: /);
  expect(report).toMatchObject({
    releases: [{ releaseId: 'rel', sliceCount: 1 }],
    spend: { categories: [{ category: 'delivery', dispatches: 6 }] },
    timeSplit: { baselineCheckMs: 40_000, mergeRetestMs: 30_000, initialCheckMs: 0, llmActiveMs: 5000 },
    failures: [{ failureKind: 'no_verdict', count: 2 }],
    verdicts: [{ verdict: 'approve', count: 3 }],
    cacheByModel: [{ runner: 'agy', model: 'gemini', dispatches: 5 }],
  });
  expect(efficiencyReport(conn, () => 500, { ...input, releaseLimit: 1 }).releases).toHaveLength(1);
  expect(await projectHandlers(conn, () => 500)['efficiency.report'](input)).toEqual(report);
  expect(efficiencyReport(conn, () => 500, { ...input, includeSuggestions: false })).toEqual({ ...report, suggestions: undefined });
});

type Ranking = Parameters<typeof adviseEfficiency>[0][number];
const route = (model: string, avgCostUsd: number, firstPassRate: number, costSource: Ranking['costSource']): Ranking => ({
  workflowSlug: 'feature', workflowKind: 'delivery', stepType: 'agent', stepName: 'build', runner: 'claude', model, effort: null, speed: null,
  firstAttemptCount: 10, firstAttemptCostUsd: avgCostUsd * 10, firstAttemptActiveMs: 0, firstAttemptTokens: 0, reworkTokens: 0,
  dispatches: 10, firstPassCount: firstPassRate * 10, firstPassRate, finalPassRate: firstPassRate, repairCount: 0, repairRate: 0,
  totalCostUsd: avgCostUsd * 10, reportedCostUsd: avgCostUsd * 10, estimatedCostUsd: 0, costSource,
  avgCostUsd, effectiveCostUsd: costSource === 'unknown' ? null : avgCostUsd, reworkCostUsd: 0, reworkActiveMs: 0,
  totalActiveMs: 0, avgActiveMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: null,
});

test('an unmetered route that reads $0.00 is never recommended over, or blamed against, a priced one', () => {
  const kinds = (rankings: Ranking[]) => adviseEfficiency(rankings, []).map(({ kind, route: name, instead }) => ({ kind, route: name, instead }));
  // Unknown-cost route (zero or not) as the "cheaper" alternative: no over_provisioned.
  expect(kinds([route('opus', 3, 1, 'reported'), route('codex', 0, 1, 'unknown')])).toEqual([]);
  expect(kinds([route('opus', 3, 1, 'reported'), route('codex', 0.5, 1, 'unknown')])).toEqual([]);
  // Unmetered routes whose cost per first pass exceeds the priced one's are not a false economy against it.
  expect(kinds([route('opus', 3, 0.9, 'reported'), route('codex', 0, 0, 'unknown')])).toEqual([]);
  expect(kinds([route('opus', 3, 0.9, 'reported'), route('codex', 1.5, 0.3, 'unknown')])).toEqual([]);
  expect(kinds([route('opus', 3, 0.9, 'reported'), route('haiku', 1.5, 0.3, 'estimated')]))
    .toEqual([{ kind: 'false_economy', route: 'claude/haiku', instead: 'claude/opus' }]);
  // Control: the same shape with a priced cheaper route still fires.
  expect(kinds([route('opus', 3, 1, 'reported'), route('sonnet', 1, 1, 'estimated')]))
    .toEqual([{ kind: 'over_provisioned', route: 'claude/opus', instead: 'claude/sonnet' }]);
});
