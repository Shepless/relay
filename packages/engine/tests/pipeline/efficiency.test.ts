import { type RpcOutput, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, EfficiencyStore } from '@relay-v3/storage';
import { withinBudget } from '@relay-v3/storage/testing';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { DISPATCH, mockRunner } from '../_helpers/acp';
import { addSlice, plainConnection, testClock, testProject, testRunner, workflow } from '../_helpers/pipeline';
import { subscription } from '../_helpers/routing';
import { SessionRecords } from '../../src/acp/records';
import { type BadActorStats } from '../../src/efficiency/advisor';
import { adviseEfficiency } from '../../src/index';
import { dismissCheckAlert, evaluateCheckHealth, readAlertHealth, readCheckHealth } from '../../src/efficiency/check-health';
import { Worktrees } from '../../src/git/worktrees';
import { readEfficiency } from '../../src/index';
import { liveAdapters } from '../../src/pipeline/adapters';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { ToolServer } from '../../src/tools/server';

describe('advisor', () => {
type CheckStat = RpcOutput<'efficiency.report'>['checkStats'][number];
type RunnerAbort = BadActorStats['runnerAborts'][number];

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

const DAY = 86_400_000;
const NOW = 100 * DAY;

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
});

describe('efficiency', () => {
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

test('every turn is priced once from its own tokens, and unpriced models stay uncosted', () => {
  const conn = testProject();
  const dir = mkdtempSync(join(tmpdir(), 'relay-eff-turn-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const blobs = new BlobStore(join(dir, 'blobs'));
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null, quality: 'partial' } as const;
  const finish = (sessionId: string, model: string, inputTokens = 1_000_000): unknown => {
    const records = new SessionRecords(conn, blobs, { sessionId, agentName: 'Helper', runner: 'acp', model, effort: null, speed: null, dispatchId: null }, () => 5);
    const turn = records.startTurn('owner');
    records.finishTurn(turn, { state: 'done', stopReason: 'end_turn', usage: { ...usage, inputTokens } }, { promptStartedAt: 1, context: { used: 1, size: 2 } });
    return conn.prepare('SELECT dispatch_id AS dispatchId, cost_usd AS costUsd, cost_source AS costSource FROM turns WHERE id = ?').get(turn);
  };

  expect(finish('neon', 'gemini-4-neon')).toEqual({ dispatchId: null, costUsd: 3, costSource: 'estimated' });
  // Turns of one session are each priced alone: the same tokens cost the same, twice the tokens twice as much.
  const first = finish('claude', 'claude-opus-5-5') as { costUsd: number };
  const second = finish('claude', 'claude-opus-5-5') as { costUsd: number };
  expect(first).toMatchObject({ costSource: 'estimated' });
  expect(first.costUsd).toBeGreaterThan(0);
  expect(second).toEqual(first);
  expect(finish('claude', 'claude-opus-5-5', 2_000_000)).toMatchObject({ costUsd: first.costUsd * 2 });
  // A model Relay does not price stays uncosted rather than borrowing another's rates.
  expect(finish('custom', 'my-local-llm')).toEqual({ dispatchId: null, costUsd: 0, costSource: null });
});

const stepOf = (wf: ReturnType<typeof workflow>, type: WorkflowStep['step_type']): WorkflowStep => {
  const step = wf.steps.find((s) => s.step_type === type);
  if (!step) throw new Error(`No ${type} step in ${wf.slug}`);
  return step;
};

test('settling a model dispatch records real time, cache and cost on step_dispatches, slices and efficiency rankings', async () => {
  const conn = testProject();
  addSlice(conn, 's1');
  const dir = mkdtempSync(join(tmpdir(), 'relay-eff-rollup-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = testClock(10_000);
  const slot = { runner: 'claude', model: 'opus' } as const;
  const wf = workflow('research', {}, { investigate: { models: [slot] } });
  const live = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: clock.now, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees: new Worktrees(conn, { repoDir: dir, mainBranch: 'main', worktreeRoot: join(dir, 'wt') }, clock.now),
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [wf], catalog: [{ ...slot, available: true }] }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => mockRunner(11, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/new') return Promise.resolve({ sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] });
        if (method !== 'session/prompt') return Promise.resolve({});
        clock.add(1_500);
        return Promise.resolve({
          stopReason: 'end_turn',
          usage: { inputTokens: 1_000, outputTokens: 500, cachedReadTokens: 4_000, cachedWriteTokens: 200, thoughtTokens: 100 },
        });
      },
    }).child,
  });

  const runner = testRunner(conn, live.steps, clock);

  runner.start('s1', wf);
  expect(await runner.run('s1')).toEqual({ status: 'done' });

  // step_dispatches and slices both hold the rolled-up totals.
  const dispatch = conn.prepare(`SELECT run_id AS runId, input_tokens AS inputTokens, output_tokens AS outputTokens,
      cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
      active_ms AS activeMs, wait_ms AS waitMs, cost_usd AS costUsd, cost_source AS costSource, telemetry_quality AS quality
    FROM step_dispatches LIMIT 1`).get();
  // The runner gave no dollars, so the turn was estimated at Opus list price as it ended, and the dispatch says so.
  expect(dispatch).toMatchObject({
    inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 4_000, cacheWriteTokens: 200, thoughtTokens: 100,
    activeMs: 1_500, waitMs: 0, costSource: 'estimated', quality: 'full',
  });
  expect(Number(dispatch?.costUsd)).toBeGreaterThan(0);

  // A second dispatch with pre-populated telemetry skips the duplicate turns lookup (2 indexed updates only) and notifies `slices`.
  const store = new RuntimeStore(conn);
  const step = stepOf(wf, 'agent');
  const second = conn.transaction(() => store.openDispatch(String(dispatch?.runId), step, clock.now()));
  const changedSlices: string[] = [];
  await withinBudget(conn.db, { maxQueries: 2 }, (db) => {
    const tracked = { ...plainConnection(db), changed: (table: string, id: string | number) => { if (table === 'slices') changedSlices.push(String(id)); } };
    expect(new RuntimeStore(tracked).finishDispatch(second.id, {
      outcome: 'succeeded', route: slot, verdict: null, error: null, summary: 'Done', findings: null,
      headCommit: null, worktreeId: null, inputTokens: 200, outputTokens: 100, cacheReadTokens: 800,
      cacheWriteTokens: 0, thoughtTokens: 50, costUsd: 0.25, activeMs: 500, waitMs: 300, heldMs: 0, telemetryQuality: 'full',
    }, clock.now())).toBe(true);
  });
  expect(changedSlices).toEqual(['s1']);
  // A cost given without a source is the runner's own.
  expect(conn.prepare('SELECT cost_source AS costSource FROM step_dispatches WHERE id = ?').get(second.id)).toEqual({ costSource: 'reported' });

  const slice = conn.prepare(`SELECT input_tokens AS inputTokens, output_tokens AS outputTokens,
      cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, thought_tokens AS thoughtTokens,
      active_ms AS activeMs, wait_ms AS waitMs, cost_usd AS costUsd
    FROM slices WHERE id = 's1'`).get();
  expect(slice).toMatchObject({
    inputTokens: 1_200, outputTokens: 600, cacheReadTokens: 4_800, cacheWriteTokens: 200, thoughtTokens: 150,
    activeMs: 2_000, waitMs: 300,
  });
  expect(Number(slice?.costUsd)).toBeCloseTo(Number(dispatch?.costUsd) + 0.25, 6);

  // The 150 thinking tokens are part of the 600 output tokens, so the run total leaves them out.
  expect(new EfficiencyStore(conn).runMeasures(String(dispatch?.runId)).tokens).toBe(6_800);

  const { rankings, steps } = readEfficiency(conn, { since: 0, until: clock.now() + 1 });
  expect(rankings[0]).toMatchObject({
    workflowSlug: 'research', stepName: 'investigate', runner: 'claude', model: 'opus', dispatches: 2,
    inputTokens: 1_200, outputTokens: 600, cacheReadTokens: 4_800, cacheWriteTokens: 200, totalActiveMs: 2_000,
  });
  expect(rankings[0]!.totalCostUsd).toBeGreaterThan(0.25);
  expect(rankings[0]!.cacheHitRate).toBeCloseTo(4_800 / 6_200, 6);
  expect(steps[0]).toMatchObject({ workflowSlug: 'research', stepName: 'investigate', dispatches: 2, activeMs: 2_000, waitMs: 300 });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

test('docs workflow skips full check on docs-only changes in the merge check, but runs full check on non-doc edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-docs-fast-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  const worktreeRoot = join(dir, 'wt');
  git(dir, 'init', '-b', 'main', repoDir);
  git(repoDir, 'config', 'user.email', 'test@relay.local');
  git(repoDir, 'config', 'user.name', 'Test');
  writeFileSync(join(repoDir, 'README.md'), '# Init\n');
  git(repoDir, 'add', 'README.md');
  git(repoDir, 'commit', '-m', 'init');

  const conn = testProject();
  // A failing project check proves the heavy check was skipped when the fast path passes, and ran when it falls back.
  conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'exit 1')").run();
  const worktrees = new Worktrees(conn, { repoDir, mainBranch: 'main', worktreeRoot }, () => 100);
  const adapters = liveAdapters({
    conn, blobs: new BlobStore(join(dir, 'blobs')), now: () => 100, deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    worktrees, tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }),
    spawn: () => { throw new Error('no runner needed'); },
  });

  const store = new RuntimeStore(conn);
  const docsWf = workflow('docs');
  const mergeStep = stepOf(docsWf, 'merge');
  const ctx = (sliceId: string, runId: string, step: WorkflowStep) => ({
    sliceId, runId, dispatchId: DISPATCH, step, attempt: 1, triedRoutes: [], failedRoutes: [], mergeQueueSeq: 1,
    decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
  });

  // 1. Docs workflow + only doc extensions (.md, .mdx, .txt, .rst): the merge's check fast-passes.
  addSlice(conn, 's-docs');
  conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES ('s-docs', 'c1', 1, 'README.md updated', 'git diff')").run();
  const docsRunId = conn.transaction(() => store.openRun('s-docs', docsWf, 100));
  const docsWt = await worktrees.createBuild(docsRunId, 'relay/s-docs/1');
  writeFileSync(join(docsWt.path, 'README.md'), '# Updated\n');
  writeFileSync(join(docsWt.path, 'guide.mdx'), 'Guide\n');
  writeFileSync(join(docsWt.path, 'notes.txt'), 'Notes\n');
  writeFileSync(join(docsWt.path, 'ref.rst'), 'Ref\n');

  // Advance main with a non-doc code file so the merge must rebase and its check proves it diffs against rebased main.
  writeFileSync(join(repoDir, 'main.ts'), 'export const landed = true;\n');
  git(repoDir, 'add', 'main.ts');
  git(repoDir, 'commit', '-m', 'main code');
  const mergeDispatch = conn.transaction(() => store.openDispatch(docsRunId, mergeStep, 100));
  const merged = await adapters.steps.merge.run({ ...ctx('s-docs', docsRunId, mergeStep), dispatchId: mergeDispatch.id });
  expect(merged.outcome).toBe('succeeded');
  expect(conn.prepare("SELECT command, outcome, classification FROM check_runs WHERE slice_id = 's-docs'").all())
    .toEqual([{ command: 'docs-scoped-check', outcome: 'passed', classification: 'passed' }]);
  expect(conn.prepare("SELECT met FROM acceptance_checks WHERE slice_id = 's-docs'").get()).toEqual({ met: 1 });

  // 2. Docs workflow + a code file changed: falls back to full project check ('exit 1') and fails.
  addSlice(conn, 's-code');
  const codeRunId = conn.transaction(() => store.openRun('s-code', docsWf, 100));
  const codeDispatch = conn.transaction(() => store.openDispatch(codeRunId, mergeStep, 100));
  const codeWt = await worktrees.createBuild(codeRunId, 'relay/s-code/1');
  writeFileSync(join(codeWt.path, 'README.md'), '# Also code\n');
  writeFileSync(join(codeWt.path, 'app.ts'), 'export const x = 1;\n');

  const codeCheck = await adapters.steps.merge.run({ ...ctx('s-code', codeRunId, mergeStep), dispatchId: codeDispatch.id });
  expect(codeCheck.outcome).toBe('failed');
  expect(conn.prepare("SELECT command, outcome FROM check_runs WHERE slice_id = 's-code'").all())
    .toEqual([{ command: 'exit 1', outcome: 'failed' }]);

  // 3. Non-docs workflow ('feature') + markdown-only change: still runs full project check ('exit 1').
  addSlice(conn, 's-feat');
  const featWf = workflow('feature');
  const featStep = stepOf(featWf, 'merge');
  const featRunId = conn.transaction(() => store.openRun('s-feat', featWf, 100));
  const featDispatch = conn.transaction(() => store.openDispatch(featRunId, featStep, 100));
  const featWt = await worktrees.createBuild(featRunId, 'relay/s-feat/1');
  writeFileSync(join(featWt.path, 'README.md'), '# Feature doc edit\n');

  const featCheck = await adapters.steps.merge.run({ ...ctx('s-feat', featRunId, featStep), dispatchId: featDispatch.id });
  expect(featCheck.outcome).toBe('failed');
  expect(conn.prepare("SELECT command, outcome FROM check_runs WHERE slice_id = 's-feat'").all())
    .toEqual([{ command: 'exit 1', outcome: 'failed' }]);
});
});
