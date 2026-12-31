import { withinBudget } from '@relay-v3/storage/testing';
import { afterEach, expect, test } from 'vitest';
import type { ReleaseJobOutput } from '@relay-v3/contract';
import { join } from 'node:path';
import { commit, sh, tempRepo } from '../git/fixture';
import { commandPublisher, gitTagPublisher, reconcileAfterRestart, registryPublisher, ReleaseRunner, ReleaseStore, type ReleaseAdapters } from '../index';
import { addSlice, plainConnection, testClock, testProject, workflow } from '../pipeline/fixture';
import { BlobStore } from '@relay-v3/storage';
import { dispatchPending, openRuns, scheduledAudit } from '../pipeline/assembled.fixture';
import { TriggerEngine } from '../pipeline/triggers';
import { Releases } from '../pipeline/releases';
import type { HostInput } from '../tools/preview';
import { settingsHandlers } from '../views/settings-handlers';
import { suggestedVersions } from './version';
import { COMPANION_DEPLOYMENT, COMPANION_TARGET } from './images.fixture';
import { releasesSource } from '../views/project-handlers';
import { gitTagAndPush, type PublishPhase, type ReleaseJobs } from './publish';

const repos: { cleanup: () => void }[] = [];
afterEach(() => repos.splice(0).forEach((repo) => repo.cleanup()));

/** Milestone `m1` with slices `s1` (completed) and `s2` (in `s2State`). */
function milestone(s2State: string): ReturnType<typeof testProject> {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  addSlice(conn, 's2', s2State);
  return conn;
}

const sync = (conn: ReturnType<typeof testProject>, sliceId: string): Promise<string | null> =>
  withinBudget(conn.db, { maxQueries: 2 }, (db) => new ReleaseStore(plainConnection(db)).sync(sliceId, 'git-tag', 5));

test('Releases.sync opens one release, in two indexed queries, only when the merge finished the milestone', async () => {
  const conn = milestone('active');
  expect(await sync(conn, 's1')).toBeNull();

  conn.prepare("UPDATE slices SET state = 'completed' WHERE id = 's2'").run();
  const releaseId = await sync(conn, 's2');
  expect(await sync(conn, 's2')).toBeNull();
  expect(conn.prepare('SELECT id, idempotency_key AS key, state FROM releases').all()).toEqual([{ id: releaseId, key: 'm1:1', state: 'pending' }]);
});

function shipped(conn: ReturnType<typeof testProject>, id: string) {
  return conn.prepare(`SELECT subject, payload_json ->> '$.version' AS version, payload_json ->> '$.milestoneIds' AS milestones
    FROM domain_events WHERE kind = 'release.shipped' AND subject = ?`).all(id);
}

test('"Not yet" with a note is kept and announced; a later go forgets it, passes the gate, publishes once and ships atomically with both subscriptions', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const published: string[] = [];
  const triggers = new TriggerEngine({ conn, workflows: () => [workflow('research')], playbooks: openRuns(conn, 2_000_000) });
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at)
    VALUES ('t', 'research', 'Review', 'release_shipped', 1, 1)`);
  const { root, repo, cleanup } = tempRepo();
  repos.push({ cleanup });
  commit(repo, { 'packages/web/src/screens/Home.ts': 'export const version = 1;' }, 'release');
  const blobs = new BlobStore(join(root, 'blobs'));
  const { architecture, routes } = scheduledAudit(conn, root, repo, blobs, 'release_shipped');
  const runner = new ReleaseRunner({ conn, blobs, listeners: routes, now: testClock().now, adapters: {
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

  expect(shipped(conn, releaseId)).toEqual([]);
  runner.decide('m1', 'go');
  conn.db.exec(`CREATE TEMP TRIGGER reject_close BEFORE UPDATE OF ended_at ON runs
    WHEN NEW.state = 'completed' AND (SELECT count(*) FROM event_deliveries) = 2
    BEGIN SELECT RAISE(ABORT, 'close failed'); END`);
  await expect(runner.run(releaseId)).rejects.toThrow('close failed');
  expect(shipped(conn, releaseId)).toEqual([]);
  expect(conn.prepare('SELECT DISTINCT state, release_id FROM slices').all()).toEqual([{ state: 'completed', release_id: releaseId }]);
  expect(conn.prepare('SELECT state FROM releases').get()).toEqual({ state: 'running' });
  expect(conn.prepare('SELECT ended_at FROM runs WHERE release_id = ?').get(releaseId)).toEqual({ ended_at: null });
  conn.db.exec('DROP TRIGGER reject_close');
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(notYet()).toEqual({ state: 'released', notYet: null, note: null });
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(published).toEqual(['m1:1']);
  expect(shipped(conn, releaseId)).toEqual([{ subject: releaseId, version: 'v1.0.0', milestones: '["m1"]' }]);
  expect(conn.prepare('SELECT listener, destination, config_revision AS configRevision FROM event_deliveries ORDER BY listener').all())
    .toEqual([{ listener: 'audit:release_shipped', destination: 'architecture', configRevision: 12 }, {
      listener: 'trigger:release_shipped', destination: 't', configRevision: triggers.revision('t', 'release_shipped'),
    }]);
  await dispatchPending(conn, blobs, routes);
  expect(conn.prepare("SELECT state FROM event_deliveries WHERE listener LIKE '%:release_shipped'").all())
    .toEqual([{ state: 'delivered' }, { state: 'delivered' }]);
  expect(conn.prepare("SELECT id FROM runs WHERE trigger_id = 't'").all()).toHaveLength(1);
  expect((await architecture.analyze()).review?.depth).toBe('deep');
  expect(conn.prepare("SELECT subject FROM domain_events WHERE kind = 'architecture.audit_ready'").all()).toHaveLength(1);
  triggers.close();
  await architecture.close();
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
  await runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(verifies).toBe(4);
  await runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  expect(verifies).toBe(5);
});

test('a retry that takes the main branch afresh runs verify again before it publishes', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const ran: string[] = [];
  let publishes = 0;
  const runner = new ReleaseRunner({ conn, now: testClock().now, adapters: {
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => (ran.push('verify'), Promise.resolve()),
    publish: { publish: ({ version }) => (ran.push('publish'), (publishes += 1) === 1 ? Promise.reject(new Error('build broke')) : Promise.resolve({ version, commitId: null })) },
  } });
  runner.start(releaseId, workflow('release', {}, { publish: { max_retries: 0 } }));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  runner.decide(releaseId, 'go');
  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(shipped(conn, releaseId)).toEqual([]);

  await runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(ran).toEqual(['verify', 'publish', 'verify', 'publish']);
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
    target: 'local-registry, through the relay-docker sidecar',
    publisher: (jobs: string[]) => {
      const repo = tempRepo();
      repos.push(repo);
      return registryPublisher(sidecar((input) => (input.op === 'start' && input.phase === 'build' ? jobs.push(input.idempotencyKey) : 0)).jobs,
        { repoDir: repo.repo, mainBranch: 'main' }, TARGET, 1);
    },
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

const TARGET = { registry: 'localhost:5000', image: 'relay' };
type JobInput = HostInput<'host.release.job'>;

/**
 * A fake `relay-docker`: each started job runs for one poll, then ends as `outcome(phase, starts)` says (succeeded by
 * default; `hang` never ends). Every call is kept in `calls`; `seen` is told each one as it comes.
 */
function sidecar(
  seen: (input: JobInput) => unknown = () => undefined,
  outcome: (phase: ReleaseJobOutput['phase'], starts: number, image: string) => ReleaseJobOutput['status'] | 'hang' = () => 'succeeded',
) {
  const calls: JobInput[] = [];
  const jobs = new Map<string, { phase: ReleaseJobOutput['phase']; image: string; polls: number; end: ReleaseJobOutput['status'] | 'hang' }>();
  const starts = { build: 0, verify: 0, push: 0 };
  const view = (jobId: string, status: ReleaseJobOutput['status']): ReleaseJobOutput => ({
    jobId, phase: jobs.get(jobId)!.phase, status, image: 'relay', digest: jobs.get(jobId)!.phase === 'push' ? `sha256:${jobs.get(jobId)!.image}` : null, outputTail: '',
    error: status === 'failed' ? 'docker said no' : null, durationMs: null,
  });
  const run: ReleaseJobs = (input) => {
    calls.push(input);
    seen(input);
    if (input.op === 'start') {
      starts[input.phase] += 1;
      const jobId = `${input.phase}:${input.imageId ?? 'primary'}:${input.commitId}:${starts[input.phase]}`;
      const image = input.imageId ?? 'primary';
      jobs.set(jobId, { phase: input.phase, image, polls: 0, end: outcome(input.phase, starts[input.phase], image) });
      return Promise.resolve(view(jobId, 'running'));
    }
    const job = jobs.get(input.jobId)!;
    if (input.op === 'cancel') return Promise.resolve(view(input.jobId, 'cancelled'));
    job.polls += 1;
    return Promise.resolve(view(input.jobId, job.end === 'hang' ? 'running' : job.end));
  };
  return { jobs: run, calls };
}

/** A repository on `main` with a bare `origin` it has pushed `main` to. */
function repoWithRemote(): { repo: string; remote: string } {
  const repo = tempRepo();
  repos.push(repo);
  const remote = join(repo.root, 'remote.git');
  sh(repo.root, 'init', '--quiet', '--bare', '-b', 'main', remote);
  sh(repo.repo, 'remote', 'add', 'origin', remote);
  sh(repo.repo, 'push', '--quiet', 'origin', 'main');
  return { repo: repo.repo, remote };
}

const request = (overrides: Partial<Parameters<typeof gitTagAndPush>[1]> = {}) =>
  ({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: 'Engine', signal: new AbortController().signal, ...overrides });

test('a registry release builds, then tags and pushes main and the tag, then pushes the image, beating its heartbeat on each poll', async () => {
  const { repo, remote } = repoWithRemote();
  const pinned = sh(repo, 'rev-parse', 'main');
  const ahead = commit(repo, { 'later.txt': 'after the pin\n' });
  const { jobs, calls } = sidecar();
  const phases: PublishPhase[] = [];
  let beats = 0;
  const published = await registryPublisher(jobs, { repoDir: repo, mainBranch: 'main' }, TARGET, 1).publish({
    ...request(), commitId: pinned, heartbeat: () => (beats += 1), onPhase: (phase) => phases.push(phase),
  });

  expect(phases).toEqual(['build', 'build', 'git', 'push', 'push']);
  expect(calls.map((call) => (call.op === 'start' ? `start:${call.phase}:${call.commitId === pinned}` : call.op))).toEqual(['start:build:true', 'poll', 'start:push:true', 'poll']);
  expect(calls[0]).toMatchObject({ idempotencyKey: 'm1:1', registry: TARGET.registry, image: 'relay', version: 'v1.0.0' });
  expect(beats).toBe(2);
  expect(published).toEqual({ version: 'v1.0.0', commitId: pinned });
  // The tag names the pinned commit and carries the release's key; main and the tag are both on the remote.
  expect(sh(repo, 'rev-parse', 'v1.0.0^{commit}')).toBe(pinned);
  expect(sh(repo, 'for-each-ref', '--format=%(contents)', 'refs/tags/v1.0.0')).toContain('Relay-Release: m1:1');
  expect(sh(remote, 'rev-parse', 'refs/heads/main')).toBe(ahead);
  expect(sh(remote, 'rev-parse', 'refs/tags/v1.0.0')).toBe(sh(repo, 'rev-parse', 'refs/tags/v1.0.0'));
});

test('a failed image build leaves git untouched; a crash in the git or push phase resumes without re-tagging', async () => {
  const { repo, remote } = repoWithRemote();
  const project = { repoDir: repo, mainBranch: 'main' };
  const commitId = sh(repo, 'rev-parse', 'main');

  const broken = sidecar(undefined, (phase) => (phase === 'build' ? 'failed' : 'succeeded'));
  const phases: PublishPhase[] = [];
  await expect(registryPublisher(broken.jobs, project, TARGET, 1).publish({ ...request(), commitId, onPhase: (phase) => phases.push(phase) }))
    .rejects.toThrow('The image couldn’t be published: docker said no.');
  expect(phases).toEqual(['build', 'build']);
  expect(sh(repo, 'tag', '--list')).toBe('');
  expect(sh(remote, 'tag', '--list')).toBe('');

  // The image push fails once, after the tag was made and pushed: the retry keeps the very same tag object.
  const flaky = sidecar(undefined, (phase, starts) => (phase === 'push' && starts === 1 ? 'failed' : 'succeeded'));
  const publisher = registryPublisher(flaky.jobs, project, TARGET, 1);
  await expect(publisher.publish({ ...request(), commitId })).rejects.toThrow('The image couldn’t be published');
  const tag = sh(repo, 'rev-parse', 'refs/tags/v1.0.0');
  expect(sh(remote, 'rev-parse', 'refs/tags/v1.0.0')).toBe(tag);
  commit(repo, { 'more.txt': 'main moved\n' });
  expect(await publisher.publish({ ...request(), commitId })).toEqual({ version: 'v1.0.0', commitId });
  expect(sh(repo, 'rev-parse', 'refs/tags/v1.0.0')).toBe(tag);
  expect(sh(repo, 'tag', '--list')).toBe('v1.0.0');
  expect(flaky.calls.filter((call) => call.op === 'start').map((call) => call.op === 'start' && call.phase)).toEqual(['build', 'push', 'build', 'push']);

  // The local tag lost after it was pushed (a crash mid-phase 2 on another checkout): fetched back and kept, never re-made.
  sh(repo, 'tag', '--delete', 'v1.0.0');
  expect(await gitTagAndPush(project, { ...request(), commitId })).toBe(commitId);
  expect(sh(repo, 'rev-parse', 'refs/tags/v1.0.0')).toBe(tag);

  // Crash right after creating the local annotated tag, before pushing to remote: retry pushes the existing tag untouched.
  sh(remote, 'update-ref', '-d', 'refs/tags/v1.0.0');
  expect(await gitTagAndPush(project, { ...request(), commitId })).toBe(commitId);
  expect(sh(repo, 'rev-parse', 'refs/tags/v1.0.0')).toBe(tag);
  expect(sh(remote, 'rev-parse', 'refs/tags/v1.0.0')).toBe(tag);
});

test('a tag publish pins its commit, pushes main and the tag, and refuses a foreign or lightweight tag', async () => {
  const { repo, remote } = repoWithRemote();
  const project = { repoDir: repo, mainBranch: 'main' };
  const pinned = sh(repo, 'rev-parse', 'main');
  const head = commit(repo, { 'next.txt': 'next\n' });
  const phases: PublishPhase[] = [];
  expect(await gitTagPublisher(project).publish({ ...request(), commitId: pinned, onPhase: (phase) => phases.push(phase) }))
    .toEqual({ version: 'v1.0.0', commitId: pinned });
  expect(phases).toEqual(['git']);
  expect(sh(remote, 'rev-parse', 'refs/heads/main')).toBe(head);
  expect(sh(remote, 'rev-parse', 'v1.0.0^{commit}')).toBe(pinned);

  // Someone else's v1.1.0 is on the remote only: it is fetched, read and refused, and nothing is pushed over it.
  const other = join(repo, '..', 'other');
  sh(join(repo, '..'), 'clone', '--quiet', remote, other);
  sh(other, '-c', 'user.name=Other', '-c', 'user.email=o@x.invalid', 'tag', '--annotate', 'v1.1.0', '--message', 'Theirs');
  sh(other, 'push', '--quiet', 'origin', 'v1.1.0');
  const theirs = sh(remote, 'rev-parse', 'refs/tags/v1.1.0');
  await expect(gitTagPublisher(project).publish({ ...request({ idempotencyKey: 'm2:1', version: 'v1.1.0' }) }))
    .rejects.toThrow("Tag v1.1.0 already exists and is not this release's");
  expect(sh(remote, 'rev-parse', 'refs/tags/v1.1.0')).toBe(theirs);

  // A local tag of ours whose remote twin is a different tag object is refused rather than overwritten.
  sh(repo, 'tag', '--annotate', 'v1.2.0', pinned, '--message', 'Ours\n\nRelay-Release: m3:1');
  sh(other, '-c', 'user.name=Other', '-c', 'user.email=o@x.invalid', 'tag', '--annotate', 'v1.2.0', '--message', 'Theirs too');
  sh(other, 'push', '--quiet', 'origin', 'v1.2.0');
  await expect(gitTagPublisher(project).publish({ ...request({ idempotencyKey: 'm3:1', version: 'v1.2.0' }) }))
    .rejects.toThrow("Tag v1.2.0 on origin is not this release's");

  // A lightweight tag pointing to a commit whose message mentions the trailer is still not an annotated release tag.
  sh(repo, 'commit', '--allow-empty', '-m', 'Spoofed\n\nRelay-Release: m4:1');
  sh(repo, 'tag', 'v1.3.0');
  await expect(gitTagPublisher(project).publish({ ...request({ idempotencyKey: 'm4:1', version: 'v1.3.0' }) }))
    .rejects.toThrow("Tag v1.3.0 already exists and is not this release's");
});

test('aborting a registry publish cancels its sidecar job, and an already-aborted signal starts none', async () => {
  const { repo } = repoWithRemote();
  const { jobs, calls } = sidecar(undefined, () => 'hang');
  const controller = new AbortController();
  let beats = 0;
  const publishing = registryPublisher(jobs, { repoDir: repo, mainBranch: 'main' }, TARGET, 1).publish({
    ...request(), signal: controller.signal, heartbeat: () => ((beats += 1) === 3 ? controller.abort(new Error('reaped')) : undefined),
  });
  await expect(publishing).rejects.toThrow('reaped');
  expect(calls.at(-1)).toEqual({ op: 'cancel', jobId: `build:primary:${sh(repo, 'rev-parse', 'main')}:1` });
  expect(sh(repo, 'tag', '--list')).toBe('');

  const aborted = new AbortController();
  aborted.abort(new Error('already stopped'));
  const before = calls.length;
  await expect(registryPublisher(jobs, { repoDir: repo, mainBranch: 'main' }, TARGET, 1).publish({ ...request(), signal: aborted.signal }))
    .rejects.toThrow('already stopped');
  expect(calls).toHaveLength(before);
});

/** Milestone `m1` complete, its release opened and run to its gate on a stub publish. */
async function atGate(): Promise<{ conn: ReturnType<typeof testProject>; releaseId: string; runner: ReleaseRunner }> {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const runner = new ReleaseRunner({ conn, now: testClock().now, adapters: {
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => Promise.resolve(),
    publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
  } });
  runner.start(releaseId, workflow('release'));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  return { conn, releaseId, runner };
}

test('dismissing an open release ends its run and deletes it, keeping its runs and slices; one being published or none is refused', async () => {
  const { conn, releaseId, runner } = await atGate();
  const changes: unknown[] = [];
  conn.onChange((change) => changes.push(change));
  const runId = (conn.prepare('SELECT id FROM runs WHERE release_id = ?').get(releaseId) as { id: string }).id;

  runner.decide('m1', 'dismiss');
  expect(conn.prepare('SELECT count(*) AS n FROM releases').get()).toEqual({ n: 0 });
  expect(conn.prepare('SELECT state, release_id AS releaseId, ended_at IS NOT NULL AS ended FROM runs WHERE id = ?').get(runId))
    .toEqual({ state: 'stopped', releaseId: null, ended: 1 });
  expect(conn.prepare('SELECT id, state FROM slices ORDER BY id').all()).toEqual([{ id: 's1', state: 'completed' }, { id: 's2', state: 'completed' }]);
  expect(changes).toContainEqual({ table: 'releases', entityId: releaseId });
  expect(() => runner.decide('m1', 'dismiss')).toThrow('m1 has no open release to dismiss');

  const busy = await atGate();
  busy.conn.prepare("UPDATE releases SET state = 'running'").run();
  expect(() => busy.runner.decide('m1', 'dismiss')).toThrow('is being published and cannot be dismissed now');
  expect(busy.conn.prepare('SELECT count(*) AS n FROM releases').get()).toEqual({ n: 1 });
});

test('a restart demotes open running or awaiting_gate releases with no open run to pending, clears stale publishPhase, and leaves the rest', () => {
  const conn = testProject();
  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m2', 'Two', 2, 1, 1), ('m3', 'Three', 3, 1, 1), ('m4', 'Four', 4, 1, 1);
    INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, data_json, created_at, updated_at) VALUES
      ('r1', 'm1', 'm1:1', 'One', 'tag', 'running', '{"publishPhase":"build","notYet":true}', 1, 1),
      ('r2', 'm2', 'm2:1', 'Two', 'tag', 'awaiting_gate', '{}', 1, 1),
      ('r3', 'm3', 'm3:1', 'Three', 'tag', 'awaiting_gate', '{"publishPhase":"git"}', 1, 1),
      ('r4', 'm4', 'm4:1', 'Four', 'tag', 'held', '{"publishPhase":"push"}', 1, 1);
    INSERT INTO runs (id, objective, pipeline_json, state, release_id, created_at, updated_at, ended_at) VALUES
      ('u1', 'Release', '{}', 'stopped', 'r1', 1, 1, 2), ('u3', 'Release', '{}', 'active', 'r3', 1, 1, NULL);`);
  const changes: unknown[] = [];
  conn.onChange((change) => changes.push(change));
  reconcileAfterRestart(conn, 50);
  expect(conn.prepare("SELECT id, state, data_json ->> '$.publishPhase' AS phase, data_json ->> '$.notYet' AS notYet FROM releases ORDER BY id").all()).toEqual([
    { id: 'r1', state: 'pending', phase: null, notYet: 1 },
    { id: 'r2', state: 'pending', phase: null, notYet: null },
    { id: 'r3', state: 'awaiting_gate', phase: 'git', notYet: null },
    { id: 'r4', state: 'held', phase: 'push', notYet: null },
  ]);
  expect(changes).toEqual(expect.arrayContaining([{ table: 'releases', entityId: 'r1' }, { table: 'releases', entityId: 'r2' }]));
});

/** Milestone `m1`'s release `r1`, pinned to a tag recipe on commit `c1`, in `state` with `phase` as its publish phase. */
function pinnedRelease(state: string, phase: PublishPhase | null): ReturnType<typeof testProject> {
  const conn = milestone('completed');
  conn.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, commit_id, data_json, created_at, updated_at)
    VALUES ('r1', 'm1', 'm1:1', 'Engine', ?, ?, 'c1', ?, 1, 1)`).run(JSON.stringify({ kind: 'tag' }), state, phase === null ? null : JSON.stringify({ publishPhase: phase }));
  return conn;
}

const pinOf = (conn: ReturnType<typeof testProject>): unknown => conn.prepare("SELECT target, commit_id AS commitId FROM releases WHERE id = 'r1'").get();

test('binding the deployment refreshes an open release before its publish reaches git, and none that is publishing, in git or in push', async () => {
  const saved = JSON.stringify({ integrationKey: 'relay', mode: 'command', command: 'make ship' });
  const save = (conn: ReturnType<typeof testProject>): Promise<unknown> =>
    settingsHandlers(conn, undefined)['integrations.bindings']({ op: 'save', binding: { area: 'deployment', integrationKey: 'relay', mode: 'command', command: 'make ship' } });

  const waiting = pinnedRelease('awaiting_gate', null);
  await save(waiting);
  expect(pinOf(waiting)).toEqual({ target: saved, commitId: 'c1' });

  const failedBuild = pinnedRelease('held', 'build');
  await save(failedBuild);
  expect(pinOf(failedBuild)).toEqual({ target: saved, commitId: 'c1' });

  for (const [state, phase] of [['held', 'git'], ['held', 'push'], ['running', 'build'], ['running', null]] as const) {
    const frozen = pinnedRelease(state, phase);
    await save(frozen);
    expect(pinOf(frozen), `${state} at ${String(phase)}`).toEqual({ target: JSON.stringify({ kind: 'tag' }), commitId: 'c1' });
  }
});

const idleAdapters = (): ReleaseAdapters => ({
  notes: () => Promise.resolve({ notes: '', version: 'v1.0.0' }), check: () => Promise.resolve(), publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
});

test('the owner\'s go keeps the recipe and commit the gate was passed on; retry lets it pin both afresh unless git or the registry was reached', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const runner = new ReleaseRunner({ conn, now: testClock().now, adapters: idleAdapters() });
  runner.start(releaseId, workflow('release'));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  conn.prepare("UPDATE releases SET target = ?, commit_id = 'c1' WHERE id = ?").run(JSON.stringify({ kind: 'tag' }), releaseId);
  runner.decide('m1', 'go');
  expect(conn.prepare('SELECT state, target, commit_id AS commitId FROM releases').get()).toEqual({ state: 'running', target: JSON.stringify({ kind: 'tag' }), commitId: 'c1' });

  for (const [phase, expected] of [['build', { target: 'none', commitId: null }], ['push', { target: JSON.stringify({ kind: 'tag' }), commitId: 'c1' }]] as const) {
    const held = pinnedRelease('held', phase);
    await new ReleaseRunner({ conn: held, now: testClock().now, adapters: idleAdapters() }).retry('r1');
    expect(pinOf(held), `retry at ${phase}`).toEqual(expected);
  }
});

/** Slices `a1` (milestone `m1`, with `a2` still active) and `b1` (milestone `m2`) completed, `manual` policy by default. */
function trains(): ReturnType<typeof testProject> {
  const conn = testProject();
  conn.db.exec(`INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('m2', 'Second', 2, 1, 1)`);
  addSlice(conn, 'a1', 'completed');
  addSlice(conn, 'a2', 'active');
  conn.prepare("INSERT INTO slices (id, milestone_id, title, position, state, created_at, updated_at) VALUES ('b1', 'm2', 'B1', 9, 'completed', 1, 1)").run();
  return conn;
}
const pinned = (conn: ReturnType<typeof testProject>): unknown => conn.prepare('SELECT id, state, release_id AS releaseId FROM slices ORDER BY id').all();
const trainRunner = (conn: ReturnType<typeof testProject>): ReleaseRunner => new ReleaseRunner({
  conn, now: testClock().now, adapters: {
    notes: () => Promise.resolve({ notes: 'LLM notes', version: 'v1.0.0' }),
    check: () => Promise.resolve(),
    publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
  },
});

test('manual policy makes no release on its own; a cut train pins only the slices ready now, across milestones, and publishing releases them and the milestone they finish', async () => {
  const conn = trains();
  const store = new ReleaseStore(conn);
  expect(conn.transaction(() => store.sync('a1', 'git-tag', 1))).toBeNull();
  expect(conn.transaction(() => new ReleaseStore(conn).cutTrain('git-tag', 'Train', 1))).not.toBeNull();
  const releaseId = (conn.prepare('SELECT id FROM releases').get() as { id: string }).id;
  expect(conn.prepare('SELECT milestone_id AS m FROM releases').get()).toEqual({ m: null });
  expect(pinned(conn)).toEqual([{ id: 'a1', state: 'completed', releaseId }, { id: 'a2', state: 'active', releaseId: null }, { id: 'b1', state: 'completed', releaseId }]);

  // A slice completing after the cut rides the next train; while a release is open, neither cutTrain nor sync opens a second.
  conn.prepare("UPDATE slices SET state = 'completed' WHERE id = 'a2'").run();
  expect(conn.transaction(() => store.cutTrain('git-tag', 'Next', 2))).toBeNull();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  expect(conn.transaction(() => store.sync('a2', 'git-tag', 2))).toBeNull();
  expect(conn.transaction(() => store.sync('b1', 'git-tag', 2))).toBeNull();
  conn.prepare("UPDATE project_settings SET release_policy = 'manual' WHERE id = 1").run();

  const runner = trainRunner(conn);
  runner.start(releaseId, workflow('release'));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  runner.decide(releaseId, 'go');
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(pinned(conn)).toEqual([{ id: 'a1', state: 'released', releaseId }, { id: 'a2', state: 'completed', releaseId: null }, { id: 'b1', state: 'released', releaseId }]);
  expect(shipped(conn, releaseId)).toMatchObject([{ milestones: '["m2"]' }]);
  const nextId = conn.transaction(() => store.cutTrain('git-tag', 'Next', 3));
  expect(nextId).not.toBeNull(); // a2 is still ready
  expect(conn.transaction(() => new ReleaseStore(conn).cutTrain('git-tag', 'Again', 3))).toBeNull();
});

test('a retry re-entering build or verify never moves the publish phase back from git or push', () => {
  const conn = trains();
  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.cutTrain('git-tag', 'Train', 1)) as string;
  const phase = (): unknown => store.load(releaseId)?.publishPhase;
  const set = (value: string | null): void => conn.transaction(() => store.setPhase(releaseId, value, 2));
  // [phase entered, phase recorded afterwards]
  for (const [entered, recorded] of [['build', 'build'], ['verify', 'verify'], ['git', 'git'], ['build', 'git'], ['verify', 'git'], ['push', 'push'], ['build', 'push'], ['verify', 'push'], ['git', 'push']] as const) {
    set(entered);
    expect(phase()).toBe(recorded);
  }
  // The detail follows what is happening now, even where the phase is frozen, and is cleared with a phase-only update.
  const detail = (): unknown => conn.prepare("SELECT data_json ->> '$.publishDetail' AS detail FROM releases").get();
  conn.transaction(() => store.setPhase(releaseId, 'build', 3, 'Building App (1 of 1)…'));
  expect([phase(), detail()]).toEqual(['push', { detail: 'Building App (1 of 1)…' }]);
  set('push');
  expect(detail()).toEqual({ detail: null });
  conn.transaction(() => store.setPhase(releaseId, 'push', 3, 'Pushing App (1 of 1)…'));
  set(null);
  expect([phase(), detail()]).toEqual([null, { detail: null }]);
});

test('aborting before git unpins the slices; at git or push abort and dismiss are refused, and the owner\'s edited notes outlive the notes step', async () => {
  const conn = trains();
  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.cutTrain('git-tag', 'Train', 1)) as string;
  const runner = trainRunner(conn);
  runner.start(releaseId, workflow('release'));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  expect(conn.prepare('SELECT notes FROM releases').get()).toEqual({ notes: 'LLM notes' });

  runner.editNotes(releaseId, 'My notes');
  expect(conn.prepare("SELECT notes, data_json ->> '$.notesSource' AS source FROM releases").get()).toEqual({ notes: 'My notes', source: 'owner' });
  conn.transaction(() => store.setState(releaseId, 'awaiting_gate', 5, { notes: 'LLM again' }));
  expect(store.load(releaseId)).toMatchObject({ notes: 'My notes', notesSource: 'owner' });

  for (const phase of ['git', 'push'] as const) {
    conn.transaction(() => store.setPhase(releaseId, phase, 6));
    conn.transaction(() => store.setState(releaseId, 'held', 6));
    expect(() => runner.abortRelease(releaseId)).toThrow('cannot be aborted');
    expect(() => runner.decide(releaseId, 'dismiss')).toThrow('cannot be dismissed');
    expect(() => runner.editNotes(releaseId, 'Too late')).toThrow('cannot have its notes edited');
  }
  conn.transaction(() => store.setPhase(releaseId, null, 7));
  conn.transaction(() => store.setState(releaseId, 'awaiting_gate', 7));

  expect(runner.abortRelease(releaseId)).toBe(releaseId);
  expect(conn.prepare('SELECT count(*) AS n FROM releases').get()).toEqual({ n: 0 });
  expect(pinned(conn)).toEqual([{ id: 'a1', state: 'completed', releaseId: null }, { id: 'a2', state: 'active', releaseId: null }, { id: 'b1', state: 'completed', releaseId: null }]);
  expect(() => runner.abortRelease(releaseId)).toThrow('has no open release to abort');
});

test('aborting a running release while a step is in flight settles Releases.advance cleanly without crashing or leaking rejections', async () => {
  const conn = trains();
  conn.prepare("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1").run();
  let stepStarted = (): void => undefined;
  const started = new Promise<void>((resolve) => (stepStarted = resolve));
  let rejectStep = (error: Error): void => void error;
  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release')], adapters: {
      notes: () => (stepStarted(), new Promise((_, reject) => (rejectStep = reject))),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
    },
  });
  const releaseId = releases.cutTrain('Train');
  if (releaseId === null) throw new Error('expected train');
  expect(releases.prepare(releaseId)).toBe(true);

  const advancing = releases.advance(releaseId, () => true);
  await started;
  expect(releases.abortRelease(releaseId)).toBe(releaseId);
  rejectStep(new Error('late adapter failure'));
  await expect(advancing).resolves.toBeUndefined();
  expect(conn.prepare('SELECT count(*) AS n FROM releases').get()).toEqual({ n: 0 });
  expect(pinned(conn)).toEqual([{ id: 'a1', state: 'completed', releaseId: null }, { id: 'a2', state: 'active', releaseId: null }, { id: 'b1', state: 'completed', releaseId: null }]);
});

test('ready-slice filtering excludes unmerged PRs and milestone-branch slices from cutTrain and sync', () => {
  const conn = testProject();
  conn.prepare("UPDATE project_settings SET target_branch = 'main', release_policy = 'auto_on_milestone' WHERE id = 1").run();
  addSlice(conn, 's1', 'completed');
  addSlice(conn, 's2', 'completed');
  addSlice(conn, 's3', 'completed');
  conn.prepare("UPDATE slices SET pr_state = 'open' WHERE id = 's1'").run();
  conn.prepare("UPDATE slices SET pr_state = 'closed' WHERE id = 's2'").run();
  conn.prepare("UPDATE slices SET landed_branch = 'milestone/m1' WHERE id = 's3'").run();
  const store = new ReleaseStore(conn);

  expect(conn.transaction(() => store.cutTrain('git-tag', 'None ready', 1))).toBeNull();
  expect(conn.transaction(() => store.sync('s3', 'git-tag', 1))).toBeNull();

  // A merged PR on target_branch and a legacy null-branch slice are ready; the others stay unpinned.
  addSlice(conn, 's4', 'completed');
  addSlice(conn, 's5', 'completed');
  conn.prepare("UPDATE slices SET pr_state = 'merged', landed_branch = 'main' WHERE id = 's4'").run();
  const releaseId = conn.transaction(() => store.cutTrain('git-tag', 'Ready only', 2));
  expect(releaseId).not.toBeNull();
  expect(pinned(conn)).toEqual([
    { id: 's1', state: 'completed', releaseId: null },
    { id: 's2', state: 'completed', releaseId: null },
    { id: 's3', state: 'completed', releaseId: null },
    { id: 's4', state: 'completed', releaseId },
    { id: 's5', state: 'completed', releaseId },
  ]);
});

test('a release with companion images ships through its gate: a failed verify holds it with git untouched, a partial push keeps the first digests and the retry resumes from the failed image', async () => {
  const { repo, remote } = repoWithRemote();
  const conn = milestone('completed');
  const clock = testClock();
  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const commitId = sh(repo, 'rev-parse', 'main');
  let failing: string | null = 'verify:updater';
  const side = sidecar(undefined, (phase, _starts, image) => (`${phase}:${image}` === failing ? 'failed' : 'succeeded'));
  const publisher = registryPublisher(side.jobs, { repoDir: repo, mainBranch: 'main' }, COMPANION_TARGET, 1);
  const runner = new ReleaseRunner({ conn, now: clock.now, adapters: {
    notes: () => Promise.resolve({ notes: 'Engine release', version: 'v1.0.0' }),
    check: () => Promise.resolve(),
    prepareGate: () => Promise.resolve({ target: COMPANION_DEPLOYMENT, headCommitId: commitId, changedFiles: () => Promise.resolve([]), probe: () => Promise.resolve([]) }),
    // What the live publish does around the publisher: hand it the release's plan and what it already pushed, and keep each image as it is pushed.
    publish: { publish: (request) => publisher.publish({
      ...request, commitId, publishPlan: store.publishPlan(releaseId), publishedImages: store.publishedImages(releaseId),
      onPhase: (phase) => conn.transaction(() => store.setPhase(releaseId, phase, clock.now())),
      onImagePublished: (image) => conn.transaction(() => store.recordPublishedImage(releaseId, image, clock.now())),
    }) },
  } });
  runner.start(releaseId, workflow('release', {}, { publish: { max_retries: 0 } }));
  expect(await runner.run(releaseId)).toEqual({ status: 'waiting' });
  expect(store.publishPlan(releaseId)?.items.map(({ id, included }) => [id, included])).toEqual([['primary', true], ['updater', true], ['signer', true], ['docs', false]]);
  const held = (): unknown => conn.prepare("SELECT state, data_json ->> '$.publishPhase' AS phase FROM releases").get();
  const started = (phase: string): string[] => side.calls.flatMap((call) => (call.op === 'start' && call.phase === phase ? [call.imageId ?? 'primary'] : []));

  // The updater's verify command fails: nothing is tagged or pushed, and nothing is recorded.
  runner.decide(releaseId, 'go');
  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(held()).toEqual({ state: 'held', phase: 'verify' });
  expect(sh(repo, 'tag', '--list')).toBe('');
  expect(started('push')).toEqual([]);
  expect(store.publishedImages(releaseId)).toEqual([]);

  // The signer's push fails after the primary and the updater were pushed: both digests are kept, the tag is made.
  failing = 'push:signer';
  await runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'held' });
  expect(held()).toEqual({ state: 'held', phase: 'push' });
  expect(store.publishedImages(releaseId).map(({ id, status, digest }) => [id, status, digest])).toEqual([['docs', 'skipped', null], ['primary', 'pushed', 'sha256:primary'], ['updater', 'pushed', 'sha256:updater']]);
  expect(sh(remote, 'rev-parse', 'v1.0.0^{commit}')).toBe(commitId);

  // The retry pushes the signer alone, verifies nothing again, and the release ships with every digest.
  failing = null;
  await runner.retry(releaseId);
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(started('push')).toEqual(['primary', 'updater', 'signer', 'signer']);
  expect(started('verify')).toEqual(['updater', 'updater']);
  expect(conn.prepare("SELECT state, data_json ->> '$.publishPhase' AS phase FROM releases").get()).toEqual({ state: 'released', phase: null });
  expect(store.publishedImages(releaseId).map(({ id, status, digest, verified }) => [id, status, digest, verified])).toEqual([
    ['docs', 'skipped', null, false], ['primary', 'pushed', 'sha256:primary', false], ['updater', 'pushed', 'sha256:updater', true], ['signer', 'pushed', 'sha256:signer', false],
  ]);
});

test('the owner\'s version is normalised, refused when unusable, kept over the notes step, and drops the image plan made for the old one', async () => {
  const repo = tempRepo();
  repos.push(repo);
  sh(repo.repo, 'tag', 'v0.9.0');
  const conn = trains();
  const releases = new Releases({
    conn, now: testClock().now, repoDir: () => repo.repo, workflows: () => [workflow('release')], adapters: {
      notes: () => Promise.resolve({ notes: 'Notes', version: 'v0.9.1', baseVersion: 'v0.9.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) },
    },
  });
  await expect(releases.freeVersion('1.0')).rejects.toThrow('not a semver version');
  await expect(releases.freeVersion('0.9.0')).rejects.toThrow('already taken');
  const releaseId = releases.cutTrain('Train', await releases.freeVersion('1.0.0')) as string;
  const row = (): unknown => conn.prepare("SELECT version, data_json ->> '$.baseVersion' AS base, data_json ->> '$.publishPlan' AS plan FROM releases").get();
  releases.prepare(releaseId);
  await expect(releases.setVersion(releaseId, 'v2.0.0')).rejects.toThrow('cannot have its version changed'); // running
  await releases.advance(releaseId, () => true);
  expect(row()).toEqual({ version: 'v1.0.0', base: 'v0.9.0', plan: null });

  conn.prepare("UPDATE releases SET data_json = json_set(data_json, '$.publishPlan', json('{}'))").run();
  await releases.setVersion(releaseId, 'v1.0.0');
  expect(row()).toMatchObject({ version: 'v1.0.0', plan: '{}' });
  await releases.setVersion(releaseId, '2.0.0');
  expect(row()).toMatchObject({ version: 'v2.0.0', plan: null });

  const store = new ReleaseStore(conn);
  for (const phase of ['git', 'push']) {
    conn.transaction(() => store.setPhase(releaseId, phase, 9));
    await expect(releases.setVersion(releaseId, '3.0.0')).rejects.toThrow('cannot have its version changed');
  }
});

test('a version already published by a command, or taken by another open release since it was checked, cannot be set', async () => {
  const repo = tempRepo();
  repos.push(repo);
  const conn = trains();
  const shipped: string[] = [];
  const release = workflow('release', {}, { publish: { step_name: 'ship' } }); // the step is known by its adapter, not its name
  const verify = release.steps.find((step) => step.step_name === 'verify')!;
  const steps = [...release.steps, { ...verify, step_name: 'post_release_verify' }];
  const releases = new Releases({
    conn, now: testClock().now, repoDir: () => repo.repo, workflows: () => [{ ...release, steps }], adapters: {
      notes: () => Promise.resolve({ notes: 'Notes', version: 'v0.1.0' }),
      check: ({ step }) => (step.step_name === 'post_release_verify' ? Promise.reject(new Error('smoke test failed')) : Promise.resolve()),
      publish: commandPublisher((_command, env) => (shipped.push(env.RELAY_RELEASE_VERSION as string), Promise.resolve({ exitCode: 0, output: '' })), 'ship'),
    },
  });
  const releaseId = releases.cutTrain('Train', 'v1.0.0') as string;
  releases.prepare(releaseId);
  await releases.advance(releaseId, () => true);

  conn.prepare("INSERT INTO releases (id, idempotency_key, title, target, state, version, created_at, updated_at) VALUES ('other', 'o:1', 'Other', 'none', 'held', '3.0.0', 1, 1)").run();
  expect(() => conn.transaction(() => new ReleaseStore(conn).setVersion(releaseId, 'v3.0.0', 9))).toThrow('v3.0.0 is already taken');

  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);
  const row = (): unknown => conn.prepare("SELECT state, version, data_json ->> '$.publishPhase' AS phase FROM releases WHERE id = ?").get(releaseId);
  expect([shipped, row()]).toEqual([['v1.0.0'], { state: 'held', version: 'v1.0.0', phase: null }]);
  await expect(releases.setVersion(releaseId, '2.0.0')).rejects.toThrow('cannot have its version changed');
  expect(row()).toMatchObject({ version: 'v1.0.0' });
});

test('standalone quick tasks ride a train: the preview lists exactly what the cut pins, they ship with no blank milestone and are a patch unless a feature', async () => {
  const conn = trains();
  const quick = (id: string, state: string, kind = 'bugfix', pr: string | null = null): void => {
    conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, state, pr_state, created_at, updated_at)
      VALUES (?, NULL, ?, 0, ?, ?, ?, 1, 1)`).run(id, id, kind, state, pr);
  };
  quick('q1', 'completed');
  quick('q2', 'completed', 'bugfix', 'open');
  quick('q3', 'active');
  const view = () => releasesSource(conn).load();
  const preview = view().train!;
  expect(preview.slices.map((slice) => [slice.sliceId, slice.milestoneId])).toEqual([['a1', 'm1'], ['b1', 'm2'], ['q1', null]]);
  expect(preview.milestones.map((milestone) => milestone.milestoneId)).toEqual(['m1', 'm2']);

  const store = new ReleaseStore(conn);
  const releaseId = conn.transaction(() => store.cutTrain('git-tag', 'Train', 1))!;
  expect(conn.prepare('SELECT id FROM slices WHERE release_id = ? ORDER BY id').all(releaseId)).toEqual(preview.slices.map((slice) => ({ id: slice.sliceId })));

  const runner = trainRunner(conn);
  runner.start(releaseId, workflow('release'));
  await runner.run(releaseId);
  runner.decide(releaseId, 'go');
  expect(await runner.run(releaseId)).toEqual({ status: 'done' });
  expect(shipped(conn, releaseId)).toMatchObject([{ milestones: '["m2"]' }]);
  expect(view().releases[0]).toMatchObject({ quickTasks: [{ sliceId: 'q1', state: 'released' }], milestones: [{ milestoneId: 'm1' }, { milestoneId: 'm2' }] });

  // Only quick tasks left: the cut still works and is a patch, until one of them is a feature.
  conn.prepare("UPDATE slices SET pr_state = 'merged' WHERE id = 'q2'").run();
  const next = conn.transaction(() => store.cutTrain('git-tag', 'Next', 2))!;
  const inputs = { tags: ['v1.0.0'], released: [] };
  const suggested = async () => (await suggestedVersions(conn, '.', next, undefined, inputs)).suggested;
  expect(await suggested()).toBe('patch');
  conn.prepare("UPDATE slices SET slice_kind = 'feature' WHERE id = 'q2'").run();
  expect(await suggested()).toBe('minor');
  runner.start(next, workflow('release'));
  await runner.run(next);
  runner.decide(next, 'go');
  expect(await runner.run(next)).toEqual({ status: 'done' });
  expect(shipped(conn, next)).toMatchObject([{ milestones: '[]' }]);
});
