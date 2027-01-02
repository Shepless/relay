import { afterEach, expect, test, describe } from 'vitest';
import type { ReleaseJobOutput, DeploymentTarget } from '@relay-v3/contract';
import { join } from 'node:path';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { commandPublisher, gitTagPublisher, reconcileAfterRestart, registryPublisher, ReleaseRunner, ReleaseStore, type ReleaseAdapters } from '../../src/index';
import { addSlice, testClock, testProject, workflow } from '../_helpers/pipeline';
import { BlobStore } from '@relay-v3/storage';
import { openRuns } from '../_helpers/assembled';
import { TriggerEngine } from '../../src/pipeline/triggers';
import type { HostInput } from '../../src/tools/preview';
import { COMPANION_DEPLOYMENT, COMPANION_TARGET, companionPlan } from '../_helpers/images';
import { gitTagAndPush, type PublishPhase, type ReleaseJobs } from '../../src/release/publish';
import type { RunCommand } from '../../src/git/github';
import type { Worktrees, Worktree } from '../../src/git/worktrees';
import type { PublishedImage } from '../../src/release/publish-plan';
import { writeFileSync } from 'node:fs';
import { liveAdapters } from '../../src/pipeline/adapters';
import { Releases } from '../../src/pipeline/releases';
import { ToolServer } from '../../src/tools/server';
import { DEPLOYMENT_HANDLERS, handlerFor, parsePinnedDeployment, ProjectIntegrationsStore, UnreadableTargetError, type DeploymentDeps } from '../../src/integrations/registry';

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

function shipped(conn: ReturnType<typeof testProject>, id: string) {
  return conn.prepare(`SELECT subject, payload_json ->> '$.version' AS version, payload_json ->> '$.milestoneIds' AS milestones
    FROM domain_events WHERE kind = 'release.shipped' AND subject = ?`).all(id);
}

test('"Not yet" with a note is kept and announced; a later go forgets it, passes the gate, publishes once and ships atomically with both subscriptions', async () => {
  const conn = milestone('completed');
  const releaseId = conn.transaction(() => new ReleaseStore(conn).sync('s2', 'git-tag', 1));
  if (releaseId === null) throw new Error('the milestone should be ready to release');
  const published: string[] = [];
  const triggers = new TriggerEngine({ conn, readBlob: () => '', workflows: () => [workflow('research')], playbooks: openRuns(conn, 2_000_000) });
  conn.db.exec(`INSERT INTO workflow_triggers (id, workflow_slug, objective, event_kind, created_at, updated_at)
    VALUES ('t', 'research', 'Review', 'release_shipped', 1, 1)`);
  const { root, repo, cleanup } = tempRepo();
  repos.push({ cleanup });
  commit(repo, { 'packages/web/src/screens/Home.ts': 'export const version = 1;' }, 'release');
  const blobs = new BlobStore(join(root, 'blobs'));
  const runner = new ReleaseRunner({ conn, blobs, now: testClock().now, adapters: {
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
    WHEN NEW.state = 'completed' AND (SELECT count(*) FROM event_deliveries) = 1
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
    .toEqual([{
      listener: 'trigger:release_shipped', destination: 't', configRevision: triggers.revision('t', 'release_shipped'),
    }]);
  triggers.close();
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

test.each([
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

/** Milestone `m1`'s release `r1`, pinned to a tag recipe on commit `c1`, in `state` with `phase` as its publish phase. */
function pinnedRelease(state: string, phase: PublishPhase | null): ReturnType<typeof testProject> {
  const conn = milestone('completed');
  conn.prepare(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, commit_id, data_json, created_at, updated_at)
    VALUES ('r1', 'm1', 'm1:1', 'Engine', ?, ?, 'c1', ?, 1, 1)`).run(JSON.stringify({ kind: 'tag' }), state, phase === null ? null : JSON.stringify({ publishPhase: phase }));
  return conn;
}

const pinOf = (conn: ReturnType<typeof testProject>): unknown => conn.prepare("SELECT target, commit_id AS commitId FROM releases WHERE id = 'r1'").get();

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

describe('publish', () => {
type Start = Extract<HostInput<'host.release.job'>, { op: 'start' }>;

/** A sidecar whose every job ends at once (succeeded unless `fails` says the started job fails), keeping each started job. */
function sidecar(fails: (job: Start) => boolean = () => false, outputTail = '', error: string | null = 'docker said no'): { jobs: ReleaseJobs; started: Start[] } {
  const started: Start[] = [];
  let current: Start | undefined;
  const jobs: ReleaseJobs = (input) => {
    if (input.op === 'start') started.push((current = input));
    return Promise.resolve({
      jobId: 'job', phase: current?.phase ?? 'build', status: current && fails(current) ? 'failed' : 'succeeded', image: 'relay',
      digest: `sha256:${current?.imageId ?? 'primary'}`, outputTail, error: current && fails(current) ? error : null, durationMs: null,
    });
  };
  return { jobs, started };
}

test('a registry build runs in a clean detached worktree of the pinned commit (even with runId omitted) that is removed after the build, even when the build fails', async () => {
  const repo = tempRepo();
  try {
    const real = testWorktrees(testProject(), repo.root, repo.repo);
    const events: string[] = [];
    const worktrees: Pick<Worktrees, 'createReplay' | 'remove'> = {
      createReplay: (runId, commitId, options) => {
        events.push(`replay:${String(runId)}:${commitId.length}:${String(options.install)}`);
        return real.createReplay(runId, commitId, options);
      },
      remove: (tree) => { events.push('removed'); return real.remove(tree); },
    };
    const { jobs, started } = sidecar();
    const project = { repoDir: repo.repo, mainBranch: 'main', worktrees };
    await registryPublisher(jobs, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal: new AbortController().signal });
    expect(started.map((job) => job.phase)).toEqual(['build', 'push']);
    expect(started[0]?.worktreePath).toBeTruthy();
    expect(started[0]?.worktreePath).not.toBe(repo.repo);
    expect(started[1]?.worktreePath).toBeUndefined();
    expect(events).toEqual(['replay:null:40:false', 'removed']);
    expect(real.countLive('build')).toBe(0);
    expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);

    events.length = 0;
    const failing: ReleaseJobs = () => Promise.reject(new Error('docker is down'));
    await expect(registryPublisher(failing, project, { registry: 'ghcr.io', image: 'team/app' }, 1).publish({
      idempotencyKey: 'm1:2', version: 'v1.0.1', notes: '', signal: new AbortController().signal,
    })).rejects.toThrow('docker is down');
    expect(events).toEqual(['replay:null:40:false', 'removed']);
    expect(real.countLive('build')).toBe(0);
    expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
  } finally {
    repo.cleanup();
  }
});

const step = (job: Start): string => `${job.phase}:${job.imageId ?? 'primary'}`;
const signal = new AbortController().signal;

test('a publish with companions builds all, verifies in the same clean checkout, then tags in git, then pushes each image and records its digest', async () => {
  const repo = tempRepo();
  try {
    const real = testWorktrees(testProject(), repo.root, repo.repo);
    const { jobs, started } = sidecar();
    const events: string[] = [];
    const recorded: PublishedImage[] = [];
    const wrapped: ReleaseJobs = (input) => { if (input.op === 'start') events.push(step(input)); return jobs(input); };
    await registryPublisher(wrapped, { repoDir: repo.repo, mainBranch: 'main', worktrees: real }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal, publishPlan: await companionPlan(),
      onPhase: (phase, detail) => events.push(`phase:${phase}${detail ? ` ${detail}` : ''}`), onImagePublished: (image) => recorded.push(image),
    });

    expect(events).toEqual([
      'phase:build',
      'phase:build Building Primary image (1 of 3)…', 'build:primary', 'phase:build Building Updater (2 of 3)…', 'build:updater', 'phase:build Building Signer (3 of 3)…', 'build:signer',
      'phase:verify Verifying Updater (1 of 1)…', 'verify:updater',
      'phase:git Tagging & pushing git…', 'phase:push',
      'phase:push Pushing Primary image (1 of 3)…', 'push:primary', 'phase:push Pushing Updater (2 of 3)…', 'push:updater', 'phase:push Pushing Signer (3 of 3)…', 'push:signer',
    ]);
    const [build, verify] = [started.find((job) => step(job) === 'build:updater'), started.find((job) => step(job) === 'verify:updater')];
    expect(build?.worktreePath).toBeTruthy();
    expect(verify?.worktreePath).toBe(build?.worktreePath);
    expect(verify?.verifyCommand).toBe('docker run --rm {{image}} --selftest');
    // The owner's command never meets registry credentials; every other job carries the connection.
    expect(started.filter((job) => 'connectionId' in job).map(step)).toEqual(['build:primary', 'build:updater', 'build:signer', 'push:primary', 'push:updater', 'push:signer']);
    // A fixed-tag image is not built from the release's version and pushes only its tag.
    const signer = started.filter((job) => job.imageId === 'signer');
    expect(signer.every((job) => job.includeVersionArg === false && job.tags?.join() === '46.2.3' && job.image === 'acme/signer')).toBe(true);
    expect(started.filter((job) => job.imageId !== 'signer').some((job) => 'includeVersionArg' in job)).toBe(false);
    expect(recorded.map(({ id, status, tags, digest, verified }) => [id, status, tags.join(), digest, verified])).toEqual([
      ['docs', 'skipped', 'v1.0.0,latest', null, false],
      ['primary', 'pushed', 'v1.0.0,latest', 'sha256:primary', false],
      ['updater', 'pushed', 'v1.0.0,latest', 'sha256:updater', true],
      ['signer', 'pushed', '46.2.3', 'sha256:signer', false],
    ]);
  } finally {
    repo.cleanup();
  }
});

test('a recipe with companions but no plan (the plan is dropped when the recipe is edited) is refused rather than published as its primary image alone', async () => {
  const repo = tempRepo();
  try {
    const { jobs, started } = sidecar();
    await expect(registryPublisher(jobs, { repoDir: repo.repo, mainBranch: 'main' }, COMPANION_TARGET, 1).publish({
      idempotencyKey: 'm1:1', version: 'v1.0.0', notes: '', signal,
    })).rejects.toThrow('probe the registry again');
    expect(started).toEqual([]);
    expect(sh(repo.repo, 'tag', '--list')).toBe('');
  } finally {
    repo.cleanup();
  }
});

/** A `gh` with no releases until one is created, failing its first create; keeps every call. */
function fakeGh(): { run: RunCommand; calls: string[] } {
  const calls: string[] = [];
  let creates = 0;
  let released = false;
  const run: RunCommand = (command, args, _cwd, input) => {
    calls.push([command, ...args, ...(input === undefined ? [] : [`<${input}`])].join(' '));
    if (args[1] === 'view') return Promise.resolve(released ? { ok: true, stdout: '' } : { ok: false, reason: 'release not found' });
    released = ++creates > 1;
    return Promise.resolve(released ? { ok: true, stdout: '' } : { ok: false, reason: 'HTTP 502' });
  };
  return { run, calls };
}

test.each(['tag', 'registry'] as const)('a %s publish asking for a GitHub Release makes it after the tag, fails when gh does, and a retry creates it only once', async (kind) => {
  const repo = tempRepo();
  try {
    const project = { repoDir: repo.repo, mainBranch: 'main' };
    const { run, calls } = fakeGh();
    const { jobs, started } = sidecar();
    const publisher = kind === 'tag' ? gitTagPublisher(project, true, run)
      : registryPublisher(jobs, project, { registry: 'ghcr.io', image: 'team/app', githubRelease: true }, 1, run);
    const publish = () => publisher.publish({ idempotencyKey: 'm1:1', version: 'v1.0.0', notes: 'Fixes', signal });

    await expect(publish()).rejects.toThrow('its GitHub Release could not be created\n\nTechnical details:\nHTTP 502');
    expect(sh(repo.repo, 'tag', '--list')).toBe('v1.0.0');
    expect(started.some((job) => job.phase === 'push')).toBe(false);
    await publish();
    await publish();

    const view = 'gh release view v1.0.0';
    const create = 'gh release create v1.0.0 --verify-tag --title v1.0.0 --notes-file - <Fixes';
    expect(calls).toEqual([view, create, view, create, view]);
  } finally {
    repo.cleanup();
  }
});
});

describe('deployment', () => {
const IMAGE = { registry: 'localhost:5000', image: 'shepless/relay', dockerfile: 'deploy/Dockerfile', context: '.' };

const LOCAL: DeploymentTarget = { integrationKey: 'local-docker', ...IMAGE };

const NONE: DeploymentTarget = { integrationKey: 'relay', mode: 'none' };

test('a release pinned with an incomplete or corrupted target is refused, never read as handled externally', () => {
  expect(() => parsePinnedDeployment('{"integrationKey":"docker-registry","registry":"ghcr.io","image":"team/app"}')).toThrow(UnreadableTargetError);
  expect(() => parsePinnedDeployment('{"kind":')).toThrow(UnreadableTargetError);
});

/** Worktrees whose clean detached checkouts are a temp folder, logging each made at which commit and each removed. */
function replayWorktrees(events: string[], path: string): DeploymentDeps['worktrees'] {
  return {
    project: { repoDir: '/unused', mainBranch: 'main', worktreeRoot: '/unused' }, mainHead: () => Promise.resolve('head'),
    createReplay: (runId, commitId, { install }) => { events.push(`replay:${String(runId)}:${commitId}:${String(install)}`); return Promise.resolve({ path } as Worktree); },
    remove: () => { events.push('removed'); return Promise.resolve(); },
  };
}

test('a registry release with no relay-docker to build it fails with that reason, and a tag or command pins its commit among the relay modes', async () => {
  const deps: DeploymentDeps = { worktrees: replayWorktrees([], '/unused') };
  await expect(DEPLOYMENT_HANDLERS['local-docker'].publisher(deps, LOCAL as never).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal,
  })).rejects.toThrow('cannot reach');
  expect(['none', 'tag', 'command'].map((mode) => DEPLOYMENT_HANDLERS.relay.pinsCommit({ integrationKey: 'relay', mode, command: 'x' } as never))).toEqual([false, true, true]);
  expect([DEPLOYMENT_HANDLERS['local-docker'].pinsCommit(LOCAL as never), DEPLOYMENT_HANDLERS['docker-registry'].pinsCommit(undefined as never)]).toEqual([true, true]);
  expect(await DEPLOYMENT_HANDLERS.relay.publisher(deps, NONE as never).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal,
  })).toEqual({ version: 'v1', commitId: 'head' });
});

test('a release command that fails runs in a clean installed worktree of the pinned commit, removed all the same', async () => {
  const repo = tempRepo();
  repos.push(repo);
  writeFileSync(join(repo.repo, 'dirty.txt'), 'uncommitted');
  const head = sh(repo.repo, 'rev-parse', 'main');
  const real = testWorktrees(testProject(), repo.root, repo.repo);
  const events: string[] = [];
  const worktrees: DeploymentDeps['worktrees'] = {
    project: real.project,
    mainHead: () => real.mainHead(),
    createReplay: (runId, commitId, options) => {
      events.push(`replay:${String(runId)}:${commitId}:${String(options.install)}`);
      return real.createReplay(runId, commitId, options);
    },
    remove: (tree) => { events.push('removed'); return real.remove(tree); },
  };
  const target: DeploymentTarget = { integrationKey: 'relay', mode: 'command', command: 'exit 3' };
  const publishing = handlerFor(target).publisher({ worktrees }, target).publish({
    idempotencyKey: 'm1:1', version: 'v1', notes: '', signal: new AbortController().signal, releaseId: 'r1',
  });
  await expect(publishing).rejects.toThrow('Your release command stopped with an error (exit code 3).');
  expect(events).toEqual([`replay:null:${head}:true`, 'removed']);
  expect(real.countLive('build')).toBe(0);
  expect(sh(repo.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
});

const settings = (conn: ReturnType<typeof testProject>, target: string | null): void => {
  conn.prepare('UPDATE project_settings SET release_target = ? WHERE id = 1').run(target);
};

test('saving a deployment replaces the binding and hands it to the open releases, but refuses a build path outside the repository', () => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.db.exec("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', 'm1', 'm1:1', 'Ship', 'none', 'pending', 1, 1)");
  const store = new ProjectIntegrationsStore(conn);
  const save = (next: DeploymentTarget, at: number): DeploymentTarget => conn.transaction(() => store.saveDeployment(next, at));
  const target: DeploymentTarget = { integrationKey: 'docker-registry', connectionId: 'c1', registry: 'https://ghcr.io/', image: 'team/app', dockerfile: 'Dockerfile' };

  const saved = save(target, 7);
  expect(saved).toEqual({ ...target, registry: 'ghcr.io' });
  expect(store.saved()).toEqual(saved);
  expect(conn.prepare("SELECT connection_id AS connectionId, config_json AS config FROM project_integrations WHERE area = 'deployment'").get())
    .toEqual({ connectionId: 'c1', config: '{"registry":"ghcr.io","image":"team/app","dockerfile":"Dockerfile"}' });
  expect(parsePinnedDeployment((conn.prepare("SELECT target FROM releases WHERE id = 'r1'").get() as { target: string }).target)).toEqual(saved);

  expect(() => save({ ...target, context: '../elsewhere' }, 8)).toThrow('not inside the repository');
  expect(save(NONE, 9)).toEqual(NONE);
  expect(store.saved()).toEqual(NONE);
});

/** A train cut and prepared over the live release adapters, wired to the project's saved deployment as the engine wires them; `afterNotes` runs once the notes step is done. */
function liveTrain(conn: ReturnType<typeof testProject>, afterNotes: () => void) {
  const made = tempRepo();
  repos.push(made);
  const store = new ProjectIntegrationsStore(conn);
  const { release } = liveAdapters({
    conn, blobs: new BlobStore(join(made.root, 'blobs')), now: () => 5, deployment: async () => (await store.getDeployment(made.repo, {})).target,
    worktrees: testWorktrees(conn, made.root, made.repo), tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: null, quota: null, agents: null, config: null }),
    leases: { requestLease: async () => ({ granted: true, leaseId: 'l1' }), renewLease: async () => 'granted', releaseLease: () => undefined },
    spawn: () => { throw new Error('this release spawns no runner'); },
  });
  const releases = new Releases({
    conn, now: testClock().now, workflows: () => [workflow('release', {}, { release_notes: { max_retries: 0 }, verify: { enabled: false }, post_release_verify: { enabled: false } })],
    adapters: { ...release, notes: async (context) => { const written = await release.notes(context); afterNotes(); return written; } },
  });
  const releaseId = releases.cutTrain('Train') ?? '';
  releases.prepare(releaseId);
  return { releases, releaseId, store };
}

test.each([
  { name: 'pinned past the notes', at: 'release_gate', saved: false, pinned: 'after' },
])('an unreadable target $name holds the live release at $at without waking Lead and retries successfully with a saved publisher', async ({ at, saved, pinned }) => {
  const conn = testProject();
  addSlice(conn, 's1', 'completed');
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1)");
  if (saved) settings(conn, '{"kind":');
  let corrupted = false;
  const corrupt = (): void => { if (!corrupted) conn.prepare('UPDATE releases SET target = ?').run('{"kind":'); corrupted = true; };
  const { releases, releaseId, store } = liveTrain(conn, () => { if (pinned === 'after') corrupt(); });
  if (pinned === 'before') corrupt();
  await releases.advance(releaseId, () => true);

  const state = () => (conn.prepare('SELECT state FROM releases').get() as { state: string }).state;
  const { message } = new UnreadableTargetError();
  expect(state()).toBe('held');
  expect(conn.prepare("SELECT step_name AS step, last_error AS error FROM step_dispatches WHERE outcome = 'failed'").all()).toEqual([{ step: at, error: message }]);
  expect(conn.prepare('SELECT count(*) AS mails FROM agent_mail').get()).toEqual({ mails: 0 });

  conn.transaction(() => store.saveDeployment(NONE, 6));
  expect(await releases.retryHeld(releaseId)).toBe(releaseId);
  await releases.advance(releaseId, () => true);
  expect(state()).toBe('awaiting_gate');
  releases.decide(releaseId, 'go');
  await releases.advance(releaseId, () => true);
  expect(state()).toBe('released');
});
});
