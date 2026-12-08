import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import { sh, tempRepo } from '../git/fixture';
import { commandPublisher, gitTagPublisher, reconcileAfterRestart, registryPublisher, ReleaseRunner, ReleaseStore, type ReleaseAdapters } from '../index';
import { addSlice, plainConnection, testClock, testProject, workflow } from '../pipeline/fixture';

const repos: { cleanup: () => void }[] = [];
afterEach(() => repos.splice(0).forEach((repo) => repo.cleanup()));

/** Milestone `m1` with slices `s1` (completed) and `s2` (in `s2State`). */
function milestone(s2State: string): ReturnType<typeof testProject> {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  addSlice(conn, 's2', s2State);
  return conn;
}

const sync = (conn: ReturnType<typeof testProject>, sliceId: string): Promise<string | null> =>
  withinBudget(conn.db, { maxQueries: 1 }, (db) => new ReleaseStore(plainConnection(db)).sync(sliceId, 'git-tag', 5));

test('Releases.sync opens one release, in one indexed query, only when the merge finished the milestone', async () => {
  const conn = milestone('active');
  expect(await sync(conn, 's1')).toBeNull();

  conn.prepare("UPDATE slices SET state = 'completed' WHERE id = 's2'").run();
  const releaseId = await sync(conn, 's2');
  expect(await sync(conn, 's2')).toBeNull();
  expect(conn.prepare('SELECT id, idempotency_key AS key, state FROM releases').all()).toEqual([{ id: releaseId, key: 'm1:1', state: 'pending' }]);
});

test('"Not yet" with a note is kept and announced; a later go forgets it, passes the gate and publishes', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const published: string[] = [];
  const runner = new ReleaseRunner({ conn, now: testClock().now, adapters: {
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => Promise.resolve(),
    publish: { publish: ({ idempotencyKey, version }) => (published.push(idempotencyKey), Promise.resolve({ version, commitId: null })) },
  } });
  runner.start(releaseId, workflow('release'));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  const changes: unknown[] = [];
  conn.onChange((change) => changes.push(change));
  const notYet = (): unknown => conn.prepare("SELECT state, data_json ->> '$.notYet' AS notYet, data_json ->> '$.notYetNote' AS note FROM releases").get();

  runner.decide('m1', 'notYet', 'After lunch');
  expect(notYet()).toEqual({ state: 'awaiting_gate', notYet: 1, note: 'After lunch' });
  expect(changes).toContainEqual({ table: 'releases', entityId: releaseId });
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });

  runner.decide('m1', 'go');
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(notYet()).toEqual({ state: 'released', notYet: null, note: null });
  expect(published).toEqual(['m1:1']);
});

test('a retried held release gets its failed step\'s full retry budget again before it holds once more', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  let verifies = 0;
  const runner = new ReleaseRunner({ conn, now: testClock().now, adapters: {
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => (verifies += 1) <= 4 ? Promise.reject(new Error('verify broke')) : Promise.resolve(),
    publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
  } });
  runner.start(releaseId, workflow('release', {}, { verify: { max_retries: 1 } }));

  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(verifies).toBe(2);
  runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(verifies).toBe(4);
  runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  expect(verifies).toBe(5);
});

/**
 * Releases milestone `m1` through `target`: the first engine publishes, then dies before it can record the publish;
 * a restarted engine reconciles and resumes the release to the end. The publish step has no retries, so the release
 * finishes only if the interrupted attempt is not charged to them. Returns the release's id and the store.
 */
async function interruptThenResume(target: ReleaseAdapters['publish']): Promise<{ conn: ReturnType<typeof testProject>; releaseId: string }> {
  const conn = milestone('completed');
  const clock = testClock();
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', clock.now()));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const adapters = (publish: ReleaseAdapters['publish']['publish']): ReleaseAdapters => ({
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => Promise.resolve(),
    publish: { publish },
  });

  let published = (): void => undefined;
  const publishedOnce = new Promise<void>((resolve) => (published = resolve));
  const first = new ReleaseRunner({ conn, adapters: adapters((request) => target.publish(request).then(() => (published(), new Promise<never>(() => {})))), now: clock.now });
  const release = workflow('release', {}, { publish: { max_retries: 0 } });
  first.start(releaseId, release);
  expect(await first.run(releaseId)).toEqual({ status: 'waiting' });
  first.decide('m1', 'go');
  void first.run(releaseId);
  await publishedOnce;

  reconcileAfterRestart(conn, clock.now());
  const restarted = new ReleaseRunner({ conn, adapters: adapters((request) => target.publish(request)), now: clock.now });
  restarted.start(releaseId, release);
  expect(await restarted.run(releaseId)).toEqual({ status: 'done' });
  expect(conn.prepare("SELECT attempt, outcome FROM step_dispatches WHERE step_name = 'publish' ORDER BY attempt").all())
    .toEqual([{ attempt: 1, outcome: 'interrupted' }, { attempt: 2, outcome: 'succeeded' }]);
  return { conn, releaseId };
}

test('a release interrupted mid-publish resumes on its idempotency key: one tag, slices released with it', async () => {
  const repo = tempRepo();
  repos.push(repo);
  const { conn, releaseId } = await interruptThenResume(gitTagPublisher({ repoDir: repo.repo, mainBranch: 'main' }));

  expect(sh(repo.repo, 'tag', '--list')).toBe('v1.0.0');
  expect(conn.prepare('SELECT state, version, commit_id AS commitId FROM releases').get())
    .toEqual({ state: 'released', version: 'v1.0.0', commitId: sh(repo.repo, 'rev-parse', 'main') });
  expect(conn.prepare('SELECT count(*) AS n FROM runs WHERE release_id = ? AND ended_at IS NOT NULL').get(releaseId)).toEqual({ n: 1 });
  expect(conn.prepare('SELECT id, state, release_id AS releaseId FROM slices ORDER BY id').all()).toEqual([
    { id: 's1', state: 'released', releaseId },
    { id: 's2', state: 'released', releaseId },
  ]);
});

test("a git tag of the release's version carrying another release's key, even a longer one, is refused", async () => {
  const repo = tempRepo();
  repos.push(repo);
  sh(repo.repo, 'tag', '--annotate', 'v1.0.0', '--message', 'Other release\n\nRelay-Release: m1:10');
  const publish = gitTagPublisher({ repoDir: repo.repo, mainBranch: 'main' }).publish;

  await expect(publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal }))
    .rejects.toThrow("Tag v1.0.0 already exists and is not this release's");
});

test.each([
  {
    target: 'local-registry, through the relay-updater sidecar',
    publisher: (jobs: string[]) => registryPublisher({ publish: ({ idempotencyKey, version }) => (jobs.push(idempotencyKey), Promise.resolve({ version, commitId: null })) }),
  },
  {
    target: 'a custom command',
    publisher: (jobs: string[]) => commandPublisher((_, env) => (jobs.push(env.RELAY_RELEASE_KEY ?? ''), Promise.resolve({ exitCode: 0, output: '' })), 'make release'),
  },
])('a resumed publish to $target hands it the same idempotency key again', async ({ publisher }) => {
  const jobs: string[] = [];
  await interruptThenResume(publisher(jobs));
  expect(jobs).toEqual(['m1:1', 'm1:1']);
});
