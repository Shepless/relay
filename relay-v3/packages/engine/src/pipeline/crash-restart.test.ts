import { openProjectDatabase, type SqlConnection } from '@relay-v3/storage';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { addSlice, drive, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { reconcileAfterRestart, type StepAdapters, type StepContext } from '../index';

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
