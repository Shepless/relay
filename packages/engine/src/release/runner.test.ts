import type { DeploymentTarget } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { parsePinnedDeployment, ProjectIntegrationsStore } from '../integrations/registry';
import { addSlice, testClock, testProject, workflow } from '../pipeline/fixture';
import { milestoneReleasedEvent, releaseStateEvent } from '../pipeline/notify-events';
import { Releases } from '../pipeline/releases';
import { releasesSource } from '../views/project-handlers';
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

const UPDATER = { id: 'updater', label: 'Updater', image: 'acme/updater', tagMode: 'release', publishPolicy: 'always' } as const;
const SIGNER = { id: 'signer', label: 'Signer', image: 'acme/signer', tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' } as const;
const targetWith = (...companions: (typeof UPDATER | typeof SIGNER)[]): DeploymentTarget =>
  ({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'acme/app', companions });

/** A train of one completed slice on a target with two companions, its gate planning images against a registry whose answer for the signer is `registry.signer`. */
function planned() {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER, SIGNER), 1));
  const registry = { signer: 'missing' as 'missing' | 'exists' | 'error' };
  const published: (string[])[] = [];
  const store = new ReleaseStore(conn);
  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release')], adapters: {
      notes: () => Promise.resolve({ notes: 'Notes', version: '1.2.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version, releaseId }) => (published.push(includedIds(store, releaseId ?? '')), Promise.resolve({ version, commitId: null })) },
      prepareGate: ({ id }) => Promise.resolve({
        target: parsePinnedDeployment((conn.prepare('SELECT target FROM releases WHERE id = ?').get(id) as { target: string }).target), headCommitId: 'head', changedFiles: () => Promise.resolve([]),
        probe: (asked) => Promise.resolve(asked.map(({ id }) => ({ id, status: registry.signer, error: registry.signer === 'error' ? 'HTTP 503' : null }))),
      }),
    },
  });
  const releaseId = releases.cutTrain('Train') ?? (() => { throw new Error('expected a train'); })();
  releases.prepare(releaseId);
  return { conn, releases, releaseId, registry, published, store };
}

const includedIds = (store: ReleaseStore, releaseId: string): string[] => store.publishPlan(releaseId)?.items.filter(({ included }) => included).map(({ id }) => id) ?? [];

test('a release reaching its gate keeps the plan of its images, which the releases view shows', async () => {
  const { conn, releases, releaseId, store } = planned();
  await releases.advance(releaseId, () => true);

  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'awaiting_gate' });
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater', 'signer']);
  expect(store.publishPlan(releaseId)).toMatchObject({ baseCommitId: null, headCommitId: 'head', items: [{ id: 'primary' }, { reason: 'always' }, { reason: 'missing_on_registry', probeStatus: 'missing' }] });
  expect(releasesSource(conn).load().releases[0]).toMatchObject({ releaseId, publishPlan: store.publishPlan(releaseId) });
});

test('set_images leaves companions out over their policy and the go that follows publishes with that choice, applying its own overrides first', async () => {
  const { releases, releaseId, published, store } = planned();
  await releases.advance(releaseId, () => true);

  releases.setImages(releaseId, { signer: false });
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: false, reason: 'owner_override', defaultReason: 'missing_on_registry' });
  expect(() => releases.setImages(releaseId, { primary: false })).toThrow('always published');
  expect(() => releases.setImages(releaseId, { ghost: true })).toThrow('no companion image "ghost"');
  expect(() => releases.decide(releaseId, 'go', undefined, { updater: false, ghost: true })).toThrow('no companion image "ghost"');
  expect(includedIds(store, releaseId)).toEqual(['primary', 'updater']);

  expect(releases.decide(releaseId, 'go', undefined, { signer: true, updater: false })).toBe(releaseId);
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([['primary', 'signer']]);
});

test('a release that goes by itself waits at its gate while a registry could not be asked, and goes once a reprobe answers', async () => {
  const { conn, releases, releaseId, registry, published, store } = planned();
  conn.prepare('UPDATE project_settings SET release_by_itself = 1 WHERE id = 1').run();
  registry.signer = 'error';
  await releases.advance(releaseId, () => true);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'awaiting_gate' });
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: false, reason: 'probe_failed', probeError: 'HTTP 503' });

  releases.setImages(releaseId, { signer: true });
  registry.signer = 'exists';
  await releases.reprobe(releaseId);
  expect(store.publishPlan(releaseId)?.items.at(-1)).toMatchObject({ included: true, reason: 'owner_override', defaultReason: 'already_published', probeStatus: 'exists' });
  await releases.advance(releaseId, () => true);
  expect(published).toEqual([['primary', 'updater', 'signer']]);
});

test('a recipe saved at the gate drops the plan but keeps the choices of the companions it still has, and the release cannot go before it is checked again', async () => {
  const { conn, releases, releaseId, store } = planned();
  await releases.advance(releaseId, () => true);
  releases.setImages(releaseId, { updater: false, signer: false });

  conn.transaction(() => new ProjectIntegrationsStore(conn).saveDeployment(targetWith(UPDATER), 5));
  expect([store.publishPlan(releaseId), store.publishOverrides(releaseId)]).toEqual([null, { updater: false }]);
  expect(() => releases.decide(releaseId, 'go')).toThrow('not yet checked');

  await releases.reprobe(releaseId);
  expect(includedIds(store, releaseId)).toEqual(['primary']);
  expect(releases.decide(releaseId, 'go')).toBe(releaseId);
});
