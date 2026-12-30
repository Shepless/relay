import { RPC_CATALOG, type RpcOutput } from '@relay-v3/contract';
import { BlobStore, sweepOrphanBlobs, writeProjectChecks, type HealthRun, type SqlConnection } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Worktree } from '../git/worktrees';
import { runCheck } from '../pipeline/adapters';
import { addSlice, plainConnection, testProject, workflow } from '../pipeline/fixture';
import { projectHandlers } from '../views/project-handlers';
import type { LeaseClient } from '../views/session';
import { addRun, adviseEfficiency, checkFindingsOf, checkHealthOf, type BadActorStats, type SuiteHistory } from './advisor';
import { dismissCheckAlert, evaluateCheckHealth, readAlertHealth, readCheckHealth } from './check-health';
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
  expect(found[0]?.detail).toContain('uses about 6.0 processors when Relay set aside 2.0');
  expect(found[1]?.detail).toContain('45s');
  expect(found[2]?.detail).toContain('Timed out 3 of 10');
  expect(found[3]?.detail).toContain('6000 MB');
  expect(found[4]?.detail).toContain('400s');
  expect(found[5]?.detail).toMatch(/^Re-run before merging: 4 checks after merging main failed 2 \(50%\)/);
  expect(found[6]?.detail).toContain('Stopped early on 4 of 10 runs.');
  for (const { detail } of found) expect(detail).not.toMatch(/[Dd]ispatch|[Ll]ease|[A-Z]+_[A-Z_]+|\w\/\w|@/);
});

test('model advice names models and efforts in plain words, never as route strings', () => {
  const row = { workflowSlug: 'feature', stepName: 'build', stepType: 'agent', runner: 'claude', speed: null, effort: 'low', dispatches: 4, cacheHitRate: 0.9, costSource: 'reported' };
  const rows = [
    { ...row, model: 'claude-opus-4-6', firstPassRate: 0.75, avgCostUsd: 0.48 },
    { ...row, model: 'claude-haiku-4-5', firstPassRate: 0.75, avgCostUsd: 0.12 },
  ] as unknown as Parameters<typeof adviseEfficiency>[0];
  expect(adviseEfficiency(rows, []).map((s) => s.detail)).toEqual([
    'Haiku 4.5 · Low effort (Claude) gets it right first time just as often, at $0.12 a run instead of $0.48. About $1.44 saved over this period.',
  ]);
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
    ['check_oversubscribed', undefined, 'This check uses about 6.0 processors when Relay set aside 2.0. Ask Lead to make it respect Relay’s limit.'],
    ['check_oversubscribed', 'ticket fetcher', 'ticket fetcher'],
    ['merge_retest_overhead', 'game', 'game · Re-run before merging'],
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
  expect(report.suggestions?.[1]?.detail).toMatch(/^Before any changes: /);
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

const DAY = 86_400_000;
const NOW = 100 * DAY;
/** `count` passing runs of one command, oldest first, as `healthRuns` reads them. */
const passes = (count: number, over: Partial<HealthRun> = {}): HealthRun[] => Array.from({ length: count }, () => ({
  cwd: '.', command: 'npm test', dispatchId: 'd', durationMs: 70_000, cpuMs: 140_000, cpuBudget: 4, hostLoadBefore: 2, passed: 500, createdAt: NOW, ...over,
}));
/** Check Health over `runs` of one command, each folded into its own grant's history. */
const healthOver = (runs: readonly HealthRun[], now = NOW) => {
  const suites = new Map<number | null, SuiteHistory>();
  for (const run of runs) suites.set(run.cpuBudget, addRun(suites.get(run.cpuBudget), run));
  return checkHealthOf(checkFindingsOf(suites.values(), [], now), (identity) => ('blob' in identity ? null : identity));
};

test('check health calls a long run that mostly waits, never a short, busy or week-old one', () => {
  const waits = (runs: HealthRun[]) => healthOver(runs).waits;
  expect(waits(passes(3, { cpuMs: 70_000 }))).toEqual([{ cwd: '.', command: 'npm test', runs: 3, avgDurationMs: 70_000, cpuParallelism: 1, avgCpuBudget: 4 }]);
  expect(waits(passes(3))).toEqual([]); // 2 of 4 processors
  expect(waits(passes(3, { cpuMs: 1_000, durationMs: 59_999 }))).toEqual([]);
  expect(waits(passes(2, { cpuMs: 70_000 }))).toEqual([]);
  expect(waits(passes(3, { cpuMs: 70_000, createdAt: NOW - 8 * DAY }))).toEqual([]);
  // Both grants are half used for their full duration.
  expect(waits([
    ...passes(1, { durationMs: 60_000, cpuBudget: 6, cpuMs: 180_000 }),
    ...passes(2, { durationMs: 180_000, cpuBudget: 2, cpuMs: 180_000 }),
  ])).toEqual([]);
  // One suite on two grants is one entry.
  expect(waits([...passes(2, { cpuMs: 70_000 }), ...passes(2, { cpuMs: 70_000, cpuBudget: 6 })])).toMatchObject([{ runs: 4, avgCpuBudget: 5 }]);
});

test('check health compares full runs with their best steady level at normal load on the same grant, ignoring narrowed runs', () => {
  const slow = (recent: Partial<HealthRun>, earlier: Partial<HealthRun> = {}) =>
    healthOver([...passes(10, { durationMs: 60_000, ...earlier }), ...passes(10, { durationMs: 90_000, ...recent })]).slowdowns;
  expect(slow({})).toEqual([{ cwd: '.', command: 'npm test', runs: 10, recentMs: 90_000, baselineMs: 60_000 }]);
  expect(slow({ durationMs: 89_000 })).toEqual([]);
  expect(slow({ hostLoadBefore: 20 })).toEqual([]); // the machine was busy, not the suite slower
  expect(slow({}, { durationMs: 5_000, passed: 4 })).toEqual([]); // a token run is no baseline
  // A command that takes the changed-file list compares only runs no step made: a narrow diff is no baseline.
  const command = 'npm run check -- "$RELAY_CHANGED_FILES"';
  expect(slow({ command }, { command, durationMs: 5_000 })).toEqual([]);
  expect(slow({ command, dispatchId: null }, { command, dispatchId: null })).toHaveLength(1);

  // Folders sharing the processors get fewer each: slower on 3 than alone on 6 is no regression, slower than before on 3 is.
  expect(slow({ cpuBudget: 3 }, { cpuBudget: 6 })).toEqual([]);
  const mixed = [...passes(10, { durationMs: 60_000, cpuBudget: 6 }), ...passes(10, { durationMs: 90_000, cpuBudget: 3 })];
  expect(healthOver([...mixed, ...passes(10, { durationMs: 150_000, cpuBudget: 3 }), ...passes(10, { durationMs: 60_000, cpuBudget: 6 })]).slowdowns)
    .toMatchObject([{ recentMs: 150_000, baselineMs: 90_000 }]);
});

test('a slow creep over months still shows against the first steady level, and a suite no longer run clears', () => {
  // 60s to 95s, half a second a run, two runs a day: never 1.5x within any one month.
  const creep = Array.from({ length: 71 }, (_, i) => passes(2, { durationMs: 60_000 + i * 500, createdAt: NOW + i * DAY })).flat();
  const end = NOW + 70 * DAY;
  expect(healthOver(creep.filter((run) => run.createdAt >= end - 30 * DAY), end).slowdowns).toEqual([]);
  expect(healthOver(creep, end).slowdowns).toMatchObject([{ recentMs: 94_000, baselineMs: 61_000 }]);
  expect(healthOver(creep, end + 31 * DAY).slowdowns).toEqual([]);
});

/** A project whose checks are recorded as rows and blobs. */
function healthProject() {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-check-health-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const blobs = new BlobStore(join(dir, 'blobs'));
  const opened = vi.spyOn(blobs, 'read');
  const ran = conn.prepare(`INSERT INTO check_runs (slice_id, dispatch_id, cwd, command, outcome, classification, duration_ms, cpu_ms, cpu_budget, output_hash, created_at)
    VALUES (?, ?, ?, 'npm test', ?, ?, ?, ?, 4, ?, ?)`);
  const step = conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at, ended_at)
    VALUES (?, ?, ?, ?, ?, 'ended', ?, ?, ?)`);
  let n = 0;
  const dispatch = (run: string, type: string, at: number) => (n += 1, step.run(`d${n}`, run, type, type, n, at, at, at), `d${n}`);
  return {
    conn, blobs, opened,
    evaluate: (now: number) => evaluateCheckHealth(conn, blobs, now),
    pass: (count: number, ms: number, at: number, command = 'npm test', { budget = 4, load = 2, busy = 4 } = {}) => {
      const insert = conn.prepare(`INSERT INTO check_runs (command, outcome, duration_ms, cpu_ms, cpu_budget, host_load_before, created_at) VALUES (?, 'passed', ?, ?, ?, ?, ?)`);
      for (let i = 0; i < count; i += 1) insert.run(command, ms, ms * busy, budget, load, at);
    },
    /** On `slice`: the check in `cwd` fails with `output`, a repair commits nothing and the check passes. */
    flake: (slice: string, cwd: string, output: string, at: number) => {
      if (!conn.prepare('SELECT 1 FROM slices WHERE id = ?').get(slice)) {
        addSlice(conn, slice);
        conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, 'Build', '[]', 'done', 1, 1)").run(slice, slice);
      }
      const { hash } = blobs.put(output);
      ran.run(slice, dispatch(slice, 'command', at), cwd, 'failed', 'tests_failed', 1_000, 1_000, hash, at);
      dispatch(slice, 'repair', at);
      ran.run(slice, dispatch(slice, 'command', at), cwd, 'passed', 'passed', 1_000, 1_000, null, at);
    },
    /** On `slice`: `worker`'s failed check is overruled by this computer's pass, then a repair and another pass follow. */
    overrule: (slice: string, worker: string, output: string, at: number) => {
      if (!conn.prepare('SELECT 1 FROM slices WHERE id = ?').get(slice)) {
        addSlice(conn, slice);
        conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, ?, 'Build', '[]', 'done', 1, 1)").run(slice, slice);
      }
      const checked = dispatch(slice, 'command', at);
      conn.prepare(`UPDATE step_dispatches SET config_json = json_object('overruled', json_object('v', 1, 'workerId', ?)) WHERE id = ?`).run(worker, checked);
      ran.run(slice, checked, '.', 'failed', 'tests_failed', 1_000, 1_000, blobs.put(output).hash, at);
      ran.run(slice, checked, '.', 'passed', 'passed', 1_000, 1_000, null, at);
      dispatch(slice, 'repair', at);
      ran.run(slice, dispatch(slice, 'command', at), '.', 'passed', 'passed', 1_000, 1_000, null, at);
    },
    alerts: () => (conn.prepare("SELECT value FROM standing_consents WHERE key = 'health:checks'").all() as { value: string }[]).map(({ value }) => value),
  };
}

test('an unresolved slowdown outlives thousands of runs of other commands, and its steady level with it', () => {
  const { conn, blobs, pass, evaluate } = healthProject();
  const slowdowns = (now: number) => readCheckHealth(conn, blobs, now).slowdowns;
  pass(10, 60_000, NOW);
  evaluate(NOW);
  pass(3_000, 1_000, NOW + DAY, 'npm run other');
  evaluate(NOW + DAY);
  pass(10, 95_000, NOW + 60 * DAY);
  evaluate(NOW + 60 * DAY);
  pass(3_000, 1_000, NOW + 61 * DAY, 'npm run other');
  evaluate(NOW + 61 * DAY);
  expect(slowdowns(NOW + 61 * DAY)).toEqual([{ cwd: '.', command: 'npm test', runs: 10, recentMs: 95_000, baselineMs: 60_000 }]);
});

test('a test file is flaky once three slices saw it fail and pass with nothing changed, told apart by folder', () => {
  const { conn, blobs, flake, evaluate } = healthProject();
  const flakes = () => (evaluate(NOW + 9), readCheckHealth(conn, blobs, NOW + 9).flakes);
  const failure = 'stderr | src/passing.test.ts > logs\nError: expected\nFAILED tests/test_a.py::test_a - assert 0';
  // The same printed path in two folders is two files, and one slice's repeats are one piece of work.
  flake('s1', 'api', failure, NOW);
  flake('s2', 'api', failure, NOW + 1);
  flake('s3', 'web', failure, NOW + 2);
  flake('s2', 'api', failure, NOW + 3);
  expect(flakes()).toEqual([]);
  flake('s4', 'api', failure, NOW + 4);
  expect(flakes()).toEqual([{ file: 'api/tests/test_a.py', slices: 3, lastSeenAt: NOW + 4 }]);
  expect(readCheckHealth(conn, blobs, NOW + 8 * DAY).flakes).toEqual([]);
});

test('a worker machine is unreliable once three slices had its failed check overruled, and its test files are never flaky', () => {
  const { conn, blobs, overrule, evaluate, alerts } = healthProject();
  const health = (now: number) => (evaluate(now), readCheckHealth(conn, blobs, now));
  const failure = 'FAILED tests/test_a.py::test_a - assert 0';
  overrule('s1', 'w1', failure, NOW);
  overrule('s1', 'w1', failure, NOW + 1); // the same slice again is one strike
  overrule('s2', 'w1', failure, NOW + 2);
  overrule('s3', 'w2', failure, NOW + 3);
  expect(health(NOW + 4).machines).toBeUndefined();
  overrule('s4', 'w1', failure, NOW + 4);
  expect(health(NOW + 5)).toMatchObject({ machines: [{ workerId: 'w1', slices: 3, lastSeenAt: NOW + 4 }], flakes: [] });
  expect(alerts().map((value) => JSON.parse(value).health.machines)).toEqual([[{ workerId: 'w1', slices: 3, lastSeenAt: NOW + 4 }]]);
  expect(readCheckHealth(conn, blobs, NOW + 8 * DAY).machines).toBeUndefined();
  conn.transaction(() => dismissCheckAlert(conn, NOW + 6));
  expect(readAlertHealth(conn, blobs, NOW + 6).machines).toBeUndefined();
});

test('three distinct failures mentioning one fixture do not make the fixture flaky', () => {
  const { conn, flake, evaluate, alerts } = healthProject();
  // Short summary captured with pytest -q --tb=no, one verdict per slice.
  const verdicts = [
    'FAILED tests/test_a.py::test_a - AssertionError: tests/data/common.json',
    'FAILED tests/test_b.py::test_b - AssertionError: tests/data/common.json',
    'FAILED tests/test_c.py::test_c - AssertionError: tests/data/common.json',
  ];
  verdicts.forEach((line, i) => flake('s' + i, '.', line, NOW));
  evaluate(NOW);
  expect(alerts()).toEqual([]);
  expect(conn.prepare("SELECT count(*) AS n FROM standing_consents WHERE key LIKE 'health:flake:%'").get()).toEqual({ n: 3 });
});

test('oversized histories and the alert stay under 4 KiB without shortening command or file identities', () => {
  const { conn, blobs, pass, flake, evaluate, alerts } = healthProject();
  const commands = Array.from({ length: 5 }, (_, i) => 'npm test ' + 'x'.repeat(i === 4 ? 5_000 : 900) + i);
  const cwd = '測試/'.repeat(600) + 'api';
  for (const command of commands) pass(10, 60_000, NOW, command);
  evaluate(NOW);
  for (const command of commands) pass(10, 95_000, NOW + 1, command);
  for (const id of ['a', 'b', 'c']) flake(id, cwd, 'FAILED test_totals.py::test_adds_tax - assert 12 == 13', NOW + 1);
  evaluate(NOW + 1);
  const health = readCheckHealth(conn, blobs, NOW + 1);
  expect(health.slowdowns.map(({ command }) => command).sort()).toEqual(commands.sort());
  expect(health.flakes).toEqual([{ file: cwd + '/test_totals.py', slices: 3, lastSeenAt: NOW + 1 }]);
  expect(alerts().map((value) => JSON.parse(value))).toMatchObject([{ raisedAt: NOW + 1, healthRef: 'efficiency.report.checkHealth' }]);
  const rows = conn.prepare("SELECT value FROM standing_consents WHERE key LIKE 'health:%'").all() as { value: string }[];
  expect(Math.max(...rows.map(({ value }) => Buffer.byteLength(value)))).toBeLessThan(4096);
  const { blob: fileName } = conn.prepare("SELECT blob_hash AS blob FROM standing_consents WHERE key LIKE 'health:flake:%'").get() as { blob: string };
  expect(blobs.list()).toContain(fileName);
  evaluate(NOW + 8 * DAY);
  expect(conn.prepare("SELECT count(*) AS n FROM standing_consents WHERE key LIKE 'health:flake:%'").get()).toEqual({ n: 0 });
  expect(blobs.list()).not.toContain(fileName); // the expired file's name went with its row
});

test('200 long commands cost the next evaluation one small row each and only the listed names, kept from the sweep while in use', () => {
  const { conn, blobs, opened, pass, evaluate } = healthProject();
  const command = (i: number) => `npm test ${i} ${'x'.repeat(50_000)}`;
  conn.transaction(() => { for (let i = 0; i < 200; i += 1) pass(3, 70_000 + i, NOW, command(i)); });
  // A waiting suite uses under 0.45 of its 4 processors.
  conn.db.exec('UPDATE check_runs SET cpu_ms = duration_ms');
  evaluate(NOW);
  expect(blobs.list()).toHaveLength(200);
  expect(sweepOrphanBlobs(conn, blobs)).toBe(0);

  pass(1, 1_000, NOW + 1, 'npm run other');
  opened.mockClear();
  const read = { rows: 0, bytes: 0 };
  const counted: SqlConnection = { ...plainConnection(conn.db), prepare: (sql) => {
    const statement = conn.db.prepare(sql);
    const all = statement.all.bind(statement);
    vi.spyOn(statement, 'all').mockImplementation((...args: Parameters<typeof all>) => {
      const rows = all(...args);
      read.rows += rows.length;
      read.bytes += Buffer.byteLength(JSON.stringify(rows));
      return rows;
    });
    return statement;
  } };
  evaluateCheckHealth(counted, blobs, NOW + 1);
  expect(read.rows).toBeLessThanOrEqual(202); // the histories, the new run and the one name swept
  expect(read.bytes).toBeLessThan(200 * 1024);
  expect(opened).toHaveBeenCalledTimes(5);
  expect(readCheckHealth(conn, blobs, NOW + 1).waits.map((wait) => wait.command)).toEqual([199, 198, 197, 196, 195].map(command));
  expect(efficiencyReport(conn, () => NOW + 1, {}, blobs).checkHealth.waits).toHaveLength(5);
  // The new command took the place of one long one, whose blob went with its row.
  expect(blobs.list()).toHaveLength(199);
});

test('a heavy week keeps every read, history and alert bounded', () => {
  const { conn, opened, blobs, flake, pass, evaluate, alerts } = healthProject();
  conn.transaction(() => {
    pass(5_000, 1_000, NOW);
    for (let i = 0; i < 900; i += 1) {
      flake(`s${i}`, '.', Array.from({ length: 10 }, (_, k) => ` FAIL  src/a-rather-long-folder-name/unit${Math.floor(i / 3) * 10 + k}.test.ts > case`).join('\n'), NOW + i);
    }
  });
  opened.mockClear();
  evaluate(NOW + DAY);
  expect(opened).toHaveBeenCalledTimes(200);
  expect(conn.prepare("SELECT count(*) AS n FROM standing_consents WHERE key LIKE 'health:flake:%'").get()).toEqual({ n: 500 });
  expect(conn.prepare("SELECT max(length(CAST(value AS BLOB))) < 4096 AS small FROM standing_consents WHERE key LIKE 'health:%'").get()).toEqual({ small: 1 });
  expect(alerts()).toHaveLength(1);
  expect(readCheckHealth(conn, blobs, NOW + DAY).flakes).toHaveLength(5);

  opened.mockClear();
  evaluate(NOW + DAY); // nothing new: nothing is read again
  expect(opened).not.toHaveBeenCalled();
});

test('a strike seen before thousands of other checks still counts towards the third', () => {
  const { conn, blobs, flake, pass, evaluate } = healthProject();
  for (const [i, slice] of ['s1', 's2', 's3'].entries()) {
    flake(slice, '.', ' FAIL  src/a.test.ts > adds tax', NOW + i);
    evaluate(NOW + i);
    pass(2_500, 1_000, NOW + i);
    evaluate(NOW + i);
  }
  expect(readCheckHealth(conn, blobs, NOW + 3).flakes).toEqual([{ file: 'src/a.test.ts', slices: 3, lastSeenAt: NOW + 2 }]);
});

test('recording a slice\'s check raises at most one alert by itself', async () => {
  const { conn, blobs, alerts } = healthProject();
  addSlice(conn, 's1');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r', 's1', 'Build', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES ('d', 'r', 'merge', 'merge', 1, 'running', 1, 1)`);
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: 'true' }]));
  const dir = mkdtempSync(join(tmpdir(), 'relay-check-health-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const step = workflow('feature').steps.find((each) => each.step_type === 'merge')!;
  const worktree = { id: 'w', path: dir, baseCommit: 'base' } as unknown as Worktree;
  const leases: LeaseClient = { requestLease: async (kind) => ({ granted: true, leaseId: kind }), renewLease: async () => 'granted', releaseLease: () => undefined };
  const check = (now: number) => runCheck(
    { conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => now, leases, worktrees: { changedFiles: async () => ['a.ts'], toolsEnv: async () => ({}), setUpIfPending: async () => undefined, finishAdoptions: async () => undefined, invalidateSetup: async () => undefined } },
    dir, new AbortController().signal, () => undefined, { sliceId: 's1', runId: 'r', dispatchId: 'd', step, worktree },
  );
  const wait = conn.prepare("INSERT INTO check_runs (command, outcome, duration_ms, cpu_ms, cpu_budget, created_at) VALUES ('npm test', 'passed', 70000, 70000, 4, ?)");
  const waited = (at: number) => { for (let i = 0; i < 3; i += 1) wait.run(at); };

  waited(NOW);
  expect(await check(NOW)).toMatchObject({ passed: true });
  await check(NOW + 1);
  expect(alerts().map((value) => JSON.parse(value))).toEqual([{ raisedAt: NOW, health: readCheckHealth(conn, blobs, NOW + 1) }]);

});

test('dismissing hides only the findings shown: new, materially worse and newly flaking ones still alert', () => {
  const { conn, blobs, pass, flake, evaluate, alerts } = healthProject();
  const shown = (at: number) => (alerts().length === 0 ? null : readAlertHealth(conn, blobs, at));
  const flaky = (file: string, slices: readonly string[], at: number) => {
    for (const slice of slices) flake(slice, '.', ` FAIL  src/${file}.test.ts > case`, at);
  };
  const dismiss = (at: number) => conn.transaction(() => dismissCheckAlert(conn, at));
  conn.db.exec("INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:checksSnoozedAt', 'Old mute', '1', 1)");
  pass(10, 100_000, NOW, 'npm run slow');
  evaluate(NOW);
  pass(10, 200_000, NOW + 1, 'npm run slow');
  flaky('a', ['a1', 'a2', 'a3'], NOW + 1);
  evaluate(NOW + 1);
  dismiss(NOW + 2);
  expect(alerts()).toEqual([]);
  expect(conn.prepare("SELECT 1 FROM standing_consents WHERE key = 'health:checksSnoozedAt'").get()).toBeUndefined();
  // Unchanged, a little slower (under both 25% and 30s) and two new flakes: all quiet. The report still has them.
  pass(10, 220_000, NOW + 3, 'npm run slow');
  flaky('a', ['a4', 'a5'], NOW + 3);
  evaluate(NOW + 3);
  expect(alerts()).toEqual([]);
  expect(readCheckHealth(conn, blobs, NOW + 3)).toMatchObject({ slowdowns: [{ recentMs: 220_000 }], flakes: [{ slices: 5 }] });

  flaky('b', ['b1', 'b2', 'b3'], NOW + 4);
  evaluate(NOW + 4);
  expect(shown(NOW + 4)).toMatchObject({ slowdowns: [], flakes: [{ file: 'src/b.test.ts' }] });
  dismiss(NOW + 5);

  flaky('a', ['a6'], NOW + 6); // the third since its dismissal
  evaluate(NOW + 6);
  expect(shown(NOW + 6)).toMatchObject({ slowdowns: [], flakes: [{ file: 'src/a.test.ts', slices: 6 }] });
  dismiss(NOW + 7);

  pass(10, 230_000, NOW + 8, 'npm run slow'); // 30s over the 200s dismissed
  evaluate(NOW + 8);
  expect(shown(NOW + 8)).toMatchObject({ slowdowns: [{ recentMs: 230_000 }], flakes: [] });
  dismiss(NOW + 9);

  pass(10, 70_000, NOW + 10, 'npm run other');
  evaluate(NOW + 10);
  pass(10, 110_000, NOW + 11, 'npm run other');
  evaluate(NOW + 11);
  expect(shown(NOW + 11)).toMatchObject({ slowdowns: [{ command: 'npm run other' }] });
  dismiss(NOW + 12);
  pass(10, 138_000, NOW + 12, 'npm run other'); // 25% over the 110s dismissed, under 30s
  evaluate(NOW + 12);
  expect(shown(NOW + 12)).toMatchObject({ slowdowns: [{ command: 'npm run other', recentMs: 138_000 }] });
  dismiss(NOW + 12);

  // A slowdown that cleared is forgotten, so its return is new.
  pass(10, 100_000, NOW + 13, 'npm run slow');
  evaluate(NOW + 13);
  pass(10, 200_000, NOW + 14, 'npm run slow');
  evaluate(NOW + 14);
  expect(shown(NOW + 14)).toMatchObject({ slowdowns: [{ command: 'npm run slow', recentMs: 200_000 }] });
  dismiss(NOW + 15);

  // Each processor grant is dismissed on its own: 185s on 8 is new, though 190s on 6 was dismissed.
  const on = (budget: number, ms: number, at: number) => (pass(10, ms, at, 'npm run both', { budget }), evaluate(at));
  on(6, 120_000, NOW + 16);
  on(8, 80_000, NOW + 16);
  on(6, 190_000, NOW + 17);
  dismiss(NOW + 18);
  on(8, 185_000, NOW + 19);
  expect(shown(NOW + 19)).toMatchObject({ slowdowns: [{ recentMs: 185_000, baselineMs: 80_000 }] });
  dismiss(NOW + 20);
  // The grant not listed as the worst still alerts when it gets worse.
  on(6, 230_000, NOW + 21);
  expect(shown(NOW + 21)).toMatchObject({ slowdowns: [{ recentMs: 230_000, baselineMs: 120_000 }] });
  // Both grants worse at once is one entry, and dismissing it dismisses both.
  on(8, 240_000, NOW + 22);
  expect(shown(NOW + 22)!.slowdowns).toEqual([{ cwd: '.', command: 'npm run both', runs: 10, recentMs: 240_000, baselineMs: 80_000 }]);
  dismiss(NOW + 23);
  evaluate(NOW + 24);
  expect(alerts()).toEqual([]);
});

test('a dismissed finding stays dismissed while too few runs can judge it, and is new again once it cleared', () => {
  const { conn, pass, evaluate, alerts } = healthProject();
  const alerted = (at: number) => (evaluate(at), alerts().length);
  const dismiss = (at: number) => conn.transaction(() => dismissCheckAlert(conn, at));
  pass(10, 100_000, NOW);
  evaluate(NOW);
  pass(10, 200_000, NOW + 1);
  expect(alerted(NOW + 1)).toBe(1);
  dismiss(NOW + 2);
  pass(6, 200_000, NOW + 3, 'npm test', { load: 9 }); // a busy host: four comparable runs are left
  expect(alerted(NOW + 3)).toBe(0);
  pass(6, 200_000, NOW + 4);
  expect(alerted(NOW + 4)).toBe(0);

  const waiting = (count: number, at: number) => pass(count, 70_000, at, 'npm run wait', { busy: 1 });
  waiting(3, NOW + 5);
  expect(alerted(NOW + 5)).toBe(1);
  dismiss(NOW + 6);
  expect(alerted(NOW + 7)).toBe(0);
  expect(alerted(NOW + 9 * DAY)).toBe(0); // a quiet week
  waiting(3, NOW + 10 * DAY);
  expect(alerted(NOW + 10 * DAY)).toBe(0);
  pass(3, 20_000, NOW + 18 * DAY, 'npm run wait'); // now quick, with no long run left this week
  expect(alerted(NOW + 18 * DAY)).toBe(0);
  waiting(3, NOW + 19 * DAY);
  expect(alerted(NOW + 19 * DAY)).toBe(1);
});
