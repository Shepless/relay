import { expect, test } from 'vitest';
import { addSlice, testClock, testProject, workflow } from '../pipeline/fixture';
import { milestoneReleasedEvent, releaseStateEvent } from '../pipeline/notify-events';
import { ReleaseRunner, type ReleaseRunnerOptions } from './runner';
import { ReleaseStore, type ReleaseRow } from './store';

/** A milestone's release opened and started, its `verify` check answering from `checks` (one per call; a rejection fails it). */
function started(onStateChange: NonNullable<ReleaseRunnerOptions['onStateChange']>, checks: (() => Promise<void>)[]): { runner: ReleaseRunner; releaseId: string } {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s1', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const runner = new ReleaseRunner({ conn, now: testClock().now, onStateChange, adapters: {
    notes: () => Promise.resolve({ notes: 'Notes', version: 'v1.0.0' }),
    check: () => checks.shift()?.() ?? Promise.resolve(),
    publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
  } });
  runner.start(releaseId, workflow('release'));
  return { runner, releaseId };
}

test('a release tells once that it waits at its gate, and the events carry stable ids with no chat and the releases route', async () => {
  const told: { release: ReleaseRow; state: string; at: number }[] = [];
  const { runner, releaseId } = started((release, state, at) => told.push({ release, state, at }), []);

  await runner.run(releaseId);
  await runner.run(releaseId);

  expect(told.map(({ state }) => state)).toEqual(['awaiting_gate']);
  const { release, at } = told[0] ?? (() => { throw new Error('no gate told'); })();
  expect(releaseStateEvent(release, false, at)).toMatchObject({ event: 'releaseReady', eventId: `release-ready:${releaseId}:${at}`, sessionId: null, route: 'releases' });
  expect(milestoneReleasedEvent(release)).toMatchObject({ event: 'milestoneReleased', eventId: `release-released:${releaseId}`, sessionId: null, route: 'releases' });
});

test('a release that spends its retries is told held as a failure', async () => {
  const told: { release: ReleaseRow; state: string; at: number }[] = [];
  const fail = (): Promise<void> => Promise.reject(new Error('verify failed'));
  const { runner, releaseId } = started((release, state, at) => told.push({ release, state, at }), Array.from({ length: 20 }, () => fail));

  await runner.run(releaseId);
  await runner.run(releaseId);

  const held = told.filter(({ state }) => state === 'held');
  expect(held).toHaveLength(1);
  const { release, at } = held[0] ?? (() => { throw new Error('no hold told'); })();
  expect(releaseStateEvent(release, true, at)).toMatchObject({ event: 'failures', eventId: `release-held:${releaseId}:${at}` });
});
