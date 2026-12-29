import { withinBudget } from '@relay-v3/storage/testing';
import { expect, test } from 'vitest';
import { addSlice, MINUTE, plainConnection, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { sweepStaleDispatches } from '../index';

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
