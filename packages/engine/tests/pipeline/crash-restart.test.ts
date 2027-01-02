import { openProjectDatabase, OwnersStore, type SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi, describe } from 'vitest';
import { spawnRunner } from '../../src/acp/spawn';
import { MergeQueue, reconcileAfterRestart, sweepStaleDispatches, Worktrees, type StepAdapters, type StepContext } from '../../src/index';
import { addOrigin, commit, fakeGitHub, sh, tempRepo, testWorktrees } from '../_helpers/git';
import type { RunCommand } from '../../src/git/github';
import { subscription } from '../_helpers/routing';
import { PipelineCoordinator } from '../../src/pipeline/coordinator';
import { addSlice, drive, MINUTE, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow, plainConnection } from '../_helpers/pipeline';
import { processState } from '../_helpers/process-state';
import { acquireProjectLock } from '../../src/pipeline/watchdog';
import { withinBudget } from '@relay-v3/storage/testing';

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'relay-crash-'))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Build fails once (a backoff), the review approves with fixes (a direct pass to the merge), whose check fails once (a repair). */
const SCRIPT = {
  build: ['fail' as const],
  review: ['approve_with_fixes' as const],
  merge: [{ outcome: 'failed' as const, summary: '1 test failed', failureKind: 'tests_failed' as const }],
};
/** A step budget cap that must survive in the run's snapshot. */
const FLOW = workflow('feature', {}, { build: { token_or_cost_cap: 1000 } });

/** Opens the project database at `path` as the engine does after a restart, without waiting on the disk for each write. */
function reopen(path: string): SqlConnection {
  const conn = openProjectDatabase(path);
  conn.db.exec('PRAGMA synchronous = OFF');
  return conn;
}

const succeededSteps = (conn: SqlConnection): unknown[] =>
  conn.prepare("SELECT step_name FROM step_dispatches WHERE outcome = 'succeeded' ORDER BY rowid").all().map((r) => r.step_name);

/**
 * Adapters that answer as `SCRIPT` does, except the dispatch numbered `crashAt` beats once and never answers.
 * `resume` answers from the same script, where the interrupted dispatch took nothing from it: the world after restart.
 */
function crashingAdapters(crashAt: number, clock: ReturnType<typeof testClock>): { adapters: StepAdapters; resume: StepAdapters; reached: Promise<StepContext> } {
  const scripted = scriptedAdapters(SCRIPT);
  let seen = 0;
  let reach: (context: StepContext) => void = () => undefined;
  const reached = new Promise<StepContext>((resolve) => (reach = resolve));
  const run = (context: StepContext): ReturnType<StepAdapters['agent']['run']> => {
    seen += 1;
    if (seen !== crashAt) return scripted.adapters.agent.run(context);
    clock.add(1);
    context.heartbeat();
    reach(context);
    return new Promise(() => {});
  };
  const adapter = { run };
  return { adapters: { agent: adapter, review: adapter, repair: adapter, command: adapter, merge: adapter }, resume: scripted.adapters, reached };
}

test('a crash at every dispatch resumes from pipeline_runtime with nothing lost and the slice never stuck', async () => {
  const baseline = testProject();
  const baseClock = testClock();
  addSlice(baseline, 's1');
  const reference = testRunner(baseline, scriptedAdapters(SCRIPT).adapters, baseClock);
  reference.start('s1', FLOW);
  expect(await drive(reference, baseClock, 's1')).toEqual({ status: 'done' });
  const expected = succeededSteps(baseline);
  const dispatches = (baseline.prepare('SELECT count(*) AS n FROM step_dispatches').get() as { n: number }).n;

  // One migrated project with the slice in it, copied for every crash rather than migrated again.
  const template = join(folder, 'template.db');
  const seed = testProject(template);
  addSlice(seed, 's1');
  seed.db.close();

  for (let crashAt = 1; crashAt <= dispatches; crashAt += 1) {
    const path = join(folder, `crash-${crashAt}.db`);
    copyFileSync(template, path);
    const clock = testClock();
    const before = reopen(path);
    const crashing = crashingAdapters(crashAt, clock);
    const doomed = testRunner(before, crashing.adapters, clock);
    doomed.start('s1', FLOW);
    void drive(doomed, clock, 's1');
    const inFlight = await crashing.reached;
    const runtime = runtimeRow(before, 's1');
    const lifecycle = sliceRow(before, 's1');
    before.db.close();

    clock.add(1);
    const after = reopen(path);
    expect(reconcileAfterRestart(after, clock.now()), `crash ${crashAt}`).toEqual(['s1']);

    expect(runtimeRow(after, 's1'), `crash ${crashAt}`).toEqual(runtime);
    expect(sliceRow(after, 's1')).toEqual(lifecycle);
    expect(after.prepare('SELECT outcome, last_heartbeat_at AS beat FROM step_dispatches WHERE id = ?').get(inFlight.dispatchId))
      .toEqual({ outcome: 'interrupted', beat: clock.now() - 1 });
    expect(after.prepare('SELECT count(*) AS n FROM step_dispatches WHERE ended_at IS NULL').get()).toEqual({ n: 0 });
    const snapshot = after.prepare('SELECT pipeline_json AS json FROM runs WHERE id = ?').get(String(runtime.run_id)) as { json: string };
    expect(JSON.parse(snapshot.json)).toEqual(FLOW);

    const resumed = testRunner(after, crashing.resume, clock);
    expect(await drive(resumed, clock, 's1'), `crash ${crashAt}`).toEqual({ status: 'done' });
    expect(sliceRow(after, 's1')).toMatchObject({ state: 'completed', hold: null });
    // However the crash fell, the one repair is counted once (an interrupted one spends nothing) and the approval failed nothing.
    expect(runtimeRow(after, 's1')).toMatchObject({ merge_queue_seq: null, check_repairs: 1, review_repairs: 0, failure_count: 2 });
    expect(succeededSteps(after), `crash ${crashAt}`).toEqual(expected);
    after.db.close();
  }
});

test('a restart during a retry backoff keeps the backoff, and the step waits it out before running again', async () => {
  const path = join(folder, 'backoff.db');
  const clock = testClock();
  const before = testProject(path);
  addSlice(before, 's1');
  const runner = testRunner(before, scriptedAdapters({ build: ['fail'] }).adapters, clock);
  runner.start('s1', FLOW);
  const waiting = await runner.run('s1');
  expect(waiting).toMatchObject({ status: 'waiting' });
  const runtime = runtimeRow(before, 's1');
  before.db.close();

  const after = openProjectDatabase(path);
  reconcileAfterRestart(after, clock.now());
  const { adapters, calls } = scriptedAdapters();
  const resumed = testRunner(after, adapters, clock);

  expect(runtimeRow(after, 's1')).toEqual(runtime);
  expect(await resumed.run('s1')).toEqual(waiting);
  expect(calls).toEqual([]);
  expect(sliceRow(after, 's1')).toMatchObject({ hold: null, step: 'build' });
  expect(runtime).toMatchObject({ next_retry_at: waiting.status === 'waiting' ? waiting.until : -1 });
  if (waiting.status === 'waiting' && waiting.until !== null) clock.set(waiting.until);
  expect(await drive(resumed, clock, 's1')).toEqual({ status: 'done' });
  expect(calls[0]).toBe('build');
  expect(runtimeRow(after, 's1')).toMatchObject({ failure_count: 1, next_retry_at: null });
  after.db.close();
});

test('repeat-hold-routing-proof: the first check after restarting at two failures stops on the third match', async ({ onTestFinished }) => {
  const path = join(folder, 'repeat.db');
  const clock = testClock();
  const checks = (conn: SqlConnection) => {
    const { adapters, calls } = scriptedAdapters();
    const record = conn.prepare(`UPDATE step_dispatches SET config_json = json_set(config_json,
      '$.commandEvidence', json_object('outcome', 'tests_failed', 'keys', json_array('check-a'))) WHERE id = ?`);
    const runner = testRunner(conn, { ...adapters, merge: {
      async run({ dispatchId }) {
        record.run(dispatchId);
        return SCRIPT.merge[0]!;
      },
    } }, clock);
    return { runner, calls };
  };
  const before = testProject(path);
  addSlice(before, 's1');
  const first = checks(before);
  first.runner.start('s1', FLOW);
  // Stop immediately after the second failed check, before its repair starts.
  for (let i = 0; i < 5; i++) await first.runner.advance('s1');
  expect(runtimeRow(before, 's1')).toMatchObject({ check_repairs: 2 });
  expect(sliceRow(before, 's1')).toMatchObject({ step: 'check_repair', hold: null });
  before.db.close();

  const after = reopen(path);
  onTestFinished(() => after.db.close());
  reconcileAfterRestart(after, clock.now());
  const resumed = checks(after);
  expect(await resumed.runner.run('s1')).toEqual({ status: 'held' });
  expect(resumed.calls).toEqual(['check_repair']);
  expect(sliceRow(after, 's1')).toMatchObject({
    state: 'active', step: 'merge',
    hold: { code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check', key: 'check-a' } } },
  });
  expect(runtimeRow(after, 's1')).toMatchObject({ check_repairs: 2, next_retry_at: null, merge_queue_seq: null });
});

test('a merge that fails and restarts keeps its queue position ahead of a later slice, and both merge in order', async () => {
  const path = join(folder, 'merge-queue.db');
  const clock = testClock();
  const before = testProject(path);
  addSlice(before, 's1');
  addSlice(before, 's2');
  const first = scriptedAdapters({ merge: ['fail'] });
  const runner = testRunner(before, first.adapters, clock);
  runner.start('s1', FLOW);
  runner.start('s2', FLOW);
  expect(await runner.run('s1')).toMatchObject({ status: 'waiting' });
  expect(await runner.run('s2')).toEqual({ status: 'waiting', until: null });
  const merges = (contexts: StepContext[]): unknown[] =>
    contexts.filter((c) => c.step.step_name === 'merge').map((c) => [c.sliceId, c.mergeQueueSeq]);
  expect(merges(first.contexts)).toEqual([['s1', 1]]);
  expect(runtimeRow(before, 's1')).toMatchObject({ merge_queue_seq: 1, retry_count: 1 });
  expect(runtimeRow(before, 's2')).toMatchObject({ merge_queue_seq: 2 });
  before.db.close();

  const after = openProjectDatabase(path);
  reconcileAfterRestart(after, clock.now());
  const resumed = scriptedAdapters();
  const runner2 = testRunner(after, resumed.adapters, clock);
  clock.add(60 * 60_000);
  expect(await runner2.run('s2')).toEqual({ status: 'waiting', until: null });
  expect(resumed.calls).toEqual([]);
  expect(await drive(runner2, clock, 's1')).toEqual({ status: 'done' });
  expect(await drive(runner2, clock, 's2')).toEqual({ status: 'done' });
  expect(merges(resumed.contexts)).toEqual([['s1', 1], ['s2', 2]]);
  after.db.close();
});

/** A built slice's merge dispatches in order: how each ended, its live phase, what its check ran on, and whether it vouched for a commit. */
const mergesOf = (conn: SqlConnection): unknown[] => conn.prepare(`SELECT outcome, json_extract(config_json, '$.mergePhase') AS phase,
  json_extract(config_json, '$.mergeCheck.basis') AS basis, json_extract(config_json, '$.checked') AS checked, head_commit AS commitId
  FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid`).all();

/**
 * A slice on `feature` (with `settings`) and no check step before its merge, built with `a.txt` and driven into its merge on the
 * real merge queue, whose check passes and counts itself in `checks` unless `crashWhen` hangs it; its `run` is how the queue reaches
 * git and GitHub. Resolves once `crashWhen`'s hook says the process died: the database is then closed, as a killed engine leaves it, and reopened after reconciling as a restart does.
 */
async function crashInMerge(
  repo: { root: string; repo: string }, crashWhen: (crashed: () => void) => { run?: RunCommand; retest?: () => Promise<never> }, settings?: string,
) {
  const path = join(repo.root, 'project.db');
  const clock = testClock();
  const before = testProject(path);
  before.prepare("INSERT INTO project_checks (position, command) VALUES (0, 'true')").run();
  if (settings) before.db.exec(`UPDATE project_settings SET ${settings} WHERE id = 1`);
  const trees = testWorktrees(before, repo.root, repo.repo);
  const scripted = scriptedAdapters().adapters;
  let crashed: () => void = () => undefined;
  const died = new Promise<void>((resolve) => (crashed = resolve));
  const at = crashWhen(crashed);
  const checks = { before: 0 };
  const retest = at.retest ?? (() => (checks.before += 1, Promise.resolve({ passed: true, summary: 'ok' })));
  const doomed = testRunner(before, { ...scripted, merge: new MergeQueue({ conn: before, worktrees: trees, retest, ...(at.run ? { run: at.run } : {}) }) }, clock);
  addSlice(before, 's1');
  const flow = workflow('feature');
  doomed.start('s1', { ...flow, steps: flow.steps.filter((step) => step.step_type !== 'command') });
  const tip = commit((await trees.createBuild(String(runtimeRow(before, 's1').run_id), 'relay/s1')).path, { 'a.txt': 'a' }, 's1');
  void drive(doomed, clock, 's1');
  await died;
  before.db.close();
  clock.add(1);
  const after = reopen(path);
  reconcileAfterRestart(after, clock.now());
  return { after, clock, tip, checks };
}

/** Drives the restarted slice to done on a fresh merge queue; answers how many checks ran after the restart. */
async function resumeMerge(repo: { root: string; repo: string }, after: SqlConnection, clock: ReturnType<typeof testClock>, run?: RunCommand): Promise<number> {
  let rechecks = 0;
  const retest = (): Promise<{ passed: boolean; summary: string }> => (rechecks += 1, Promise.resolve({ passed: true, summary: 'ok' }));
  const queue = new MergeQueue({ conn: after, worktrees: testWorktrees(after, repo.root, repo.repo), retest, ...(run ? { run } : {}) });
  expect(await drive(testRunner(after, { ...scriptedAdapters().adapters, merge: queue }, clock), clock, 's1')).toEqual({ status: 'done' });
  expect(sliceRow(after, 's1')).toMatchObject({ state: 'completed', hold: null });
  return rechecks;
}

test('a crash mid-check re-runs the merge on restart, its check re-derived from Git rather than the stale phase the dead merge left', async () => {
  const repo = tempRepo();
  try {
    // The check starts (stamping its phase and basis) and never answers: the process dies inside it.
    const { after, clock } = await crashInMerge(repo, (crashed) => ({ retest: () => (crashed(), new Promise<never>(() => {})) }));
    expect(mergesOf(after)).toEqual([{ outcome: 'interrupted', phase: 'checking', basis: 'as_built', checked: null, commitId: null }]);
    // Newer work lands on main while the engine is down: the build tested as built is no longer what would land.
    const theirs = commit(repo.repo, { 'b.txt': 'b' }, 'theirs');

    expect(await resumeMerge(repo, after, clock)).toBe(1);
    // The dead merge keeps its stale phase; the one that ran rebased and stamped that basis itself.
    expect(mergesOf(after)).toMatchObject([
      { outcome: 'interrupted', phase: 'checking', basis: 'as_built' }, { outcome: 'succeeded', basis: 'rebased', checked: 1 },
    ]);
    expect(sh(repo.repo, 'rev-parse', 'main~1')).toBe(theirs);
    expect(sh(repo.repo, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    after.db.close();
  } finally {
    repo.cleanup();
  }
});

test('a build whose merge check passed before a crash lands on restart as that check vouched for it, without a second check', async () => {
  const repo = tempRepo();
  try {
    const origin = addOrigin(repo.root, repo.repo);
    const github = fakeGitHub((args) => (args.startsWith('pr list') ? { ok: true, stdout: '[]' }
      : args.startsWith('pr create') ? { ok: true, stdout: 'https://github.com/o/r/pull/7\n' } : { ok: true, stdout: '' }));
    // A pull request lands by pushing: the process dies on that push, after the check passed and before anything landed.
    const { after, clock, checks } = await crashInMerge(repo, (crashed) => {
      return { run: (command, args, ...rest) => (command === 'git' && args[0] === 'push' ? (crashed(), new Promise(() => {})) : github.run(command, args, ...rest)) };
    }, "delivery_mode = 'pull_request'");
    expect(checks.before).toBe(1);
    const [interrupted] = mergesOf(after) as { checked: number; commitId: string }[];
    const tested = sh(repo.repo, 'rev-parse', 'relay/s1');
    expect(interrupted).toEqual({ outcome: 'interrupted', phase: 'pushing', basis: 'as_built', checked: 1, commitId: tested });

    expect(await resumeMerge(repo, after, clock, github.run)).toBe(0);
    // A build from an older Relay (`relay/s1`) delivers on a fresh human-friendly branch, saved for retries.
    expect(sh(origin, 'rev-parse', 'quick/slice-s1')).toBe(tested);
    expect(after.prepare("SELECT delivery_branch AS branch FROM slices WHERE id = 's1'").get()).toEqual({ branch: 'quick/slice-s1' });
    expect(after.prepare("SELECT pr_number AS number FROM slices WHERE id = 's1'").get()).toEqual({ number: 7 });
    after.db.close();
  } finally {
    repo.cleanup();
  }
});

/** True while `pid` exists and is not a zombie waiting to be reaped. */
const isAlive = (pid: number): boolean => processState(pid) === 'live';

async function waitUntil(done: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for condition');
}

/** Spawns a detached shell process that starts a background `sleep 30`, prints the grandchild PID, and optionally traps SIGTERM. */
async function spawnGroupWithChild(trapTerm: boolean): Promise<{ child: ReturnType<typeof spawnRunner>; grandchildPid: number }> {
  const script = trapTerm ? 'trap "" TERM; sleep 30 & echo $!; wait' : 'sleep 30 & echo $!; wait';
  const child = spawnRunner('sh', ['-c', script], tmpdir());
  let out = '';
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      out += chunk.toString();
      const line = out.split('\n')[0]?.trim();
      if (line && /^\d+$/.test(line)) {
        child.stdout.off('data', onData);
        resolve(Number(line));
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
  });
  return { child, grandchildPid };
}

test('watchdog applies fallback deadlines when omitted, sweeps slice and release dispatches on its interval, and clears on close', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const clock = testClock();
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  // A dispatch whose config_json omits explicit timeoutMs/idleTimeoutMs still gets default 20 min idle / 60 min wall deadlines.
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-fallback', 's1', 'Fallback', '[]', 'active', ${clock.now()}, ${clock.now()});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, config_json, created_at, updated_at)
      VALUES ('d-fallback', 'r-fallback', 'build', 'agent', 'running', '{}', ${clock.now()}, ${clock.now()});`);
  clock.add(19 * MINUTE);
  expect(sweepStaleDispatches(conn, clock.now())).toEqual([]);
  clock.add(MINUTE);
  expect(sweepStaleDispatches(conn, clock.now())).toEqual([{ id: 'd-fallback', runId: 'r-fallback', reason: 'idle_timeout' }]);
  conn.db.close();

  // Live PipelineCoordinator watchdog interval aborts both a hung slice dispatch and a hung release dispatch, and stops on close().
  const coordConn = testProject();
  addSlice(coordConn, 's1', 'planned');
  coordConn.prepare("UPDATE slices SET workflow_slug = 'docs' WHERE id = 's1'").run();
  addSlice(coordConn, 's2', 'completed');
  const coordClock = testClock();
  const docs = workflow('docs');
  const releaseWf = workflow('release', {}, { release_notes: { max_retries: 0, idle_timeout_ms: 5 * MINUTE } });
  const snapshots = () => ({
    workflows: { workflows: [docs, releaseWf], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    agents: null,
    quota: { subscriptions: [{ ...subscription('claude', 0), quotaWindows: subscription('claude', 0).quotaWindows.map((w) => ({ ...w, resetsAt: coordClock.now() + 3_600_000 })) }] },
    config: null,
  });
  const worktrees = new Worktrees(coordConn, { repoDir: folder, mainBranch: 'main', worktreeRoot: join(folder, 'wt') });
  let startSlice!: (signal: AbortSignal) => void;
  let startRelease!: (signal: AbortSignal) => void;
  const sliceStarted = new Promise<AbortSignal>((resolve) => { startSlice = resolve; });
  const releaseStarted = new Promise<AbortSignal>((resolve) => { startRelease = resolve; });
  const { adapters } = scriptedAdapters();
  const hangingAgent = {
    run: (ctx: StepContext) => new Promise<never>(() => startSlice(ctx.signal)),
  };
  const coordinator = new PipelineCoordinator({
    conn: coordConn,
    steps: { ...adapters, agent: hangingAgent },
    mergeQueue: new MergeQueue({ conn: coordConn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'ok' }) }),
    worktrees,
    release: {
      notes: (ctx) => new Promise<never>(() => startRelease(ctx.signal)),
      check: () => Promise.resolve(),
      publish: { publish: () => Promise.resolve({ version: '1.0.0', commitId: null }) },
    },
    settled: () => Promise.resolve(),
    snapshots,
    now: coordClock.now,
    watchdogIntervalMs: 20,
  });

  // Seed a pending release alongside a building slice so both dispatches hang simultaneously.
  coordConn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
    VALUES ('rel-1', 'm1', 'm1:1', 'M1', 'none', 'pending', ${coordClock.now()}, ${coordClock.now()});`);
  coordinator.resume();
  await coordinator.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as never });
  const signals = await Promise.all([sliceStarted, releaseStarted]);

  // Advance past both idle timeouts; the 20 ms watchdog interval sweeps and aborts both.
  coordClock.add(21 * MINUTE);
  await vi.advanceTimersByTimeAsync(20);
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(coordConn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE outcome = 'timed_out'").get()).toEqual({ n: 2 });
  expect((coordConn.prepare("SELECT state FROM releases WHERE id = 'rel-1'").get() as { state: string }).state).toBe('held');

  await coordinator.close();
  // After close(), the watchdog interval is cleared: a new stale row is never swept automatically.
  coordConn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, config_json, created_at, updated_at)
    SELECT 'd-after-close', id, 'after_close', 'agent', 1, 'running', '{}', ${coordClock.now()}, ${coordClock.now()} FROM runs LIMIT 1;`);
  coordClock.add(20 * MINUTE);
  await vi.advanceTimersByTimeAsync(60);
  expect(coordConn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-after-close'").get()).toEqual({ outcome: null });
  coordConn.db.close();
});

/** Spawns a detached orphan process group (without spawnRunner's exit hook) to simulate a survivor from a crashed engine. */
async function spawnOrphanGroup(mode: 'leader_traps' | 'grandchild_traps'): Promise<{ pid: number; grandchildPid: number }> {
  const script = mode === 'leader_traps'
    ? 'trap "" TERM; sleep 30 & echo $!; wait'
    : 'sh -c \'trap "" TERM; exec sleep 30\' & echo $!; wait';
  const child = spawn('sh', ['-c', script], { cwd: tmpdir(), detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    const onData = (chunk: Buffer): void => {
      out += chunk.toString();
      const line = out.split('\n')[0]?.trim();
      if (line && /^\d+$/.test(line)) {
        child.stdout.off('data', onData);
        resolve(Number(line));
      }
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
  });
  return { pid: child.pid as number, grandchildPid };
}

function recoveryCoordinator(conn: SqlConnection, worktrees: Worktrees) {
  return new PipelineCoordinator({
    conn,
    steps: scriptedAdapters().adapters,
    mergeQueue: new MergeQueue({ conn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'ok' }) }),
    worktrees,
    release: { notes: () => Promise.resolve({ notes: '', version: '1.0.0' }), check: () => Promise.resolve(), publish: { publish: () => Promise.resolve({ version: '1.0.0', commitId: null }) } },
    settled: () => Promise.resolve(),
    snapshots: () => ({ workflows: null, agents: null, quota: null, config: null }),
    now: () => 24 * 60 * MINUTE,
    watchdogIntervalMs: 20,
  });
}

test('milestone-guard-reconcile: restart catches up a moved target without publishing or losing an intermediate low', async ({ onTestFinished }) => {
  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  const path = join(repo.root, 'project.db');
  const before = testProject(path);
  const base = commit(repo.repo, { 'use.txt': 'open()' });
  new OwnersStore(before).saveApproved(0, base, [{ id: 'io', job: 'Storage', paths: ['shared.txt'], protectedPatterns: ['open('], pureRoots: [] }],
    new Map([['io', new Map([['open(', 1]])]]));
  commit(repo.repo, { 'use.txt': '' });
  before.db.close();
  const tip = commit(repo.repo, { 'use.txt': 'open()' });
  const after = reopen(path);
  const coordinator = recoveryCoordinator(after, testWorktrees(after, repo.root, repo.repo));
  try {
    await coordinator.recover();
    expect(new OwnersStore(after).read()).toMatchObject({ base: tip, rows: [{ counts: [{ current: 1, ceiling: 0 }] }] });
    expect(sh(repo.repo, 'rev-parse', 'main')).toBe(tip);
  } finally {
    await coordinator.close();
    after.db.close();
  }
});

test('spawnRunner kills detached process groups with SIGKILL escalation and coordinator.recover() reaps active_processes before reconcileAfterRestart', async ({ onTestFinished }) => {
  // 1. A runner that ignores SIGTERM is still killed via SIGKILL escalation along with its background grandchild.
  const trapped = await spawnGroupWithChild(true);
  const exited = new Promise<void>((resolve) => trapped.child.once('exit', () => resolve()));
  expect(isAlive(trapped.grandchildPid)).toBe(true);
  trapped.child.kill();
  await exited;
  await waitUntil(() => !isAlive(trapped.grandchildPid));
  expect(isAlive(trapped.grandchildPid)).toBe(false);

  // 2. Surviving process groups in active_processes (both a leader trapping SIGTERM and a leader exiting while its
  //    grandchild traps SIGTERM) are reaped via SIGKILL escalation before reconcileAfterRestart, and the watchdog stays
  //    paused until recover() completes so orphaned dispatches are marked interrupted rather than timed_out.
  const leaderTraps = await spawnOrphanGroup('leader_traps');
  const grandchildTraps = await spawnOrphanGroup('grandchild_traps');
  const orphans = [leaderTraps.pid, leaderTraps.grandchildPid, grandchildTraps.pid, grandchildTraps.grandchildPid];
  expect(orphans.map(isAlive)).toEqual([true, true, true, true]);
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-orphan', 's1', 'Orphan', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at)
      VALUES ('d-orphan', 'r-orphan', 'build', 'agent', 'running', 1, 1);
    INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at)
      VALUES (${leaderTraps.pid}, 'runner', 'd-orphan', NULL, 'sh -c trap', 1),
             (${grandchildTraps.pid}, 'runner', 'd-orphan', NULL, 'sh -c grandchild', 1);`);
  const worktrees = new Worktrees(conn, { repoDir: folder, mainBranch: 'main', worktreeRoot: join(folder, 'wt') });
  // Many watchdog intervals pass on a fake clock before `recover`: a watchdog already running would time the dispatch out.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => void vi.useRealTimers());
  const coordinator = recoveryCoordinator(conn, worktrees);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-orphan'").get()).toEqual({ outcome: null });

  await coordinator.recover();
  await waitUntil(() => !orphans.some(isAlive));
  expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-orphan'").get()).toEqual({ outcome: 'interrupted' });
  await coordinator.close();
  conn.db.close();
});

test('per-project lock prevents concurrent engines from opening the same project and takes over stale locks', async () => {
  const projectDir = join(folder, 'locked-project');

  // Concurrent acquisition over a stale lock from a dead PID: exactly one wins and the other fails cleanly.
  const stale = await acquireProjectLock(projectDir, { waitMs: 50, pollMs: 10 });
  stale.release();
  writeFileSync(join(projectDir, 'engine.lock'), '999999\n');
  const results = await Promise.allSettled([
    acquireProjectLock(projectDir, { waitMs: 80, pollMs: 10 }),
    acquireProjectLock(projectDir, { waitMs: 80, pollMs: 10 }),
  ]);
  const won = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof acquireProjectLock>>> => r.status === 'fulfilled');
  const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(won).toHaveLength(1);
  expect(lost).toHaveLength(1);
  expect(String(lost[0]?.reason)).toMatch(/already locked by running engine pid/);
  const first = won[0]!.value;
  expect(readFileSync(first.path, 'utf8').trim()).toBe(String(process.pid));

  // Real engine entrypoint fails on the lock before opening project.db.
  const engineBundle = join(dirname(fileURLToPath(import.meta.url)), '../../../../dist/relay-engine.mjs');
  expect(existsSync(engineBundle)).toBe(true);
  const second = spawn(process.execPath, [engineBundle, '--project-dir', projectDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  second.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => second.once('close', resolve));
  expect(code).not.toBe(0);
  expect(stderr).toMatch(/already locked by running engine pid/);
  expect(existsSync(join(projectDir, 'project.db'))).toBe(false);

  // Releasing the lock removes engine.lock so a new engine can acquire it.
  first.release();
  expect(existsSync(first.path)).toBe(false);
  const next = await acquireProjectLock(projectDir, { waitMs: 50, pollMs: 10 });
  next.release();
});

test('reconcileAfterRestart closes orphaned non-chat running turns and worker sessions, and closes legacy coordinated runs as stopped without mailing Lead', () => {
  const conn = testProject();
  const plan = {
    coordinated: true,
    specPath: null,
    tasks: [
      { id: 'r-coord/t1', title: 'Build API', spec: 'Do it', role: 'build', dependsOn: [], state: 'running', dispatchId: 'd-worker' },
      { id: 'r-coord/t2', title: 'Write docs', spec: 'Doc it', role: 'build', dependsOn: [], state: 'ready', dispatchId: null },
    ],
  };
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at)
      VALUES ('rel-1', 'm1', 'm1:1', 'M1', 'none', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at)
      VALUES ('lead-1', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1);
    INSERT INTO runs (id, slice_id, release_id, lead_session_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-coord', NULL, NULL, 'lead-1', 'Coord', '${JSON.stringify(plan)}', 'running', 1, 1),
             ('r-rel', NULL, 'rel-1', NULL, 'Release', '{"steps":[]}', 'active', 1, 1);
    INSERT INTO runs (id, slice_id, release_id, workflow_kind, lead_session_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-play', NULL, NULL, 'delivery', 'lead-1', 'Play', '{"steps":[]}', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at)
      VALUES ('d-worker', 'r-coord', 'r-coord/t1', 'agent', 'build', 1, 'running', 1, 1),
             ('d-rel', 'r-rel', 'release_notes', 'agent', 'build', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('worker-1', 'coder', 'claude', 'opus', 'd-worker', 'lead-1', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at, started_at)
      VALUES (10, 'worker-1', 'd-worker', 1, 'task', 'running', 1, 1),
             (11, 'lead-1', NULL, 1, 'owner', 'running', 1, 1);`);

  reconcileAfterRestart(conn, 500);

  expect(conn.prepare("SELECT state, outcome FROM step_dispatches WHERE id = 'd-worker'").get()).toEqual({ state: 'ended', outcome: 'interrupted' });
  expect(conn.prepare("SELECT state, outcome FROM step_dispatches WHERE id = 'd-rel'").get()).toEqual({ state: 'ended', outcome: 'interrupted' });
  expect(conn.prepare("SELECT pipeline_json AS p FROM runs WHERE id = 'r-rel'").get()).toEqual({ p: '{"steps":[]}' });
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM turns WHERE id = 10').get()).toEqual({ state: 'stopped', endedAt: 500 });
  // Chat turns are untouched by pipeline reconciliation (ChatQueue.recover handles them).
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM turns WHERE id = 11').get()).toEqual({ state: 'running', endedAt: null });
  expect(conn.prepare("SELECT state, ended_at AS endedAt FROM sessions WHERE id = 'worker-1'").get()).toEqual({ state: 'closed', endedAt: 500 });
  // A legacy coordinated run closes; a playbook run and a release run stay open to resume themselves.
  expect(conn.prepare('SELECT id, state, ended_at AS endedAt FROM runs ORDER BY id').all()).toEqual([
    { id: 'r-coord', state: 'stopped', endedAt: 500 },
    { id: 'r-play', state: 'active', endedAt: null },
    { id: 'r-rel', state: 'active', endedAt: null },
  ]);
  expect(conn.prepare('SELECT count(*) AS n FROM agent_mail').get()).toEqual({ n: 0 });
  conn.db.close();
});

describe('watchdog', () => {
/** A feature slice whose build hangs, so only the watchdog can end it. */
function hungBuild(cap?: number): { conn: ReturnType<typeof testProject>; clock: ReturnType<typeof testClock>; runner: ReturnType<typeof testRunner>; settled: Promise<unknown>; beat: () => void } {
  const conn = testProject();
  const clock = testClock();
  const { adapters, contexts } = scriptedAdapters({ build: ['hang'] });
  const runner = testRunner(conn, adapters, clock);
  addSlice(conn, 's1');
  runner.start('s1', workflow('feature', {}, { build: cap === undefined ? {} : { timeout_ms: cap } }));
  const settled = runner.advance('s1');
  return { conn, clock, runner, settled, beat: () => contexts[0]?.heartbeat() };
}

/** One sweep through the query-counting harness: the running set, their deadlines and the reap. */
async function sweep(conn: ReturnType<typeof testProject>, now: number): Promise<ReturnType<typeof sweepStaleDispatches>> {
  const budget = { maxQueries: 4, allowScans: { json_each: 'walks only the dispatch ids the sweep itself passed in' } };
  return withinBudget(conn.db, budget, (db) => sweepStaleDispatches(plainConnection(db), now));
}

test('a long build that keeps beating past the former hour cap is never reaped', async () => {
  const { conn, clock, beat } = hungBuild();
  for (let minute = 15; minute <= 90; minute += 15) {
    clock.add(15 * MINUTE);
    beat();
    expect(await sweep(conn, clock.now()), `minute ${minute}`).toEqual([]);
  }
  expect(conn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE ended_at IS NULL').get()).toEqual({ n: 1 });
});

test.each([
  { name: 'a build silent for its idle timeout', beatEvery: null, after: 20 * MINUTE, reason: 'idle_timeout' },
  { name: 'a beating build past its wall timeout', beatEvery: 5 * MINUTE, after: 60 * MINUTE, reason: 'wall_timeout' },
])('$name is reaped, aborted and retried', async ({ beatEvery, after, reason }) => {
  const { conn, clock, runner, settled, beat } = hungBuild(reason === 'wall_timeout' ? after : undefined);
  for (let elapsed = 0; elapsed < after; elapsed += beatEvery ?? after) {
    expect(await sweep(conn, clock.now())).toEqual([]);
    clock.add(beatEvery ?? after);
    if (beatEvery) beat();
  }

  const reaped = await sweep(conn, clock.now());
  expect(reaped).toMatchObject([{ reason }]);
  for (const dispatch of reaped) runner.abort(dispatch.id, dispatch.reason);
  await settled;

  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE step_name = 'build'").all()).toEqual([{ outcome: 'timed_out' }]);
  expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', step: 'build', hold: null });
  expect(runtimeRow(conn, 's1')).toMatchObject({ next_retry_at: expect.any(Number) });
});
});
