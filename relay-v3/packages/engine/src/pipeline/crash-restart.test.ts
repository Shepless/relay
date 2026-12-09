import { openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { spawnRunner } from '../acp/spawn';
import { MergeQueue, reconcileAfterRestart, sweepStaleDispatches, Worktrees, type StepAdapters, type StepContext } from '../index';
import { subscription } from '../routing/fixture';
import { PipelineCoordinator } from './coordinator';
import { addSlice, drive, MINUTE, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { acquireProjectLock, agentGroupKill, reapActiveProcesses, signalGroup, type AgentGroupKill, type GroupSender } from './watchdog';

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'relay-crash-'))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** Build fails once (a backoff), the test fails once (a repair), the review asks for fixes once (another repair). */
const SCRIPT = { build: ['fail' as const], test: ['fail' as const], review: ['approve_with_fixes' as const] };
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
  return { adapters: { agent: adapter, command: adapter, review: adapter, repair: adapter, merge: adapter }, resume: scripted.adapters, reached };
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
    expect(runtimeRow(after, 's1')).toMatchObject({ merge_queue_seq: null });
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

/** True while `pid` exists and is not a zombie waiting to be reaped. */
function isAlive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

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

test('watchdog applies fallback deadlines when omitted, sweeps slice and release dispatches on its interval, and clears on close', async () => {
  const clock = testClock();
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  // A dispatch whose config_json omits explicit timeoutMs/idleTimeoutMs still gets default 10 min idle / 60 min wall deadlines.
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-fallback', 's1', 'Fallback', '[]', 'active', ${clock.now()}, ${clock.now()});
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, config_json, created_at, updated_at)
      VALUES ('d-fallback', 'r-fallback', 'build', 'agent', 'running', '{}', ${clock.now()}, ${clock.now()});`);
  clock.add(9 * MINUTE);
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
  let sliceAborted = false;
  let releaseAborted = false;
  const { adapters } = scriptedAdapters();
  const hangingAgent = {
    run: (ctx: StepContext) => new Promise<never>(() => {
      ctx.signal.addEventListener('abort', () => { sliceAborted = true; }, { once: true });
    }),
  };
  const coordinator = new PipelineCoordinator({
    conn: coordConn,
    steps: { ...adapters, agent: hangingAgent },
    mergeQueue: new MergeQueue({ conn: coordConn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'ok' }) }),
    worktrees,
    release: {
      notes: (ctx) => new Promise<never>(() => {
        ctx.signal.addEventListener('abort', () => { releaseAborted = true; }, { once: true });
      }),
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
  await waitUntil(() => (coordConn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE ended_at IS NULL').get() as { n: number }).n === 2);

  // Advance past both idle timeouts; the 20 ms watchdog interval sweeps and aborts both.
  coordClock.add(15 * MINUTE);
  await waitUntil(() => sliceAborted && releaseAborted);
  await waitUntil(() => (coordConn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE outcome = 'timed_out'").get() as { n: number }).n === 2);
  expect((coordConn.prepare("SELECT state FROM releases WHERE id = 'rel-1'").get() as { state: string }).state).toBe('held');

  await coordinator.close();
  // After close(), the watchdog interval is cleared: a new stale row is never swept automatically.
  coordConn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, config_json, created_at, updated_at)
    SELECT 'd-after-close', id, 'after_close', 'agent', 1, 'running', '{}', ${coordClock.now()}, ${coordClock.now()} FROM runs LIMIT 1;`);
  coordClock.add(20 * MINUTE);
  await new Promise((resolve) => setTimeout(resolve, 60));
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

test('spawnRunner kills detached process groups with SIGKILL escalation and coordinator.recover() reaps active_processes before reconcileAfterRestart', async () => {
  // 1. A runner that ignores SIGTERM is still killed via SIGKILL escalation along with its background grandchild.
  const trapped = await spawnGroupWithChild(true);
  const exited = new Promise<void>((resolve) => trapped.child.once('exit', () => resolve()));
  trapped.child.kill();
  await exited;
  await waitUntil(() => !isAlive(trapped.grandchildPid));
  expect(isAlive(trapped.grandchildPid)).toBe(false);

  // 2. Surviving process groups in active_processes (both a leader trapping SIGTERM and a leader exiting while its
  //    grandchild traps SIGTERM) are reaped via SIGKILL escalation before reconcileAfterRestart, and the watchdog stays
  //    paused until recover() completes so orphaned dispatches are marked interrupted rather than timed_out.
  const leaderTraps = await spawnOrphanGroup('leader_traps');
  const grandchildTraps = await spawnOrphanGroup('grandchild_traps');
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
  const coordinator = new PipelineCoordinator({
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

  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-orphan'").get()).toEqual({ outcome: null });

  await coordinator.recover();
  await waitUntil(() =>
    !isAlive(leaderTraps.pid) && !isAlive(leaderTraps.grandchildPid) &&
    !isAlive(grandchildTraps.pid) && !isAlive(grandchildTraps.grandchildPid));
  expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  expect(conn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-orphan'").get()).toEqual({ outcome: 'interrupted' });
  await coordinator.close();
  conn.db.close();
});

test('an Option B orphan (UID 1001: EPERM to Relay\'s UID) is reaped through the relay-agent killer, SIGTERM then SIGKILL', async () => {
  const orphan = await spawnOrphanGroup('leader_traps');
  const conn = testProject();
  conn.db.exec(`INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at)
    VALUES (${orphan.pid}, 'runner', NULL, NULL, 'sh -c trap', 1);`);
  // Relay's UID is refused for this group, as it is for a relay-agent runner's
  const refused: GroupSender = (pgid, signal) => (pgid === orphan.pid ? 'refused' : signalGroup(pgid, signal));
  const calls: string[] = [];
  const agentKill: AgentGroupKill = (pgid, signal) => {
    calls.push(`${pgid}:${signal}`);
    process.kill(-pgid, signal); // what `sudo -n -u relay-agent relay-sandbox kill` does as UID 1001
    return Promise.resolve(true);
  };
  try {
    expect(await reapActiveProcesses(conn, 150, agentKill, refused)).toBe(1);
    await waitUntil(() => !isAlive(orphan.pid) && !isAlive(orphan.grandchildPid));
    expect(calls[0]).toBe(`${orphan.pid}:SIGTERM`);
    expect(calls.at(-1)).toBe(`${orphan.pid}:SIGKILL`); // the leader traps SIGTERM
    expect(conn.prepare('SELECT count(*) AS n FROM active_processes').get()).toEqual({ n: 0 });
  } finally {
    for (const pid of [orphan.pid, orphan.grandchildPid]) if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    conn.db.close();
  }
});

test('without the relay-agent killer, an EPERM group is left alone (never mistaken for gone) and its row still cleared', async () => {
  const orphan = await spawnOrphanGroup('leader_traps');
  const conn = testProject();
  conn.db.exec(`INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at)
    VALUES (${orphan.pid}, 'runner', NULL, NULL, 'sh -c trap', 1);`);
  try {
    await reapActiveProcesses(conn, 50, null, (pgid, signal) => (pgid === orphan.pid ? 'refused' : signalGroup(pgid, signal)));
    expect(isAlive(orphan.pid)).toBe(true);
  } finally {
    process.kill(-orphan.pid, 'SIGKILL');
    conn.db.close();
  }
});

test('agentGroupKill runs relay-sandbox kill as relay-agent through sudo (argv only), naming only a group that predates this engine', async () => {
  const runs: (readonly string[])[] = [];
  const run = (file: string, args: readonly string[]): Promise<number> => {
    runs.push([file, ...args]);
    return Promise.resolve(0);
  };
  const self = { pid: process.pid, pgid: process.pid, starttime: '5000' };
  const leader = { pid: 4242, pgid: 4242, starttime: '4000' };
  const kill = agentGroupKill('/usr/local/bin/relay-sandbox', run, (pid) => (pid === 4242 ? leader : null), () => [], self);
  expect(await kill(4242, 'SIGTERM')).toBe(true);
  expect(runs[0]).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/usr/local/bin/relay-sandbox', 'kill', '4242', '4242', '4000', '15']);
  // the leader gone: a surviving member of the group is named instead (the helper signals its group)
  const member = { pid: 4250, pgid: 4243, starttime: '4100' };
  const viaMember = agentGroupKill('/h', run, () => null, (pgid) => (pgid === 4243 ? [member] : []), self);
  expect(await viaMember(4243, 'SIGKILL')).toBe(true);
  expect(runs[1]).toEqual(['/usr/bin/sudo', '-n', '-u', 'relay-agent', '--', '/h', 'kill', '4250', '4243', '4100', '9']);
  // a pid reused after this engine started, a pid leading another group, or no one left: nothing is run
  const late = agentGroupKill('/h', run, () => ({ pid: 4244, pgid: 4244, starttime: '6000' }), () => [], self);
  expect(await late(4244, 'SIGTERM')).toBe(false);
  const other = agentGroupKill('/h', run, () => ({ pid: 4245, pgid: 1, starttime: '100' }), () => [], self);
  expect(await other(4245, 'SIGTERM')).toBe(false);
  expect(await agentGroupKill('/h', run, () => null, () => [], self)(4246, 'SIGTERM')).toBe(false);
  expect(runs).toHaveLength(2);
  // sudo or the helper refusing is reported as not signalled
  expect(await agentGroupKill('/h', () => Promise.resolve(1), () => leader, () => [], self)(4242, 'SIGTERM')).toBe(false);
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

test('reconcileAfterRestart closes orphaned non-chat running turns, closes worker sessions, updates runs.pipeline_json, and mails Lead', () => {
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
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, state, created_at, updated_at)
      VALUES ('lead-1', 'lead', 'claude', 'opus', 'idle', 1, 1);
    INSERT INTO runs (id, slice_id, release_id, lead_session_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r-coord', NULL, NULL, 'lead-1', 'Coord', '${JSON.stringify(plan)}', 'running', 1, 1),
             ('r-rel', NULL, 'rel-1', NULL, 'Release', '{"steps":[]}', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at)
      VALUES ('d-worker', 'r-coord', 'r-coord/t1', 'agent', 'build', 1, 'running', 1, 1),
             ('d-rel', 'r-rel', 'release_notes', 'agent', 'build', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, parent_session_id, state, created_at, updated_at)
      VALUES ('worker-1', 'coder', 'claude', 'opus', 'd-worker', 'lead-1', 'open', 1, 1);
    INSERT INTO turns (id, session_id, dispatch_id, ordinal, source, state, created_at, started_at)
      VALUES (10, 'worker-1', 'd-worker', 1, 'task', 'running', 1, 1),
             (11, 'lead-1', NULL, 1, 'owner', 'running', 1, 1);`);

  const mailed: string[] = [];
  reconcileAfterRestart(conn, 500, (sessionId) => mailed.push(sessionId));

  expect(mailed).toEqual(['lead-1']);
  expect(conn.prepare("SELECT state, outcome FROM step_dispatches WHERE id = 'd-worker'").get()).toEqual({ state: 'ended', outcome: 'interrupted' });
  expect(conn.prepare("SELECT state, outcome FROM step_dispatches WHERE id = 'd-rel'").get()).toEqual({ state: 'ended', outcome: 'interrupted' });
  expect(conn.prepare("SELECT pipeline_json AS p FROM runs WHERE id = 'r-rel'").get()).toEqual({ p: '{"steps":[]}' });
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM turns WHERE id = 10').get()).toEqual({ state: 'stopped', endedAt: 500 });
  // Chat turns are untouched by pipeline reconciliation (ChatQueue.recover handles them).
  expect(conn.prepare('SELECT state, ended_at AS endedAt FROM turns WHERE id = 11').get()).toEqual({ state: 'running', endedAt: null });
  expect(conn.prepare("SELECT state, ended_at AS endedAt FROM sessions WHERE id = 'worker-1'").get()).toEqual({ state: 'closed', endedAt: 500 });
  const updatedPlan = JSON.parse((conn.prepare("SELECT pipeline_json AS p FROM runs WHERE id = 'r-coord'").get() as { p: string }).p) as typeof plan;
  expect(updatedPlan.tasks.map((t) => ({ id: t.id, state: t.state }))).toEqual([
    { id: 'r-coord/t1', state: 'stopped' },
    { id: 'r-coord/t2', state: 'ready' },
  ]);
  expect(conn.prepare("SELECT recipient_session_id AS recipient, kind, body FROM agent_mail WHERE run_id = 'r-coord'").all()).toEqual([
    { recipient: 'lead-1', kind: 'report', body: expect.stringContaining('r-coord/t1 "Build API" interrupted') },
  ]);
  conn.db.close();
});
