import { DEFAULT_WORKFLOW_TEMPLATES, type EngineToServer, type RunId, type DeploymentTarget, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, RoadmapStore, writeSetup } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { addOrigin, commit, fakeGitHub, read, sh, tempRepo, testWorktrees } from '../git/fixture';
import type { RunCommand } from '../git/github';
import { ensureMilestoneBranch } from '../git/milestone-branch';
import { EngineSession, MergeQueue, ToolServer, verdictTool, Worktrees } from '../index';
import { subscription } from '../routing/fixture';
import { composeTools } from '../tools/actions';
import { opsTools } from '../tools/ops-tools';
import { pipelineTools } from '../tools/pipeline-tools';
import { rpc, seedPrimaryLead } from '../views/fixture';
import { workRailSource } from '../views/work-rail';
import { liveAdapters } from './adapters';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { dispatchPending, firstSliceCommit, pipelineFacts, scheduledAudit } from './assembled.fixture';
import { addSlice, drive, idleMergeQueue, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from './fixture';
import { RemoteJobError } from './remote-jobs';
import type { StepAdapter, StepAdapters } from './runner';

const M1 = '00000000-0000-4000-8000-0000000000a1';
const ids = { s1: '00000000-0000-4000-8000-000000000001', s2: '00000000-0000-4000-8000-000000000002', s3: '00000000-0000-4000-8000-000000000003' } as const;
type Name = keyof typeof ids;

const docs = workflow('docs');
const HUMAN_GATE = DEFAULT_WORKFLOW_TEMPLATES.feature.steps.find((step) => step.step_name === 'human_gate') as WorkflowStep;
/** Docs with an owner gate before its merge. */
const gated: Workflow = { ...docs, id: 'wf-gated', slug: 'gated', steps: [...docs.steps.slice(0, -1), { ...HUMAN_GATE, enabled: true }, ...docs.steps.slice(-1)] };
/** Bug fix, reviewed on another family than its build's. */
const reviewed = workflow('bugfix', {}, { review: { models: [{ runner: 'codex', model: 'gpt-5' }] } });
/** A workflow with no step a build would run. */
const empty: Workflow = { ...docs, id: 'wf-empty', slug: 'empty', steps: docs.steps.map((step) => ({ ...step, enabled: false })) };
/** Docs built in the repository itself, with no build worktree to rebuild. */
const inPlace: Workflow = { ...docs, id: 'wf-in-place', slug: 'in-place', usesWorktree: false };
/** Docs built in place whose build may spend at most 1 before the owner decides. */
const capped = workflow('docs', { id: 'wf-capped', slug: 'capped', usesWorktree: false }, { build: { token_or_cost_cap: 1 } });
const cappedWithoutRetries = workflow('docs', { id: 'wf-capped-no-retries', slug: 'capped-no-retries', usesWorktree: false },
  { build: { token_or_cost_cap: 1, max_retries: 0 } });
const CODEX = [{ runner: 'codex', model: 'gpt-5' }];
/** Bug fix built in place and reviewed on codex, whose one replan runs on the architecture design step's claude. */
const replanning = workflow('bugfix', { id: 'wf-replanning', slug: 'replanning', usesWorktree: false }, { build: { models: CODEX }, review: { models: CODEX }, repair: { models: CODEX } });
/**
 * Stops `sliceId` at its hanging review and stands it on its one replan, as an older run's failed pre-merge check left
 * it: no delivery workflow reaches a replan through its checks any more, which fail at the merge and hold for the owner.
 */
async function standOnReplan(e: Engine, sliceId: string): Promise<void> {
  await until(() => running(e, 'review'));
  await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: sliceId as never });
  e.conn.prepare("UPDATE slices SET current_step = 'replan' WHERE id = ?").run(sliceId);
}
/** Bug fix built in place and reviewed by codex's gpt-5: `models` are the review's slots (a run keeps the ones it started on). */
const reviewing = (models: { runner: string; model: string }[] = CODEX): Workflow => workflow('bugfix', { id: 'wf-reviewing', slug: 'reviewing', usesWorktree: false }, { review: { models } });
const OPUS = { runner: 'claude', model: 'opus' } as const;
/** Bug fix built in place and reviewed by codex's gpt-5 and claude's opus at once. */
const dualReviewing: Workflow = workflow('bugfix', { id: 'wf-dual', slug: 'dual-reviewing', usesWorktree: false }, { review: { models: [...CODEX, OPUS], parallelModels: 2 } });
/** Bug fix built in place on codex and reviewed by claude's opus and codex's gpt-5 at once: with claude full, only one reviewer can run. */
const dualOnCodex: Workflow = workflow('bugfix', { id: 'wf-dual-codex', slug: 'dual-on-codex', usesWorktree: false },
  { build: { models: CODEX }, repair: { models: CODEX }, review: { models: [OPUS, ...CODEX], parallelModels: 2 } });
/** Bug fix built in place whose review may spend at most 1 before the owner decides. */
const reviewCapped: Workflow = workflow('bugfix', { id: 'wf-review-capped', slug: 'review-capped', usesWorktree: false }, { review: { models: CODEX, token_or_cost_cap: 1 } });
/** A workflow whose build model the host no longer offers: only a slice that skips the build can start on it. */
/** Docs that pause for the owner on a failure instead of repairing it. */
const pausing = workflow('docs', { id: 'wf-pausing', slug: 'pausing', onFailure: 'pause_owner' });
const unrouted = workflow('docs', { id: 'wf-unrouted', slug: 'unrouted' }, { build: { models: [{ runner: 'codex', model: 'retired' }] } });
const WORKFLOWS = [docs, pausing, unrouted, gated, reviewed, empty, inPlace, capped, cappedWithoutRetries, replanning, reviewing(), reviewCapped, dualReviewing, dualOnCodex, workflow('architecture'), workflow('research'), workflow('release'), workflow('quick', {}, { build: { models: CODEX }, repair: { models: CODEX } })];

const dirs: string[] = [];
const sessions: EngineSession[] = [];
/** Crashed engines: never drained, so cleanup closes their database. */
const crashed: ReturnType<typeof openProjectDatabase>[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.drain();
  for (const conn of crashed.splice(0)) {
    if (conn.db.isOpen) conn.db.close();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project folder holding milestone M1 with `slices` (planned, on `docs` unless another workflow is named). */
function project(slices: Partial<Record<Name, string>>, dependsOn: [Name, Name][] = []): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-pipeline-'));
  dirs.push(dir);
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  conn.db.exec("UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1");
  // The milestone's release opens by itself, then the policy is turned back so its gate waits for the owner.
  conn.db.exec(`CREATE TRIGGER gate_waits AFTER INSERT ON releases BEGIN UPDATE project_settings SET release_policy = 'manual'; END`);
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('${M1}', 'M1', 'Engine', 1, 1, 1)`);
  for (const [name, slug] of Object.entries(slices)) {
    conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, created_at, updated_at)
      VALUES (?, ?, ?, (SELECT count(*) FROM slices) + 1, 'docs', ?, 1, 1)`).run(ids[name as Name], M1, `Slice ${name}`, slug);
  }
  for (const [slice, on] of dependsOn) conn.prepare('INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES (?, ?)').run(ids[slice], ids[on]);
  conn.db.close();
  return dir;
}

const NO_DEPLOYMENT: DeploymentTarget = { integrationKey: 'relay', mode: 'none' };

/** A build step that writes `feature.txt` (uncommitted, as an agent leaves it) in the run's build worktree. */
const writer = (worktrees: Worktrees): StepAdapter => ({
  async run({ runId, sliceId }) {
    const build = worktrees.buildFor(runId) ?? await worktrees.createBuild(runId, `relay/${sliceId}`);
    writeFileSync(join(build.path, 'feature.txt'), `built by ${sliceId}\n`);
    return { outcome: 'succeeded', route: { runner: 'claude', model: 'opus' } };
  },
});

type Spawn = Parameters<typeof liveAdapters>[0]['spawn'];
const OPENED = { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };

/**
 * A runner that, asked for its turn, asks to edit a file and then gives `verdict` (with a summary) through the relay tools its session
 * was handed (as relay-mcp would), and says in `heard` what it was answered.
 */
function reviewer(tools: ToolServer, verdict: string, heard: unknown[]): Spawn {
  return () => {
    let token = '';
    const runner = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'session/new') {
          const { mcpServers } = params as { mcpServers: { env: { name: string; value: string }[] }[] };
          token = toolTokenOf(mcpServers[0]?.env);
          return OPENED;
        }
        if (method !== 'session/prompt') return {};
        const options = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
        heard.push(await runner.peer.request('session/request_permission', { sessionId: 'thread-1', toolCall: { toolCallId: 'e1', kind: 'edit' }, options }));
        heard.push(await tools.call(token, 'verdict', { verdict, summary: 'Reads well.' }));
        return { stopReason: 'end_turn' };
      },
    });
    return runner.child;
  };
}

/**
 * A runner whose turn (said in `events`) never ends and that, killed, exits a moment later as a real process does: it says in `events`
 * whether the database was still open then.
 */
function hanging(conn: ReturnType<typeof openProjectDatabase>, events: string[]): Spawn {
  return () => {
    const runner = mockRunner(8, {
      notification: () => undefined,
      request: (method) => {
        if (method === 'session/prompt') events.push('prompted');
        return method === 'session/new' ? Promise.resolve(OPENED) : method === 'session/prompt' ? new Promise(() => {}) : Promise.resolve({});
      },
    });
    let killed = false;
    const kill = (): boolean => {
      if (!killed) setImmediate(() => (events.push(conn.db.isOpen ? 'exited' : 'exited after close'), runner.exit()));
      killed = true;
      return true;
    };
    return { ...runner.child, kill };
  };
}

/**
 * Over `dir/repo` (a git repository on `main`, made the first time), the live adapters with `deployment`; builds write a
 * file, or, given `events`, run on a `hanging` runner, the worktrees' removal said in `events` too.
 */
function live(conn: ReturnType<typeof openProjectDatabase>, blobs: BlobStore, dir: string, deployment: DeploymentTarget, snapshots: CoordinatorOptions['snapshots'], events?: string[]) {
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  if (read(repo, '.git/HEAD') === null) {
    sh(repo, 'init', '--quiet', '-b', 'main');
    for (const [key, value] of [['user.name', 'Relay Test'], ['user.email', 'test@relay.invalid'], ['commit.gpgsign', 'false']] as const) sh(repo, 'config', key, value);
    commit(repo, { 'README.md': 'project\n' }, 'initial');
  }
  const worktrees = new Worktrees(conn, { repoDir: repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
  const server = new ToolServer({ verdict: verdictTool(conn) });
  const heard: unknown[] = [];
  const adapters = liveAdapters({
    conn, blobs, worktrees, snapshots, now: Date.now, deployment: () => Promise.resolve(deployment),
    spawn: events ? hanging(conn, events) : reviewer(server, 'approve', heard), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
  });
  if (!events) return { worktrees, repo, heard, ...adapters, steps: { ...adapters.steps, agent: writer(worktrees) } };
  const removeForRun = worktrees.removeForRun.bind(worktrees);
  worktrees.removeForRun = (runId) => (events.push('worktree removed'), removeForRun(runId));
  return { worktrees, repo, heard, ...adapters };
}

/**
 * The engine as `main.ts` assembles it over `dir`, its steps answering from `script` and its releases publishing in
 * memory (or, given `deployment`, on the live adapters): an `EngineSession` given the coordinator's procedures, its
 * snapshots, carry-ons and drain.
 */
async function engine(dir: string, script: Parameters<typeof scriptedAdapters>[0] = {}, deployment?: DeploymentTarget, events?: string[], steps: Partial<StepAdapters> = {}, github?: RunCommand) {
  const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
  const blobs = new BlobStore(join(dir, 'blobs'));
  const { adapters, calls } = scriptedAdapters(script);
  const published: string[] = [];
  const snapshots = (): EngineSession['snapshots'] => session.snapshots;
  const worktrees = new Worktrees(conn, { repoDir: dir, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
  const wired = deployment ? live(conn, blobs, dir, deployment, snapshots, events) : {
    worktrees, steps: { ...adapters, ...steps }, repo: dir, heard: [] as unknown[], settled: () => Promise.resolve(),
    mergeQueue: new MergeQueue({ conn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'passed' }) }),
    release: {
      notes: () => Promise.resolve({ notes: 'Engine ships', version: '1.0.0' }),
      check: () => Promise.resolve(),
      publish: { publish: ({ version }: { version: string }) => (published.push(version), Promise.resolve({ version, commitId: null })) },
    },
  };
  const pipeline = new PipelineCoordinator({
    conn, blobs, snapshots, ...wired,
    ...(existsSync(join(dir, 'worker-jobs')) ? { remoteJobsDir: join(dir, 'worker-jobs') } : {}),
    // Only GitHub is stood in for: the live landing adapters' git work is real.
    ...(github && 'milestoneLanding' in wired ? { milestoneLanding: { ...wired.milestoneLanding, run: github } } : {}),
  });
  await pipeline.recover();
  const sent: EngineToServer[] = [];
  const session: EngineSession = new EngineSession({
    conn, blobs, send: (message) => sent.push(message), handlers: pipeline.handlers, pipeline,
    onCarryOn: (subscriptionId) => pipeline.carryOn(subscriptionId),
    version: '3.0.0', onClosed: () => undefined,
  });
  sessions.push(session);
  /** The host's catalog and claude subscription (`used` percent full until an hour from now), as the server pushes them. */
  const connect = async (used = 0): Promise<void> => {
    const claude = subscription('claude', used);
    const codex = subscription('codex', 0);
    const windows = claude.quotaWindows.map((window) => ({ ...window, resetsAt: Date.now() + 3_600_000 }));
    await session.receive({ type: 'snapshot.quota', quota: { subscriptions: [{ ...claude, quotaWindows: windows }, codex] } });
    await session.receive({ type: 'snapshot.workflows', workflows: WORKFLOWS, catalog: [{ runner: 'claude', model: 'opus', available: true }, { runner: 'codex', model: 'gpt-5', available: true }] });
  };
  /** The latest value pushed to view subscription `subId`. */
  const view = (subId: string): unknown => {
    const patch = sent.findLast((m) => m.type === 'view.patch' && m.subId === subId);
    return patch?.type === 'view.patch' ? patch.view.value : undefined;
  };
  /** The engine dies where it stands: its step never answers, and it is never drained. */
  const crash = (): void => {
    sessions.splice(sessions.indexOf(session), 1);
    crashed.push(conn);
  };
  return { conn, blobs, session, pipeline, sent, calls, published, connect, view, crash, repo: wired.repo, heard: wired.heard };
}

/**
 * Lets the engine's work run until `done` holds; fails when it never does. No clock moves. `slow`: the work runs real
 * git and shell processes, so it is waited on by the event loop's poll phase as well, for up to 10 s.
 */
async function until(done: () => boolean, slow = false): Promise<void> {
  for (let turn = 0; turn < (slow ? 2_000 : 500); turn += 1) {
    if (done()) return;
    await new Promise((resolve) => (slow ? setTimeout(resolve, 5) : setImmediate(resolve)));
  }
  throw new Error('The pipeline never got there');
}

type Engine = Awaited<ReturnType<typeof engine>>;
const state = (e: Engine, name: Name): string => sliceRow(e.conn, ids[name]).state;
const releaseState = (e: Engine): string | undefined => (e.conn.prepare('SELECT state FROM releases').get() as { state: string } | undefined)?.state;
const running = (e: Engine, step: string): boolean =>
  e.conn.prepare("SELECT 1 FROM step_dispatches WHERE step_name = ? AND ended_at IS NULL").get(step) !== undefined;

describe('Work mutations run live through relay-engine', () => {
  test('a built slice runs its workflow, prepares its milestone release, and ships on go, with plan, slice and releases views following', async () => {
    const e = await engine(project({ s1: 'docs' }));
    await e.connect();
    for (const view of [{ name: 'plan' }, { name: 'slice', sliceId: ids.s1 }, { name: 'releases' }] as const) {
      await e.session.receive({ type: 'view.sub', subId: view.name, view: { ...view, projectId: 'p1' } });
    }

    const completion = firstSliceCommit(e.conn, () => {
      const row = e.conn.prepare(`SELECT r.state FROM slices s LEFT JOIN releases r ON r.id = s.release_id
        WHERE s.id = ? AND s.state = 'completed'`).get(ids.s1);
      return row && { ...row, facts: pipelineFacts(e.conn) };
    });
    expect(await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never })).toEqual({ queued: [ids.s1] });
    await until(() => releaseState(e) === 'awaiting_gate', true);
    expect(completion()).toEqual({ state: 'pending', facts: [
      { kind: 'slice.completed', subject: ids.s1, scope: 'milestone' },
      { kind: 'milestone.completed', subject: M1, scope: null },
      { kind: 'milestone.target_reached', subject: M1, scope: null },
    ] });

    expect(e.calls).toEqual(['build', 'merge']);
    await until(() => (e.view('releases') as { releases: { state: string }[] } | undefined)?.releases[0]?.state === 'awaiting_gate');
    expect(e.view('slice')).toMatchObject({ state: 'completed' });

    await rpc(e, 'release.decide', { milestoneId: M1 as never, decision: 'go' });
    await until(() => releaseState(e) === 'released');

    expect(e.published).toEqual(['1.0.0']);
    expect(pipelineFacts(e.conn).filter(row => row.kind === 'release.shipped')).toHaveLength(1);
    expect(state(e, 's1')).toBe('released');
    await until(() => (e.view('releases') as { releases: { state: string }[] }).releases[0]?.state === 'released');
    expect(e.view('plan')).toMatchObject({ milestones: [{ status: 'shipped', slices: [{ sliceId: ids.s1, state: 'released' }] }] });
  });

  test('a project that releases by itself passes the release gate without the owner', async () => {
    const e = await engine(project({ s1: 'docs' }));
    e.conn.prepare('DROP TRIGGER gate_waits').run();
    await e.connect();

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => releaseState(e) === 'released', true);

    expect(e.published).toEqual(['1.0.0']);
  });

  test('release.decide dismiss removes an open release at its gate while keeping completed slices and stopped runs', async () => {
    const e = await engine(project({ s1: 'docs' }));
    await e.connect();
    await e.session.receive({ type: 'view.sub', subId: 'releases', view: { name: 'releases', projectId: 'p1' } });

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => releaseState(e) === 'awaiting_gate', true);

    await rpc(e, 'release.decide', { milestoneId: M1 as never, decision: 'dismiss' });
    expect(releaseState(e)).toBeUndefined();
    expect(state(e, 's1')).toBe('completed');
    expect(e.conn.prepare("SELECT state, release_id AS releaseId FROM runs WHERE workflow_kind = 'release'").all())
      .toEqual([{ state: 'stopped', releaseId: null }]);
    await until(() => (e.view('releases') as { releases: unknown[] } | undefined)?.releases.length === 0);
  });

  test('a train is cut by the owner, its notes edited, then aborted so its slice rides the next train', async () => {
    const dir = project({ s1: 'docs' });
    sh(dir, 'init', '--quiet'); // a chosen version is checked against the repository's tags
    const e = await engine(dir);
    e.conn.prepare("UPDATE project_settings SET release_policy = 'manual' WHERE id = 1").run();
    await e.connect();
    await expect(rpc(e, 'release.cut', {})).rejects.toThrow('No completed slice is ready');

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed', true);
    expect(releaseState(e)).toBeUndefined();
    // No release opens under the manual cadence, yet the milestone's last slice landing still finishes it.
    expect(pipelineFacts(e.conn)).toContainEqual({ kind: 'milestone.target_reached', subject: M1, scope: null });

    await expect(rpc(e, 'release.cut', { version: 'next' })).rejects.toThrow('not a semver version');
    expect(releaseState(e)).toBeUndefined();
    const { releaseId } = await rpc(e, 'release.cut', { title: 'Train', version: '1.0.0' });
    await expect(rpc(e, 'release.cut', {})).rejects.toThrow('No completed slice is ready');
    await until(() => releaseState(e) === 'awaiting_gate', true);
    const version = (): unknown => e.conn.prepare('SELECT version FROM releases WHERE id = ?').get(releaseId);
    expect(version()).toEqual({ version: 'v1.0.0' });
    await rpc(e, 'release.setVersion', { releaseId, version: '2.0.0' });
    expect(version()).toEqual({ version: 'v2.0.0' });
    e.conn.prepare(`UPDATE releases SET data_json = json_set(coalesce(data_json, '{}'), '$.notesSource', 'agent', '$.notesModel', 'opus') WHERE id = ?`).run(releaseId);
    await rpc(e, 'release.editNotes', { releaseId, notes: 'Mine' });
    // the owner's notes are theirs: no model is left credited with them
    expect(e.conn.prepare("SELECT notes, data_json ->> '$.notesSource' AS source, data_json ->> '$.notesModel' AS model FROM releases WHERE id = ?").get(releaseId))
      .toEqual({ notes: 'Mine', source: 'owner', model: null });
    await expect(rpc(e, 'release.decide', { releaseId, decision: 'retry' })).rejects.toThrow('This release isn’t paused.');
    await expect(rpc(e, 'release.decide', { decision: 'go' })).rejects.toThrow('Choose a release or milestone');

    await rpc(e, 'release.decide', { releaseId, decision: 'abort' });
    expect(releaseState(e)).toBeUndefined();
    expect(e.conn.prepare('SELECT release_id AS releaseId FROM slices WHERE id = ?').get(ids.s1)).toEqual({ releaseId: null });
    expect((await rpc(e, 'release.cut', {})).releaseId).not.toBe(releaseId);
  });

  test('a slice waiting on unfinished dependencies is refused alone; building its milestone queues every wave, each starting once its dependencies merge', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs', s3: 'research' }, [['s2', 's1'], ['s3', 's2']]));

    await expect(rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never })).rejects.toThrow(/waits on/);
    expect(await rpc(e, 'pipeline.build', { target: 'ready', milestoneId: M1 as never })).toEqual({ queued: [ids.s1, ids.s2, ids.s3] });
    await e.connect();
    // Three waves, each slice's completion running real git (`removeForRun`): waited on by the poll phase too.
    await until(() => releaseState(e) === 'awaiting_gate', true);

    expect([state(e, 's1'), state(e, 's2'), state(e, 's3')]).toEqual(['completed', 'completed', 'completed']);
  });

  test('queued slices start in the order they were queued, and one whose workflow has nothing to run is held without blocking those behind it', async () => {
    // Research slices do not merge, so none waits on another's merge place.
    const e = await engine(project({ s1: 'research', s2: 'empty', s3: 'research' }));
    for (const name of ['s3', 's2', 's1'] as const) await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids[name] as never });
    // Later edits leave their queue places as they were.
    e.conn.prepare('UPDATE slices SET updated_at = position').run();
    await e.connect();
    await until(() => state(e, 's1') === 'completed' && state(e, 's3') === 'completed');

    expect(e.conn.prepare('SELECT slice_id AS id FROM runs ORDER BY rowid').all()).toEqual([{ id: ids.s3 }, { id: ids.s1 }]);
    expect(sliceRow(e.conn, ids.s2)).toMatchObject({ state: 'queued', hold: { code: 'owner_requested', reason: 'The “Documentation” workflow has no step turned on, so there’s nothing to build the slice with. Turn a step on in Workflows, then try again.' } });
  });

  test('a handed-off pairing workspace starts on its own copy without a build or a build model, and one whose copy is gone holds while queued', async () => {
    const dir = project({ s1: 'unrouted', s2: 'unrouted', s3: 'unrouted' });
    sh(dir, 'init', '--quiet', '-b', 'main');
    for (const [key, value] of [['user.name', 'Relay Test'], ['user.email', 'test@relay.invalid'], ['commit.gpgsign', 'false']] as const) sh(dir, 'config', key, value);
    commit(dir, { '.gitignore': '*\n!.gitignore\n' }, 'initial');
    const e = await engine(dir, { merge: ['hang'] });
    const worktrees = new Worktrees(e.conn, { repoDir: dir, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    e.conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('chat1', 'Pair', 'claude', 'idle', 1, 1), ('chat2', 'Pair', 'claude', 'idle', 1, 1)");
    const pair = await worktrees.createPair('chat1', { sliceId: ids.s1 });
    await worktrees.createPair('chat2', { sliceId: ids.s2 });
    e.conn.prepare("UPDATE worktrees SET removed_at = 2, state = 'removed' WHERE id = 'pair-chat2'").run();
    // A crash between a put-back's commit and its detach leaves the copy on the ended run: it is free to deliver from again.
    e.conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES ('old-run', ?, 'x', '{}', 'stopped', 1, 1, 1)").run(ids.s1);
    e.conn.prepare("UPDATE worktrees SET run_id = 'old-run' WHERE id = ?").run(pair.id);
    for (const name of ['s1', 's2', 's3'] as const) await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids[name] as never });
    await e.connect();
    await until(() => running(e, 'merge') && sliceRow(e.conn, ids.s2).hold !== null && sliceRow(e.conn, ids.s3).hold !== null);

    expect(e.calls).toEqual(['merge']);
    expect(worktrees.buildFor(String(runtimeRow(e.conn, ids.s1).run_id))?.id).toBe(pair.id);
    expect(sliceRow(e.conn, ids.s2)).toMatchObject({ state: 'queued', hold: { code: 'owner_requested', reason: expect.stringContaining('pairing workspace') } });
    // Unpaired, the same workflow is held for its build model.
    expect(sliceRow(e.conn, ids.s3)).toMatchObject({ state: 'queued', hold: { code: 'no_model' } });
    expect(e.conn.prepare('SELECT slice_id AS id FROM runs WHERE ended_at IS NULL').all()).toEqual([{ id: ids.s1 }]);
    expect(e.conn.prepare('SELECT id FROM worktrees WHERE removed_at IS NULL').all()).toEqual([{ id: pair.id }]);
  });

  test('stop holds a building slice and retry carries it on; unqueue and put back return slices to planned', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs', s3: 'docs' }, [['s2', 's1']]), { build: ['hang', 'ok', 'hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'build'));

    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'active', step: 'build', hold: { code: 'stopped', reason: 'Stopped by the owner' } });
    expect(e.conn.prepare("SELECT d.outcome, p.failure_count AS failures FROM step_dispatches AS d JOIN pipeline_runtime AS p ON p.run_id = d.run_id").get())
      .toEqual({ outcome: 'interrupted', failures: 0 });
    await expect(rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s3 as never })).rejects.toThrow('This slice isn’t building.');
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never, whenReady: true });
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s2 as never, unqueue: true });
    expect(state(e, 's2')).toBe('planned');

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s3 as never });
    await until(() => running(e, 'build'));
    await rpc(e, 'pipeline.putBack', { sliceId: ids.s3 as never, reason: 'Wrong plan' });
    expect(sliceRow(e.conn, ids.s3)).toMatchObject({ state: 'planned', step: null, hold: null });
    expect(e.conn.prepare('SELECT count(*) AS n FROM pipeline_runtime WHERE slice_id = ?').get(ids.s3)).toEqual({ n: 0 });
    expect(e.conn.prepare('SELECT state FROM runs WHERE slice_id = ?').get(ids.s3)).toEqual({ state: 'stopped' });
  });

  test('the host\'s parallel limit holds slices back: a live raise starts them at once, a cut lets the builds under way drain', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs', s3: 'docs' }), { build: ['hang', 'hang', 'hang'] });
    const limit = (maxParallelSlices: number) => e.session.receive({ type: 'snapshot.config', config: { settings: {} }, maxParallelSlices });
    const states = () => (['s1', 's2', 's3'] as const).map((name) => state(e, name));
    await limit(1);
    await e.connect();
    for (const name of ['s1', 's2', 's3'] as const) await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids[name] as never });
    expect(states()).toEqual(['active', 'queued', 'queued']);

    await limit(2);
    expect(states()).toEqual(['active', 'active', 'queued']);
    await limit(1);
    await e.connect(); // any later resume finds no room
    expect(states()).toEqual(['active', 'active', 'queued']);
  });

  test('retry refuses a slice that is running unheld or parked at an owner gate, leaving its counters and merge place alone', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'gated' }), { build: ['hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'build'));
    const runtime = (id: Name): unknown => e.conn.prepare('SELECT * FROM pipeline_runtime WHERE slice_id = ?').get(ids[id]);
    e.conn.prepare('UPDATE pipeline_runtime SET retry_count = 2, merge_queue_seq = 5 WHERE slice_id = ?').run(ids.s1);
    const running1 = runtime('s1');
    await expect(rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never })).rejects.toThrow('This slice isn’t paused at a step.');
    expect(runtime('s1')).toEqual(running1);

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => sliceRow(e.conn, ids.s2).hold?.code === 'waiting_owner');
    await expect(rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s2 as never })).rejects.toThrow('This slice isn’t paused at a step.');
    await expect(rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s2 as never, settle: 'retry' })).rejects.toThrow('This slice isn’t paused at a step.');
    expect(sliceRow(e.conn, ids.s2).hold?.code).toBe('waiting_owner');
  });

  test('pull requests a sync found merged prepare the milestone release their slice completes', async () => {
    const e = await engine(project({ s1: 'docs' }));
    await e.connect();
    e.conn.prepare("UPDATE slices SET state = 'completed', pr_state = 'merged', landed_branch = 'main' WHERE id = ?").run(ids.s1);
    // Its PR and its milestone's landing reported in one sync finish the milestone once.
    e.pipeline.pullRequestsMerged({ sliceIds: [ids.s1], milestoneIds: [M1] });
    await until(() => releaseState(e) === 'awaiting_gate', true);
    expect(e.conn.prepare('SELECT milestone_id AS milestoneId FROM releases').get()).toEqual({ milestoneId: M1 });
  });

  test('a final gate records quiet moves and rolls back the entire completion if its last event fails', async () => {
    const conn = testProject();
    try {
      const runner = testRunner(conn, scriptedAdapters().adapters);
      addSlice(conn, 's1');
      runner.start('s1', { ...gated, steps: [{ ...HUMAN_GATE, enabled: true }] });
      await runner.run('s1');
      const gate = { kind: 'slice.held', subject: 's1', scope: 'waiting_owner' };
      expect(pipelineFacts(conn)).toEqual([gate]);
      conn.db.exec(`UPDATE project_settings SET release_policy = 'auto_on_milestone';
        CREATE TRIGGER reject_target BEFORE INSERT ON domain_events WHEN NEW.kind = 'milestone.target_reached'
        BEGIN SELECT RAISE(ABORT, 'cannot save target'); END`);
      expect(() => runner.resolveGate('s1', true)).toThrow('cannot save target');
      expect(sliceRow(conn, 's1')).toMatchObject({ state: 'active', hold: { code: 'waiting_owner' } });
      expect(pipelineFacts(conn)).toEqual([gate]);
      expect(conn.prepare("SELECT kind FROM pipeline_events WHERE to_state = 'completed'").all()).toEqual([]);
      expect(conn.prepare('SELECT id FROM releases').all()).toEqual([]);
      expect(conn.prepare('SELECT event_id FROM event_deliveries').all()).toEqual([]);
      conn.db.exec('DROP TRIGGER reject_target');
      runner.resolveGate('s1', true);
      expect(conn.prepare('SELECT listener FROM event_deliveries').all()).toEqual([{ listener: 'lead' }]);
      expect(pipelineFacts(conn)).toEqual([
        gate, { kind: 'slice.completed', subject: 's1', scope: 'milestone' },
        { kind: 'milestone.completed', subject: 'm1', scope: null },
        { kind: 'milestone.target_reached', subject: 'm1', scope: null },
      ]);
    } finally {
      conn.db.close();
    }
  });

  test("the owner's answers at a gate and at a held failure move the slice on", async () => {
    const e = await engine(project({ s1: 'gated', s2: 'capped-no-retries' }), { build: ['ok', 'fail'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'waiting_owner');

    await rpc(e, 'pipeline.resolve', { of: 'gate', sliceId: ids.s1 as never, approve: true });
    await until(() => state(e, 's1') === 'completed');

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => sliceRow(e.conn, ids.s2).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s2)).toMatchObject({ step: 'build' });
    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s2 as never, settle: 'accept' });
    await until(() => state(e, 's2') === 'completed');

    expect(e.calls.slice(-2)).toEqual(['build', 'merge']);
  });

  test('retrying a merge whose check repairs ran out starts a fresh repair window with no retries or routes used, rather than failing the same check again', async () => {
    const testsFailed = { outcome: 'failed', summary: 'Tests failed when re-tested before merging', failureKind: 'tests_failed' } as const;
    const e = await engine(project({ s1: 'in-place' }), { merge: [testsFailed, testsFailed, testsFailed, testsFailed, 'ok'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'merge_failed');
    expect(sliceRow(e.conn, ids.s1).step).toBe('merge');
    expect(workRailSource(e.conn).load().active[0]?.budgetCapReached).toBeUndefined();
    const held = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');
    // both check repairs the workflow allows, again: the ones used before the retry no longer count
    expect(e.calls.slice(held)).toEqual(['check_repair', 'merge', 'check_repair', 'merge']);
    const tried = JSON.parse(String(runtimeRow(e.conn, ids.s1).tried_routes_json)) as { step: string }[];
    // only what ran since the retry: the routes the exhausted check repairs were tried on are free again
    expect(tried.filter(({ step }) => step === 'check_repair').map(({ step }) => step)).toEqual(['check_repair', 'check_repair']);
  });

  test('retrying a merge held after its check repairs ran out repairs the build again at once; a check repair is never accepted', async () => {
    const testsFailed = { outcome: 'failed', summary: 'Tests failed when re-tested before merging', failureKind: 'tests_failed' } as const;
    const e = await engine(project({ s1: 'docs' }), { merge: [testsFailed], check_repair: ['fail', 'fail', 'hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'merge', hold: { code: 'merge_failed' } });
    expect(e.calls).toEqual(['build', 'merge', 'check_repair', 'check_repair']);
    // What it built is there to repair (with none, a retry would rebuild it).
    const runId = String(runtimeRow(e.conn, ids.s1).run_id);
    e.conn.prepare(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
      VALUES ('wt-1', ?, 'build', '/nowhere', 'relay/s1', 'base', 'ready', 1)`).run(runId);
    e.conn.prepare("UPDATE step_dispatches SET worktree_id = 'wt-1', head_commit = 'c0ffee' WHERE run_id = ? AND step_name = 'build'").run(runId);
    e.conn.prepare('UPDATE pipeline_runtime SET merge_queue_seq = 7 WHERE slice_id = ?').run(ids.s1);

    // Straight into a fresh check repair (the first a retry grants), out of the merge queue, never re-merging blind.
    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'check_repair'));
    expect(runtimeRow(e.conn, ids.s1)).toMatchObject({ check_repairs: 1, merge_queue_seq: null });
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
    await expect(rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'accept' })).rejects.toThrow(/cannot be accepted without landing/);

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls.slice(4)).toEqual(['check_repair', 'check_repair', 'merge']);
  });

  /** What the merge-held run's last settled dispatch is rewritten to before the owner retries it. */
  type Settled = { step: string; failureKind: string | null; basis?: string };
  const testsFailedAt = (basis?: string): Settled => ({ step: 'merge', failureKind: 'tests_failed', ...(basis ? { basis } : {}) });
  test.each<[string, string, Settled, string, Record<string, number>]>([
    ['a merge whose check failed as built', 'docs', testsFailedAt('as_built'), 'check_repair', { check_repairs: 1, rebase_repairs: 0 }],
    ['a merge whose check failed with no basis recorded', 'docs', testsFailedAt(), 'check_repair', { check_repairs: 1, rebase_repairs: 0 }],
    ['a check repair', 'docs', { step: 'check_repair', failureKind: null }, 'check_repair', { check_repairs: 1, rebase_repairs: 0 }],
    ['a merge whose check failed on the rebased build', 'docs', testsFailedAt('rebased'), 'post_rebase_repair', { check_repairs: 0, rebase_repairs: 1 }],
    ['a post-rebase repair', 'docs', { step: 'post_rebase_repair', failureKind: null }, 'post_rebase_repair', { check_repairs: 0, rebase_repairs: 1 }],
    ['a legacy rebase repair', 'docs', { step: 'rebase_repair', failureKind: null }, 'post_rebase_repair', { check_repairs: 0, rebase_repairs: 1 }],
    ['a merge that conflicted', 'docs', { step: 'merge', failureKind: 'merge_conflict' }, 'merge', { check_repairs: 0, rebase_repairs: 0 }],
    ['a merge that failed for another reason', 'docs', { step: 'merge', failureKind: null }, 'merge', { check_repairs: 0, rebase_repairs: 0 }],
    ['a failed conflict resolution', 'docs', { step: 'resolve_conflict', failureKind: null }, 'merge', { check_repairs: 0, rebase_repairs: 0 }],
    ['a merge whose check failed, on a workflow that pauses for the owner', 'pausing', testsFailedAt('as_built'), 'merge', { check_repairs: 0, rebase_repairs: 0 }],
  ])('retrying a merge held after %s restarts at the step it names, with fresh repair budgets', async (_what, slug, settled, restartAt, counters) => {
    const testsFailed = { outcome: 'failed', summary: 'Tests failed when re-tested before merging', failureKind: 'tests_failed' } as const;
    const e = await engine(project({ s1: slug }), { merge: [testsFailed, 'hang'], check_repair: ['fail', 'fail', 'hang'], post_rebase_repair: ['hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'merge', hold: { code: 'merge_failed' } });
    const runId = String(runtimeRow(e.conn, ids.s1).run_id);
    e.conn.prepare(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
      VALUES ('wt-1', ?, 'build', '/nowhere', 'relay/s1', 'base', 'ready', 1)`).run(runId);
    e.conn.prepare("UPDATE step_dispatches SET worktree_id = 'wt-1', head_commit = 'c0ffee' WHERE run_id = ? AND step_name = 'build'").run(runId);
    // Spent budgets the retry must hand back fresh.
    e.conn.prepare('UPDATE pipeline_runtime SET check_repairs = 2, rebase_repairs = 2, conflict_resolutions = 1 WHERE slice_id = ?').run(ids.s1);
    e.conn.prepare(`UPDATE step_dispatches SET step_name = ?2, failure_kind = ?3,
      config_json = CASE WHEN ?4 IS NULL THEN json_remove(coalesce(config_json, '{}'), '$.mergeCheck') ELSE json_set(coalesce(config_json, '{}'), '$.mergeCheck.basis', ?4) END,
      ended_at = (SELECT max(ended_at) + 1 FROM step_dispatches WHERE run_id = ?1)
      WHERE rowid = (SELECT max(rowid) FROM step_dispatches WHERE run_id = ?1 AND ended_at IS NOT NULL)`).run(runId, settled.step, settled.failureKind, settled.basis ?? null);

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, restartAt));
    expect(runtimeRow(e.conn, ids.s1)).toMatchObject({ ...counters, conflict_resolutions: 0, retry_count: 0 });
  });

  test('retrying a merge held after check repairs that changed nothing merges again at once, without repairing', async () => {
    const testsFailed = { outcome: 'failed', summary: 'Tests failed when re-tested before merging', failureKind: 'tests_failed' } as const;
    const idle = { outcome: 'failed', summary: 'Step check_repair made no changes', failureKind: 'empty_build' } as const;
    const e = await engine(project({ s1: 'docs' }), { merge: [testsFailed], check_repair: [idle] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'merge', hold: { code: 'merge_failed' } });
    const runId = String(runtimeRow(e.conn, ids.s1).run_id);
    e.conn.prepare(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
      VALUES ('wt-1', ?, 'build', '/nowhere', 'relay/s1', 'base', 'ready', 1)`).run(runId);
    e.conn.prepare("UPDATE step_dispatches SET worktree_id = 'wt-1', head_commit = 'c0ffee' WHERE run_id = ? AND step_name = 'build'").run(runId);

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls).toEqual(['build', 'merge', 'check_repair', 'merge']);
  });

  test('retrying a needs_decision hold with a note records the owner feedback and repairs (or rebuilds without a commit), while a bare retry reviews again', async () => {
    const e = await engine(project({ s1: 'reviewing', s2: 'bugfix' }), {
      review: ['needs_decision', 'needs_decision', 'approve', 'needs_decision', 'approve'],
    });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'needs_decision');
    const afterFirstHold = e.calls.length;

    // A bare retry (no note) resumes at review without recording owner_feedback.
    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'retry' });
    await until(() => e.calls.length > afterFirstHold && sliceRow(e.conn, ids.s1).hold?.code === 'needs_decision');
    expect(e.calls.slice(afterFirstHold)).toEqual(['review']);
    expect(e.conn.prepare("SELECT data_json FROM pipeline_events WHERE kind = 'owner_feedback'").all()).toHaveLength(0);

    // Retrying with a note records owner_feedback and routes straight into repair.
    const afterSecondHold = e.calls.length;
    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'retry', note: 'Go with option B' });
    await until(() => state(e, 's1') === 'completed');

    expect(e.calls.slice(afterSecondHold)).toEqual(['repair', 'review', 'merge']);
    expect(e.conn.prepare("SELECT data_json FROM pipeline_events WHERE slice_id = ? AND kind = 'owner_feedback'").all(ids.s1)).toHaveLength(1);

    // On a worktree delivery slice with no committed build, retrying needs_decision with a note rebuilds first while keeping the owner's note.
    const beforeS2 = e.calls.length;
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => sliceRow(e.conn, ids.s2).hold?.code === 'needs_decision');
    const s2Held = e.calls.length;
    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s2 as never, settle: 'retry', note: 'Use option C' });
    await until(() => state(e, 's2') === 'completed');

    expect(e.calls.slice(beforeS2, s2Held)).toEqual(['build', 'review']);
    expect(e.calls.slice(s2Held)).toEqual(['build', 'review', 'merge']);
    const s2Feedback = e.conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = ? AND kind = 'owner_feedback'").get(ids.s2) as { data: string };
    expect(JSON.parse(s2Feedback.data)).toMatchObject({ restartAt: 'build', note: 'Use option C' });
  });

  test('accepting a held repair re-runs review before merging, and accepting a replan is refused', async () => {
    const e = await engine(project({ s1: 'reviewing', s2: 'replanning' }), {
      review: ['changes_needed', 'approve', 'hang'],
      repair: ['hang'],
    });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'repair'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'repair', hold: { code: 'stopped' } });
    const held = e.calls.length;

    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'accept' });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls.slice(held)).toEqual(['review', 'merge']);

    // A held replan cannot be accepted without replanning.
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await standOnReplan(e, ids.s2);
    await expect(rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s2 as never, settle: 'accept' })).rejects.toThrow(/replan cannot be accepted/);
  });

  test('accepting a held review with unruled acceptance checks goes on to the merge, which asks for the sign-off itself', async () => {
    const e = await engine(project({ s1: 'reviewing' }), { review: ['hang'] });
    e.conn.prepare("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met) VALUES (?, 'docs-ok', 1, 'Docs updated', 'review', 0)").run(ids.s1);
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'review'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });

    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'accept' });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls).toEqual(['build', 'review', 'merge']);
    expect(e.conn.prepare('SELECT met, ruled_by AS by FROM acceptance_checks WHERE slice_id = ?').all(ids.s1)).toEqual([{ met: 0, by: null }]);
  });

  test('retrying an escalation_exhausted review caused by budget cap or after a newer passing repair resumes review instead of dispatching a stale repair', async () => {
    const costly = { outcome: 'succeeded', verdict: 'changes_needed', summary: 'Fix it', usage: { inputTokens: 10, outputTokens: 10, costUsd: 1.5 } } as const;
    const e = await engine(project({ s1: 'review-capped', s2: 'reviewing' }), { review: [costly, 'approve', 'changes_needed', 'hang', 'approve'] });
    await e.connect();
    // Case 1: budget cap breached before review repairs ran out (reviewRepairs === 0).
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'review', hold: { code: 'escalation_exhausted' } });
    const held1 = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls.slice(held1)).toEqual(['review', 'merge']);

    // Case 2: Round 1 changes_needed was already repaired; Round 2 holds with escalation_exhausted before dispatch.
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => e.calls.includes('repair') && running(e, 'review'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s2 as never });
    // Simulate a pre-dispatch escalation_exhausted hold at Round 2 even if review_repairs hit the cap.
    e.conn.prepare("UPDATE slices SET hold_code = 'escalation_exhausted', hold_message = 'Budget cap reached' WHERE id = ?").run(ids.s2);
    e.conn.prepare('UPDATE pipeline_runtime SET review_repairs = 5 WHERE slice_id = ?').run(ids.s2);
    const held2 = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => state(e, 's2') === 'completed');
    expect(e.calls.slice(held2)).toEqual(['review', 'merge']);
  });

  test('retrying a held repair, check_repair, or resolve_conflict preserves repairLane and counts the resumed recovery attempt', async () => {
    const conflict = { outcome: 'failed', summary: 'Merge conflict', failureKind: 'merge_conflict', files: ['a.ts'] } as const;
    const testsFailed = { outcome: 'failed', summary: 'Rebased tests failed', failureKind: 'tests_failed' } as const;
    const e = await engine(project({ s1: 'reviewing', s2: 'in-place', s3: 'in-place' }), {
      review: ['changes_needed', 'approve'],
      repair: ['hang', 'hang'],
      merge: [testsFailed, conflict],
      check_repair: ['hang', 'hang'],
      resolve_conflict: ['hang', 'hang'],
    });
    await e.connect();

    // Held during review-lane repair: retry preserves repairLane = 'review' and counts review_repairs = 1.
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'repair'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
    expect(runtimeRow(e.conn, ids.s1)).toMatchObject({ repair_lane: 'review', review_repairs: 1, check_repairs: 0 });
    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'repair'));
    expect(runtimeRow(e.conn, ids.s1)).toMatchObject({ repair_lane: 'review', review_repairs: 1, check_repairs: 0 });
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });

    // Held during check_repair: retry counts rebase_repairs = 1 rather than wiping it to 0.
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => running(e, 'check_repair'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s2 as never });
    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => running(e, 'check_repair'));
    expect(runtimeRow(e.conn, ids.s2)).toMatchObject({ check_repairs: 1, merge_queue_seq: null });
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s2 as never });

    // Held during resolve_conflict: retry counts conflict_resolutions = 1 rather than wiping it to 0.
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s3 as never });
    await until(() => running(e, 'resolve_conflict'));
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s3 as never });
    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s3 as never });
    await until(() => running(e, 'resolve_conflict'));
    expect(runtimeRow(e.conn, ids.s3)).toMatchObject({ conflict_resolutions: 1, merge_queue_seq: null });
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s3 as never });
  });

  test('retrying a review its runners could not run reviews again, rather than repairing code that came with no findings', async () => {
    const noVerdict = { outcome: 'failed', route: { runner: 'codex', model: 'gpt-5' }, summary: 'The reviewer gave no verdict', failureKind: 'no_verdict' } as const;
    const e = await engine(project({ s1: 'reviewing' }), { review: [noVerdict] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s1).step).toBe('review');
    const held = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');

    expect(e.calls.slice(held)).toEqual(['review', 'merge']);
  });

  test('retrying a dual review whose one reviewer approved and whose other crashed with no fallback reviews again, never repairing', async () => {
    const calls: string[] = [];
    let codexRuns = 0;
    // Routes as the live adapter does (the first slot its peer does not hold): codex crashes once, opus approves.
    const review: StepAdapter = {
      async run(context) {
        const route = context.step.models.find((slot) => ![...context.failedRoutes, ...(context.reserved ?? [])].some((other) => other.model === slot.model));
        if (!route) return { outcome: 'failed', summary: 'No model can run the review' };
        context.routed(route);
        calls.push(route.model);
        await Promise.resolve();
        if (route.model === 'gpt-5' && codexRuns++ === 0) return { outcome: 'failed', route, summary: 'The reviewer gave no verdict', failureKind: 'runner_error' };
        return { outcome: 'succeeded', route, verdict: 'approve', summary: 'Reads well.', findings: [] };
      },
    };
    const e = await engine(project({ s1: 'dual-reviewing' }), {}, undefined, undefined, { review });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'review', hold: { detail: { attempts: 1, lastError: expect.not.stringContaining('opus') } } });
    const held = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');

    expect(calls).toEqual(['gpt-5', 'opus', 'gpt-5']);
    expect(e.calls.slice(held)).toEqual(['merge']);
  });

  test('retrying an exhausted dual review repairs what the round ruled, even when its approving lane ended later', async () => {
    const e = await engine(project({ s1: 'dual-reviewing' }), { review: Array<'changes_needed'>(20).fill('changes_needed') });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s1).step).toBe('review');
    // The last round as two lanes leave it: lane 1 carries the merged `changes_needed`, lane 2 approves and ends afterwards.
    const peer = e.conn.prepare(`UPDATE step_dispatches SET verdict = 'approve', ended_at = ended_at + 1000
      WHERE step_name = 'review' AND json_extract(config_json, '$.merged') IS NULL
        AND json_extract(config_json, '$.round') = (SELECT json_extract(config_json, '$.round') FROM step_dispatches
          WHERE step_name = 'review' ORDER BY attempt DESC LIMIT 1)`).run();
    expect(peer.changes).toBe(1);
    const held = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => e.calls.length > held);
    expect(e.calls[held]).toBe('repair');
    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
  });

  test.each(['repair', 'review'])('retrying an exhausted review starts with %s depending on repeated findings', async (first) => {
    const e = await engine(project({ s1: 'reviewing' }), { review: Array<'changes_needed'>(20).fill('changes_needed') });
    if (first === 'review') e.conn.db.exec(`CREATE TRIGGER same_finding AFTER INSERT ON step_dispatches WHEN NEW.step_name = 'review'
      BEGIN UPDATE step_dispatches SET config_json = json_set(config_json, '$.defectKeys', json_array('class:stale-read')) WHERE id = NEW.id; END`);
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    expect(sliceRow(e.conn, ids.s1).step).toBe('review');
    const repairs = (calls: string[]): number => calls.filter((step) => step === 'repair').length;
    const window = repairs(e.calls);
    const held = e.calls.length;

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => e.calls.length > held && sliceRow(e.conn, ids.s1).hold?.code === 'escalation_exhausted');
    // A repeat starts with a fresh review. Either way only a full new window can exhaust the lane.
    expect(e.calls[held]).toBe(first);
    expect(repairs(e.calls.slice(held))).toBe(window);
    expect(runtimeRow(e.conn, ids.s1)).toMatchObject({ check_repairs: 0, review_repairs: window, repair_lane: 'review' });
    if (first === 'review') {
      expect(sliceRow(e.conn, ids.s1).hold?.detail).toMatchObject({ repeatedClass: { lane: 'review' } });
      await rpc(e, 'pipeline.putBack', { sliceId: ids.s1 as never, reason: 'Revise the plan' });
      expect(runtimeRow(e.conn, ids.s1)).toEqual({});
    }
  });

  describe('a run keeps the models its workflow had when it started, until the host sends or the owner retries with newer ones', () => {
    const stale = reviewing([{ runner: 'codex', model: 'gpt-4' }]);
    /** The host pushes `flow` with codex's `models` in its catalog. */
    const push = (e: Engine, flow: Workflow, models: string[]) => e.session.receive({
      type: 'snapshot.workflows', workflows: [...WORKFLOWS.filter((each) => each.slug !== flow.slug), flow],
      catalog: [{ runner: 'claude', model: 'opus', available: true }, ...models.map((model) => ({ runner: 'codex' as const, model, available: true }))],
    });
    const reviewModels = (e: Engine): string[] =>
      (JSON.parse((e.conn.prepare('SELECT pipeline_json AS json FROM runs').get() as { json: string }).json) as Workflow).steps
        .find((step) => step.step_name === 'review')!.models.map((slot) => slot.model);
    /** A slice running its build on `stale`, stopped there, with the host no longer offering gpt-4. */
    const stoppedOnStale = async (e: Engine): Promise<void> => {
      await push(e, stale, ['gpt-4']);
      await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
      await until(() => running(e, 'build'));
      await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never });
    };

    test('retry refreshes them, so a slice stopped before its reviewer was fixed reviews on the fixed one', async () => {
      const e = await engine(project({ s1: 'reviewing' }), { build: ['hang'] });
      await e.connect();
      await stoppedOnStale(e);
      await push(e, reviewing(), ['gpt-5']);
      expect(reviewModels(e)).toEqual(['gpt-4']);

      await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
      await until(() => state(e, 's1') === 'completed');

      expect(reviewModels(e)).toEqual(['gpt-5']);
    });

    test('a new workflow push frees a slice held for lack of a model, with no retry or put back', async () => {
      const e = await engine(project({ s1: 'reviewing' }), { build: ['hang'] });
      await e.connect();
      await stoppedOnStale(e);
      await push(e, stale, []);
      await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
      await until(() => sliceRow(e.conn, ids.s1).hold?.code === 'no_model');
      expect(sliceRow(e.conn, ids.s1).step).toBe('review');

      await push(e, reviewing(), ['gpt-5']);
      await until(() => state(e, 's1') === 'completed');

      expect(reviewModels(e)).toEqual(['gpt-5']);
      expect(e.calls.filter((call) => call === 'review')).toHaveLength(1);
    });
  });

  test.each([
    ['with retries left', capped.slug],
    ['on the last allowed attempt', cappedWithoutRetries.slug],
  ])('reports a budget hold to the rail %s and gives an explicit retry a fresh budget', async (_case, slug) => {
    const costly = { outcome: 'failed', summary: 'Broke', usage: { inputTokens: 10, outputTokens: 10, costUsd: 1.5 } } as const;
    const e = await engine(project({ s1: slug }), { build: [costly] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'build', hold: { code: 'escalation_exhausted', detail: { budgetCapReached: true, lastError: 'Budget cap 1 reached: spent 1.5' } } });
    expect(workRailSource(e.conn).load().active[0]?.budgetCapReached).toBe(true);

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls).toEqual(['build', 'build', 'merge']);
  });

  test('a replan no slot can run now waits on quota without being dispatched, and goes on by itself once the quota has room', async () => {
    const e = await engine(project({ s1: 'replanning' }), { review: ['hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await standOnReplan(e, ids.s1);
    await e.connect(100);
    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'active', step: 'replan', hold: { code: 'quota' } });
    expect(e.calls).toEqual(['build', 'review']);

    await e.connect(0);
    // The replan ends the run, whose teardown runs real git: wait on the poll phase too.
    await until(() => state(e, 's1') === 'completed', true);
    expect(e.calls.slice(2)).toEqual(['replan', 'build', 'review', 'merge']);
  });

  test('revert adds a revert slice for a finished slice only', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs' }));
    e.conn.prepare("UPDATE slices SET state = 'completed' WHERE id = ?").run(ids.s1);

    const { sliceId } = await rpc(e, 'pipeline.revert', { sliceId: ids.s1 as never });

    expect(e.conn.prepare('SELECT title, slice_kind AS kind, state FROM slices WHERE id = ?').get(sliceId))
      .toEqual({ title: 'Revert: Slice s1', kind: 'revert', state: 'planned' });
    await expect(rpc(e, 'pipeline.revert', { sliceId: ids.s2 as never })).rejects.toThrow(/only a finished slice/);
  });

  test('project-wide build-ready queues milestone slices only, leaving planned and put-back quick tasks alone', async () => {
    const e = await engine(project({ s1: 'docs' }));
    const store = new RoadmapStore(e.conn, () => 1);
    for (const id of [ids.s2, ids.s3]) store.createQuickTask({ id, title: 'Quick', intent: 'Fix it' });
    await e.connect(100);
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s3 as never });
    await rpc(e, 'pipeline.putBack', { sliceId: ids.s3 as never, reason: 'Later' });

    expect(await rpc(e, 'pipeline.build', { target: 'ready' })).toEqual({ queued: [ids.s1] });
    expect([state(e, 's2'), state(e, 's3')]).toEqual(['planned', 'planned']);
  });

  test('archived milestones are history: build-ready skips them, targeted builds refuse them, and a revert never lands in one', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs', s3: 'docs' }));
    const [archived, live] = ['00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a3'];
    e.conn.db.exec(`INSERT INTO milestones (id, title, position, archived_at, created_at, updated_at) VALUES ('${archived}', 'Old', 2, 5, 1, 1);
      INSERT INTO milestones (id, title, position, created_at, updated_at) VALUES ('${live}', 'Next', 3, 1, 1);
      UPDATE slices SET milestone_id = '${live}' WHERE id = '${ids.s3}';
      UPDATE slices SET state = 'completed' WHERE id = '${ids.s1}';
      UPDATE milestones SET archived_at = 5 WHERE id = '${M1}';`);

    await expect(rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never })).rejects.toThrow(/"Engine" is archived/);
    await expect(rpc(e, 'pipeline.build', { target: 'ready', milestoneId: M1 as never })).rejects.toThrow(/"Engine" is archived/);
    expect(await rpc(e, 'pipeline.build', { target: 'ready' })).toEqual({ queued: [ids.s3] });
    expect(state(e, 's2')).toBe('planned');

    const { sliceId } = await rpc(e, 'pipeline.revert', { sliceId: ids.s1 as never });
    expect(e.conn.prepare('SELECT milestone_id AS home FROM slices WHERE id = ?').get(sliceId)).toEqual({ home: live });
  });

  test('an archived slice is history: build-ready skips it, a targeted build refuses it until restored, and archiving a queued one needs stopIfActive, which unqueues it', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs' }));
    await rpc(e, 'roadmap.archiveSlice', { sliceId: ids.s2 as never, archived: true });
    await expect(rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never })).rejects.toThrow(/is archived: restore it/);
    expect(await rpc(e, 'pipeline.build', { target: 'ready' })).toEqual({ queued: [ids.s1] });
    expect(state(e, 's2')).toBe('planned');

    await rpc(e, 'roadmap.archiveSlice', { sliceId: ids.s2 as never, archived: false });
    expect(await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never })).toEqual({ queued: [ids.s2] });
    await expect(rpc(e, 'roadmap.archiveSlice', { sliceId: ids.s2 as never, archived: true })).rejects.toThrow(/only a planned, completed or released/);
    await rpc(e, 'roadmap.archiveSlice', { sliceId: ids.s2 as never, archived: true, stopIfActive: true });
    expect(e.conn.prepare('SELECT state, archived_at IS NOT NULL AS archived FROM slices WHERE id = ?').get(ids.s2)).toEqual({ state: 'planned', archived: 1 });
  });

  test('a dual review only one of whose two slots can run now waits on quota without being dispatched, and goes on once the quota has room', async () => {
    const e = await engine(project({ s1: 'dual-on-codex' }));
    await e.connect(100);
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'active', step: 'review', hold: { code: 'quota' } });
    expect(e.calls).toEqual(['build']);

    await e.connect(0);
    await until(() => state(e, 's1') === 'completed');
    expect(e.calls.slice(1)).toEqual(['review', 'review', 'merge']);
  });

  test('slices waiting on usage go on by themselves once the quota has room again', async () => {
    const e = await engine(project({ s1: 'docs' }));
    await e.connect(100);
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'queued', hold: { code: 'quota' } });

    await e.connect(0);
    await until(() => state(e, 's1') === 'completed');
  });

  test('a restarted engine ends the step the old one left running and builds the slice to the end', async () => {
    const dir = project({ s1: 'docs' });
    const before = await engine(dir, { build: ['hang'] });
    await before.connect();
    await rpc(before, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(before, 'build'));

    // A legacy coordinated run the old engine left running is closed by the same recovery, with no worker mail.
    const plan = JSON.stringify({ coordinated: true, specPath: null, tasks: [{ id: 'r-c/t1', title: 'Task 1', spec: 'Do', role: 'build', dependsOn: [], state: 'running', dispatchId: 'd-c' }] });
    seedPrimaryLead(before.conn, 'lead-rec', { model: 'opus' });
    before.conn.db.exec(`INSERT INTO runs (id, slice_id, lead_session_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('r-c', NULL, 'lead-rec', 'Coord', '${plan}', 'running', 1, 1);
      INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at) VALUES ('d-c', 'r-c', 'r-c/t1', 'agent', 'build', 1, 'running', 1, 1);`);
    before.crash();
    const after = await engine(dir);
    await after.connect();
    await until(() => state(after, 's1') === 'completed');

    expect(after.conn.prepare("SELECT attempt, outcome FROM step_dispatches WHERE step_name = 'build' ORDER BY attempt").all())
      .toEqual([{ attempt: 1, outcome: 'interrupted' }, { attempt: 2, outcome: 'succeeded' }]);
    expect(after.calls).toEqual(['build', 'merge']);
    expect(after.conn.prepare("SELECT state, ended_at IS NOT NULL AS ended FROM runs WHERE id = 'r-c'").get()).toEqual({ state: 'stopped', ended: 1 });
    expect(after.conn.prepare("SELECT outcome FROM step_dispatches WHERE id = 'd-c'").get()).toEqual({ outcome: 'interrupted' });
    expect(after.conn.prepare('SELECT run_id, body FROM agent_mail').all()).toEqual([
      { run_id: null, body: expect.stringContaining('Milestone "Engine" is complete') },
    ]);
  });

  test('remote-startup-cleanup: a starting engine sweeps the job folders and private job refs a killed one left', async () => {
    const dir = project({});
    sh(dir, 'init', '--quiet');
    sh(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'one');
    sh(dir, 'update-ref', 'refs/relay/job/left-over', 'HEAD');
    sh(dir, 'update-ref', 'refs/relay/pre-resolve/r1', 'HEAD');
    mkdirSync(join(dir, 'worker-jobs', 'left-over'), { recursive: true });
    writeFileSync(join(dir, 'worker-jobs', 'left-over', '.env'), 'SECRET=1');

    await engine(dir);

    expect(existsSync(join(dir, 'worker-jobs'))).toBe(false);
    expect(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/relay')).toBe('refs/relay/pre-resolve/r1');
  });

  test('a merge held after losing its worker twice lets the slice behind it in the merge queue land', async () => {
    const lined = (e: Engine): number => (e.conn.prepare('SELECT count(merge_queue_seq) AS n FROM pipeline_runtime').get() as { n: number }).n;
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const merge: StepAdapters['merge'] = { run: async ({ sliceId }) => {
      if (sliceId !== ids.s1) return { outcome: 'succeeded' };
      await opened;
      throw new RemoteJobError('The worker was lost', true);
    } };
    const e = await engine(project({ s1: 'docs', s2: 'docs' }), {}, undefined, undefined, { merge });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => lined(e) === 1);
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => lined(e) === 2);

    open();
    await until(() => state(e, 's2') === 'completed');
    expect(e.conn.prepare('SELECT hold_code AS code FROM slices WHERE id = ?').get(ids.s1)).toEqual({ code: 'owner_requested' });
  });

  test('drain ends the step in flight as interrupted, counting no failure, and the next engine builds the slice to the end', async () => {
    const dir = project({ s1: 'docs' });
    const before = await engine(dir, { build: ['hang'] });
    await before.connect();
    await rpc(before, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(before, 'build'));

    await before.session.drain();
    expect(before.conn.db.isOpen).toBe(false);
    expect(before.sent.at(-1)).toEqual({ type: 'lifecycle.drained' });

    const after = await engine(dir);
    await after.connect();
    await until(() => state(after, 's1') === 'completed');

    expect(after.conn.prepare("SELECT attempt, outcome FROM step_dispatches WHERE step_name = 'build' ORDER BY attempt").all())
      .toEqual([{ attempt: 1, outcome: 'interrupted' }, { attempt: 2, outcome: 'succeeded' }]);
    expect(after.conn.prepare('SELECT retry_count AS retries, failure_count AS failures FROM pipeline_runtime').get()).toEqual({ retries: 0, failures: 0 });
  });
});

describe('liveAdapters', () => {
  test('a bugfix slice is built in its worktree, its check recorded in check_runs, approved by a reviewer on another family, and landed on main', async () => {
    const e = await engine(project({ s1: 'bugfix' }), {}, NO_DEPLOYMENT);
    e.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f feature.txt')").run();
    await e.connect();

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => releaseState(e) === 'awaiting_gate', true);

    expect(read(e.repo, 'feature.txt')).toBe(`built by ${ids.s1}\n`);
    expect(e.conn.prepare("SELECT c.command, c.outcome, d.step_name AS step FROM check_runs AS c JOIN step_dispatches AS d ON d.id = c.dispatch_id").all())
      // This build leaves its work uncommitted, so the merge commits it and checks it before landing.
      .toEqual([{ command: 'test -f feature.txt', outcome: 'passed', step: 'merge' }]);
    // ACP permission requests auto-approve, and the reviewer still records its verdict via relay-mcp; the release_notes
    // agent then runs on the same runner, whose worker session is refused the reviewer-only `verdict` tool.
    const approved = { outcome: { outcome: 'selected', optionId: 'yes' } };
    expect(e.heard).toEqual([
      approved, { ok: true, value: { verdict: 'approve' } },
      approved, { ok: false, unknownTool: true, error: 'verdict is not available to this session' },
    ]);
    // the reviewer's summary outlives the end of its step
    expect(e.conn.prepare("SELECT runner_kind AS runner, verdict, summary FROM step_dispatches WHERE step_name = 'review'").all())
      .toEqual([{ runner: 'codex', verdict: 'approve', summary: 'Reads well.' }]);
    expect(state(e, 's1')).toBe('completed');
  });

  // Under the other delivery modes a quick task opens its own pull request: `merge-queue.test.ts`.
  test('a quick task with no checks is built, checked and landed on main without a hold', async () => {
    const dir = project({});
    const e = await engine(dir, {}, NO_DEPLOYMENT);
    e.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f feature.txt')").run();
    new RoadmapStore(e.conn, () => 1).createQuickTask({ id: ids.s1, title: 'Quick', intent: 'Add the file' });
    await e.connect();

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => state(e, 's1') === 'completed' || sliceRow(e.conn, ids.s1).hold !== null, true);

    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'completed', hold: null });
    expect(read(e.repo, 'feature.txt')).toBe(`built by ${ids.s1}\n`);
    expect(e.conn.prepare(`SELECT listener FROM event_deliveries JOIN domain_events USING (event_id)
      WHERE kind = 'slice.completed' ORDER BY listener`).all()).toEqual([{ listener: 'lead' }]);
  });

  test('release.landMilestone rebases a milestone branch onto a moved main, retests it with the project check, lands it, and prepares its milestone release', async () => {
    const dir = project({ s1: 'docs' });
    const e = await engine(dir, {}, NO_DEPLOYMENT);
    e.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f m.txt -a -f other.txt')").run();
    await e.connect();
    const worktrees = new Worktrees(e.conn, { repoDir: e.repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    const { branch, worktree } = await ensureMilestoneBranch(e.conn, worktrees, { id: M1, code: 'M1', branchName: null });
    const { routes, architecture } = scheduledAudit(e.conn, dir, e.repo, e.blobs);
    const tip = commit(worktree.path, { 'm.txt': 'm', 'packages/web/src/screens/Home.ts': 'export const landed = true;' }, 'milestone work');
    commit(e.repo, { 'other.txt': 'o' }, 'main moved');
    e.conn.prepare("UPDATE slices SET state = 'completed', landed_branch = ?, landed_to = ? WHERE id = ?").run(branch, tip, ids.s1);

    expect(await rpc(e, 'release.landMilestone', { milestoneId: M1 as never })).toEqual({ mode: 'direct', prUrl: null, prNumber: null });
    expect([read(e.repo, 'm.txt'), sh(e.repo, 'log', '-1', '--format=%s', 'main'), sh(e.repo, 'branch', '--list', branch)]).toEqual(['m', 'milestone work', '']);
    expect(e.conn.prepare('SELECT landed_branch AS landed FROM slices WHERE id = ?').get(ids.s1)).toEqual({ landed: 'main' });
    expect(pipelineFacts(e.conn).filter(row => row.kind === 'milestone.target_reached')).toHaveLength(1);
    const audits = () => e.conn.prepare("SELECT state FROM event_deliveries WHERE listener = 'audit:milestone_completed'").all();
    expect(audits()).toEqual([{ state: 'pending' }]);
    await dispatchPending(e.conn, e.blobs, routes);
    expect(audits()).toEqual([{ state: 'delivered' }]);
    expect(architecture.railState()).toMatchObject({ state: 'queued' });
    await architecture.close();
    await until(() => releaseState(e) === 'awaiting_gate', true);
    expect(e.conn.prepare('SELECT milestone_id AS milestoneId FROM releases').get()).toEqual({ milestoneId: M1 });
  });

  test('release.landMilestone is single-flight per milestone', async () => {
    const dir = project({ s1: 'docs' });
    const e = await engine(dir, {}, NO_DEPLOYMENT);
    e.conn.prepare("INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f m.txt -a -f other.txt')").run();
    await e.connect();
    const worktrees = new Worktrees(e.conn, { repoDir: e.repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    const { branch, worktree } = await ensureMilestoneBranch(e.conn, worktrees, { id: M1, code: 'M1', branchName: null });
    const tip = commit(worktree.path, { 'm.txt': 'm' }, 'milestone work');
    commit(e.repo, { 'other.txt': 'o' }, 'main moved');
    e.conn.prepare("UPDATE slices SET state = 'completed', landed_branch = ?, landed_to = ? WHERE id = ?").run(branch, tip, ids.s1);

    // Without the guard the second call would find the branch already landed and tidied away, and be refused.
    const both = await Promise.all([1, 2].map(() => rpc(e, 'release.landMilestone', { milestoneId: M1 as never })));
    expect(both).toEqual([{ mode: 'direct', prUrl: null, prNumber: null }, { mode: 'direct', prUrl: null, prNumber: null }]);
    expect(sh(e.repo, 'log', '--format=%s', '-2', 'main')).toBe('milestone work\nmain moved');
  });

  /** A milestone branch with one commit and a moved main, checked by `check`. */
  async function milestoneToLand(check: string, github?: RunCommand, withLead = true, slices: Parameters<typeof project>[0] = { s1: 'docs' }) {
    const dir = project(slices);
    const e = await engine(dir, {}, NO_DEPLOYMENT, undefined, {}, github);
    e.conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(check);
    await e.connect();
    const worktrees = new Worktrees(e.conn, { repoDir: e.repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    const { branch, worktree } = await ensureMilestoneBranch(e.conn, worktrees, { id: M1, code: 'M1', branchName: null });
    const tip = commit(worktree.path, { 'm.txt': 'm' }, 'milestone work');
    commit(e.repo, { 'other.txt': 'o' }, 'main moved');
    e.conn.prepare("UPDATE slices SET state = 'completed', landed_branch = ?, landed_to = ? WHERE id = ?").run(branch, tip, ids.s1);
    if (withLead) seedPrimaryLead(e.conn, 'lead', { model: 'opus', state: 'open' });
    return { e, branch, worktree };
  }

  test.each([
    ['test -f m.txt -a -f other.txt', 'succeeded', /^Landed on the target branch \(commits [0-9a-f]{12}\.\.[0-9a-f]{12}\)\.$/],
    ['false', 'failed', /^Landing failed: Tests failed after rebasing/],
  ])('an async direct landing answers at once and records %s quietly', async (check, status, outcome) => {
    const github = fakeGitHub(args => args.startsWith('pr list --state all') ? { ok: false, reason: 'offline' } : undefined);
    const { e } = await milestoneToLand(check, github.run, true, { s1: 'docs', s2: 'docs' });
    addOrigin(join(e.repo, '..'), e.repo);
    e.conn.prepare("UPDATE slices SET pr_number = 9, pr_state = 'open' WHERE id = ?").run(ids.s2);

    const started = { mode: 'direct', started: true, prUrl: null, prNumber: null };
    expect(await rpc(e, 'release.landMilestone', { milestoneId: M1 as never, async: true })).toEqual(started);
    expect(await rpc(e, 'release.landMilestone', { milestoneId: M1 as never, async: true })).toEqual(started);
    const joined = rpc(e, 'release.landMilestone', { milestoneId: M1 as never });
    if (status === 'failed') await expect(joined).rejects.toThrow('Tests failed after rebasing');
    else await joined;

    expect(e.conn.prepare('SELECT landing_status AS status, landing_message AS message FROM milestones WHERE id = ?').get(M1))
      .toEqual({ status, message: expect.stringMatching(outcome) as string });
    expect(e.conn.prepare('SELECT 1 FROM agent_mail').all()).toEqual([]);
  });

  test('a direct landing can detach from a running request without a Lead chat', async () => {
    const { e } = await milestoneToLand('false', undefined, false);
    const joined = e.pipeline.handlers['release.landMilestone']({ milestoneId: M1 as never });
    await expect(e.pipeline.handlers['release.landMilestone']({ milestoneId: M1 as never, async: true })).resolves.toMatchObject({ started: true });
    await expect(joined).rejects.toThrow('Tests failed after rebasing');
    expect(e.conn.prepare('SELECT landing_status FROM milestones WHERE id = ?').get(M1)).toEqual({ landing_status: 'failed' });
  });

  test('an async landing as a pull request answers its URL at once, also to a call that asked for a direct one meanwhile', async () => {
    const github = fakeGitHub((args) => (args === 'auth status' ? { ok: true, stdout: '' } : args.startsWith('pr list') ? { ok: true, stdout: '[]' }
      : args.startsWith('pr create') ? { ok: true, stdout: 'https://github.com/o/r/pull/5\n' } : undefined));
    const { e, worktree } = await milestoneToLand('false', github.run);
    sh(worktree.path, 'merge', '--no-edit', 'main');
    addOrigin(join(e.repo, '..'), e.repo);

    const land = (mode: 'direct' | 'pull_request') => rpc(e, 'release.landMilestone', { milestoneId: M1 as never, mode, async: true });
    const opened = { mode: 'pull_request', prUrl: 'https://github.com/o/r/pull/5', prNumber: 5 };
    expect(await Promise.all([land('pull_request'), land('direct')])).toEqual([opened, opened]);
    expect(e.conn.prepare('SELECT 1 FROM agent_mail').all()).toEqual([]);
  });

  /** GitHub reporting pull request 5 merged, as the `main` and the milestone branch in `at.repo` stand. */
  const merged5 = (at: { repo?: string } = {}) => fakeGitHub((args) => (args.startsWith('pr list --state all')
    ? { ok: true, stdout: JSON.stringify([{ number: 5, url: 'u5', state: 'MERGED', headRefName: 'M1/engine', baseRefName: 'main', ...(at.repo ? { headRefOid: sh(at.repo, 'rev-parse', 'M1/engine'), mergeCommit: { oid: sh(at.repo, 'rev-parse', 'main') } } : {}) }]) } : undefined));
  const openPr = (e: Engine): void => void e.conn.prepare("UPDATE milestones SET pr_number = 5, pr_url = 'u5', pr_state = 'open' WHERE id = ?").run(M1);

  test('landing a milestone whose pull request GitHub already merged settles it without testing again', async () => {
    const at: { repo?: string } = {};
    const { e, branch } = await milestoneToLand('false', merged5(at).run);
    at.repo = e.repo;
    openPr(e);

    expect(await rpc(e, 'release.landMilestone', { milestoneId: M1 as never, async: true }))
      .toEqual({ mode: 'pull_request', prUrl: 'u5', prNumber: 5, alreadyMerged: true });
    expect(sh(e.repo, 'branch', '--list', branch)).toBe('');
    expect(e.conn.prepare('SELECT count(*) AS n FROM check_runs').get()).toEqual({ n: 0 });
  });

  test.each(['direct', 'pull_request'] as const)('a merged milestone pull request the local target cannot take yet is never landed again (%s)', async (mode) => {
    let list: ReturnType<Parameters<typeof fakeGitHub>[0]>;
    const github = fakeGitHub((args) => (args === 'auth status' ? { ok: true, stdout: '' } : args.startsWith('pr list --state all') ? list : undefined));
    const { e, branch } = await milestoneToLand('true', github.run);
    addOrigin(join(e.repo, '..'), e.repo);
    const main = sh(e.repo, 'rev-parse', 'main');
    const squash = commit(e.repo, { 'm.txt': 'm' }, 'squashed on GitHub');
    sh(e.repo, 'push', '--quiet', 'origin', 'main');
    sh(e.repo, 'reset', '--hard', '--quiet', main);
    writeFileSync(join(e.repo, 'm.txt'), 'local edit');
    list = { ok: true, stdout: JSON.stringify([{ number: 5, url: 'u5', state: 'MERGED', headRefName: branch, baseRefName: 'main', headRefOid: sh(e.repo, 'rev-parse', branch), mergeCommit: { oid: squash } }]) };
    openPr(e);
    const land = () => rpc(e, 'release.landMilestone', { milestoneId: M1 as never, mode });

    await expect(land()).rejects.toThrow(/Pull request #5 is merged on GitHub, but local main does not hold .* commit or discard them, then retry/);
    // GitHub out of reach afterwards does not make it land either.
    list = { ok: false, reason: 'offline' };
    await expect(land()).rejects.toThrow('Pull request #5 is merged on GitHub');

    expect(github.calls.filter((call) => /^(git push|gh pr create)/.test(call))).toEqual([]);
    expect(sh(e.repo, 'rev-parse', 'main')).toBe(main);
    expect(e.conn.prepare('SELECT pr_number AS number, pr_state AS state, branch_name AS branch FROM milestones WHERE id = ?').get(M1)).toEqual({ number: 5, state: 'open', branch });
  });

  test('cutting a train first settles the pull requests GitHub has merged', async () => {
    // A second slice still to build keeps the sync from completing the milestone, which would prepare its release itself.
    const at: { repo?: string } = {};
    const { e } = await milestoneToLand('false', merged5(at).run, true, { s1: 'docs', s2: 'docs' });
    at.repo = e.repo;
    e.conn.prepare("UPDATE slices SET pr_number = 5, pr_state = 'open' WHERE id = ?").run(ids.s1);

    await rpc(e, 'release.cut', {});

    expect(e.conn.prepare('SELECT pr_state AS state, landed_branch AS landed FROM slices WHERE id = ?').get(ids.s1)).toEqual({ state: 'merged', landed: 'main' });
  });

  test.each([
    ['MERGED', 'auto_on_milestone', 'merged', true],
    ['MERGED', 'manual', 'merged', false],
    ['CLOSED', 'auto_on_milestone', 'closed', false],
  ] as const)('a verified host handoff settles a slice pull request GitHub reports %s under %s releases', async (gh, policy, settled, releases) => {
    let offline = releases;
    const pulls: unknown[] = [];
    const github = fakeGitHub((args) => {
      if (!args.startsWith('pr list --state all')) return;
      return offline ? { ok: false, reason: 'offline' } : { ok: true, stdout: JSON.stringify(pulls) };
    });
    const { e } = await milestoneToLand('false', github.run);
    addOrigin(join(e.repo, '..'), e.repo);
    const before = sh(e.repo, 'rev-parse', 'main');
    // GitHub squashed the pull request onto origin's main; the local target has not seen it yet.
    const squash = commit(e.repo, { 'm.txt': 'm' }, 'squashed on GitHub');
    sh(e.repo, 'push', '--quiet', 'origin', 'main');
    sh(e.repo, 'reset', '--hard', '--quiet', before);
    pulls.push({ number: 5, url: 'u5', state: gh, headRefName: 'h', baseRefName: 'main', ...(gh === 'MERGED' ? { headRefOid: sh(e.repo, 'rev-parse', 'M1/engine'), mergeCommit: { oid: squash } } : {}) });
    e.conn.prepare('DROP TRIGGER gate_waits').run();
    e.conn.prepare('UPDATE project_settings SET release_policy = ? WHERE id = 1').run(policy);
    e.conn.prepare("UPDATE slices SET state = 'queued', pr_number = 5, pr_url = 'https://github.com/O/R/pull/5', pr_state = 'open' WHERE id = ?").run(ids.s1);
    const runner = testRunner(e.conn, scriptedAdapters().adapters);
    runner.start(ids.s1, docs);
    await runner.run(ids.s1);
    const completed = ['slice.completed', 'milestone.completed'];
    expect(pipelineFacts(e.conn).map(row => row.kind)).toEqual(completed);

    const pull = { type: 'handoff.pull', repo: 'o/r', prNumber: 5, generation: 3 } as const;
    const deliver = async (outcome: string) => {
      const start = e.sent.length;
      await e.session.receive(pull);
      expect(e.sent.slice(start).filter(message => message.type === 'handoff.pullAck')).toEqual([{ ...pull, type: 'handoff.pullAck', outcome }]);
    };
    if (releases) {
      await deliver('pending');
      offline = false;
      writeFileSync(join(e.repo, 'm.txt'), 'local edit');
      await deliver('pending');
      rmSync(join(e.repo, 'm.txt'));
    }
    await deliver('reconciled');
    await deliver('unlinked');
    expect(pipelineFacts(e.conn).map(row => row.kind)).toEqual([
      ...completed, ...(settled === 'merged' ? ['pr.merged', 'milestone.target_reached'] : ['pr.closed']),
    ]);

    expect(e.conn.prepare('SELECT pr_state AS state FROM slices WHERE id = ?').get(ids.s1)).toEqual({ state: settled });
    expect(sh(e.repo, 'rev-parse', 'main')).toBe(settled === 'merged' ? squash : before);
    if (releases) await until(() => releaseState(e) !== undefined, true);
    expect(e.conn.prepare('SELECT milestone_id AS milestoneId FROM releases').all()).toEqual(releases ? [{ milestoneId: M1 }] : []);
  });

  test('open pull requests are settled on a timer, which asks GitHub nothing while none are open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const at: { repo?: string } = {};
      const github = merged5(at);
      const { e } = await milestoneToLand('false', github.run);
      at.repo = e.repo;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(github.calls).toEqual([]);

      openPr(e);
      await vi.advanceTimersByTimeAsync(45_000);
      await until(() => (e.conn.prepare('SELECT pr_state AS state FROM milestones WHERE id = ?').get(M1) as { state: string }).state === 'merged', true);
      await e.pipeline.close();
    } finally { vi.useRealTimers(); }
  });

  test('close waits for a milestone landing in flight to abort and put its worktree back on its branch, then refuses new landings', async () => {
    const dir = project({ s1: 'docs' });
    const e = await engine(dir, {}, NO_DEPLOYMENT);
    // The retest holds detached until the engine closes and the abort ends it.
    e.conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(`touch '${join(dir, 'retesting')}' && sleep 30`);
    await e.connect();
    const worktrees = new Worktrees(e.conn, { repoDir: e.repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    const { branch, worktree } = await ensureMilestoneBranch(e.conn, worktrees, { id: M1, code: 'M1', branchName: null });
    const tip = commit(worktree.path, { 'm.txt': 'm' }, 'milestone work');
    commit(e.repo, { 'other.txt': 'o' }, 'main moved');
    e.conn.prepare("UPDATE slices SET state = 'completed', landed_branch = ?, landed_to = ? WHERE id = ?").run(branch, tip, ids.s1);

    const order: string[] = [];
    // Straight to the handler: the rpc layer's own promise hops would blur the order against close().
    const landing = e.pipeline.handlers['release.landMilestone']({ milestoneId: M1 as never }).then(() => 'landed', () => 'aborted').then((end) => order.push(end));
    await until(() => read(dir, 'retesting') !== null, true);
    await e.pipeline.close().then(() => order.push(`closed on ${sh(worktree.path, 'symbolic-ref', '-q', 'HEAD')}`));
    await landing;

    expect(order).toEqual(['aborted', `closed on refs/heads/${branch}`]);
    await expect(e.pipeline.handlers['release.landMilestone']({ milestoneId: M1 as never })).rejects.toThrow('This project is shutting down');
  });

  test('close stops the install of a lost milestone worktree a landing is restoring, keeping the branch', async () => {
    const dir = project({ s1: 'docs' });
    const e = await engine(dir, {}, NO_DEPLOYMENT);
    await e.connect();
    const worktrees = new Worktrees(e.conn, { repoDir: e.repo, mainBranch: 'main', worktreeRoot: join(dir, 'worktrees') });
    const { branch, worktree } = await ensureMilestoneBranch(e.conn, worktrees, { id: M1, code: 'M1', branchName: null });
    const tip = commit(worktree.path, { 'm.txt': 'm' }, 'milestone work');
    e.conn.prepare("UPDATE slices SET state = 'completed', landed_branch = ?, landed_to = ? WHERE id = ?").run(branch, tip, ids.s1);
    rmSync(worktree.path, { recursive: true });
    e.conn.transaction(() => writeSetup(e.conn, { workspaceCommand: `touch '${join(dir, 'installing')}'; sleep 30` }));

    const landing = e.pipeline.handlers['release.landMilestone']({ milestoneId: M1 as never }).then(() => 'landed', () => 'aborted');
    await until(() => read(dir, 'installing') !== null, true);
    await e.pipeline.close();

    expect(await landing).toBe('aborted');
    expect([read(worktree.path, 'm.txt'), sh(e.repo, 'rev-parse', branch)]).toEqual([null, tip]);
  });

  test('put back and drain end a live step\'s runner before its worktree is removed or the database closed', async () => {
    const events: string[] = [];
    const e = await engine(project({ s1: 'bugfix', s2: 'bugfix' }), {}, NO_DEPLOYMENT, events);
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => events.at(-1) === 'prompted', true);

    await rpc(e, 'pipeline.putBack', { sliceId: ids.s1 as never, reason: 'Wrong plan' });
    expect(events).toEqual(['prompted', 'exited', 'worktree removed']);

    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s2 as never });
    await until(() => events.at(-1) === 'prompted', true);
    await e.session.drain();
    expect(events).toEqual(['prompted', 'exited', 'worktree removed', 'prompted', 'exited']);
  });

  test('a registry release is refused, left for relay-docker to build on the server', async () => {
    const dir = project({});
    const conn = openProjectDatabase(join(dir, 'project.db'), () => 1);
    const recipe = { kind: 'registry', registry: 'ghcr.io', image: 'relay' } as const;
    // The recipe the release pinned when it was prepared is the one published, not whatever is saved now.
    conn.prepare("INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('r1', ?, 'k', 'R', ?, 'pending', 1, 1)")
      .run(M1, JSON.stringify(recipe));
    const { release } = live(conn, new BlobStore(join(dir, 'blobs')), dir, NO_DEPLOYMENT,
      () => ({ workflows: null, agents: null, quota: null, config: null }));
    await expect(release.publish.publish({ idempotencyKey: 'k', version: '1.0.0', notes: '', signal: new AbortController().signal }))
      .rejects.toThrow(/built by relay-docker/);
    conn.db.close();
  });

  test('named stop actors write hold reasons, close runs on stop, and reopen them on retry', async () => {
    const e = await engine(project({ s1: 'docs', s2: 'docs' }), { build: ['hang', 'hang', 'hang', 'ok', 'hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'build'));

    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never, actor: 'lead' });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'active', hold: { code: 'stopped', reason: 'Stopped by Lead' } });
    expect(e.conn.prepare('SELECT state, ended_at IS NOT NULL AS ended FROM runs WHERE slice_id = ?').get(ids.s1)).toEqual({ state: 'stopped', ended: 1 });

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'build'));
    expect(e.conn.prepare('SELECT state, ended_at FROM runs WHERE slice_id = ?').get(ids.s1)).toEqual({ state: 'active', ended_at: null });

    await rpc(e, 'pipeline.stop', { target: 'slice', sliceId: ids.s1 as never, actor: 'relay' });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ hold: { code: 'stopped', reason: 'Stopped by Relay' } });

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, 'build'));
    // slice_run stop passes actor: 'lead'
    const pTools = composeTools(pipelineTools({
      conn: e.conn, repoDir: e.repo, blobs: e.blobs, recordsDir: join(e.repo, 'records'), pipeline: e.pipeline.handlers,
      chats: {} as never, host: () => Promise.resolve({}),
    }));
    const caller = { role: 'lead' as const, sessionId: '00000000-0000-4000-8000-00000000000f', dispatchId: null };
    await pTools.slice_run!({ action: 'stop', sliceId: ids.s1 }, caller);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ hold: { code: 'stopped', reason: 'Stopped by Lead' } });
  });

  test('relay_health openRuns filters finished/stopped runs and flags stale 0-dispatch runs; a stopped slice\'s copy is not leaked', async () => {
    const dir = project({ s1: 'docs', s2: 'docs', s3: 'docs' });
    const e = await engine(dir);
    const now = 1_000_000;
    e.conn.db.exec(`
      UPDATE slices SET state = 'active' WHERE id = '${ids.s1}';
      UPDATE slices SET state = 'completed' WHERE id = '${ids.s2}';
      UPDATE slices SET state = 'active', hold_code = 'stopped', hold_message = 'Stopped by Lead', hold_since = 1 WHERE id = '${ids.s3}';
      INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES
        ('r-stale', '${ids.s1}', 'Stale run', '{}', 'active', ${now - 11 * 60_000}, ${now - 11 * 60_000}, NULL),
        ('r-fresh', NULL, 'Fresh coord', '{}', 'active', ${now - 2 * 60_000}, ${now - 2 * 60_000}, NULL),
        ('r-state-stopped', NULL, 'State stopped', '{}', 'stopped', ${now - 20 * 60_000}, ${now - 20 * 60_000}, NULL),
        ('r-slice-done', '${ids.s2}', 'Done slice', '{}', 'active', ${now - 20 * 60_000}, ${now - 20 * 60_000}, NULL),
        ('r-slice-stopped', '${ids.s3}', 'Stopped slice', '{}', 'active', ${now - 20 * 60_000}, ${now - 20 * 60_000}, NULL),
        ('r-stopped-kept', '${ids.s3}', 'Stopped, kept for retry', '{}', 'stopped', ${now - 20 * 60_000}, ${now - 20 * 60_000}, ${now - 20 * 60_000}),
        ('r-ended', NULL, 'Ended coord', '{}', 'completed', ${now - 20 * 60_000}, ${now - 20 * 60_000}, ${now - 20 * 60_000});
      INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES
        ('w-kept', 'r-stopped-kept', 'build', '${dir}', 'relay/s3', 'c0', 'ready', 1),
        ('w-leaked', 'r-ended', 'build', '${join(dir, 'blobs')}', 'relay/x', 'c0', 'ready', 1);
    `);
    const tools = composeTools(opsTools({
      conn: e.conn, repoDir: e.repo,
      worktrees: { remove: () => Promise.resolve() }, host: () => Promise.resolve({}), procedures: { 'git.diff': () => Promise.reject(new Error('not asked')) },
      now: () => now,
    }));
    const caller = { role: 'lead' as const, sessionId: '00000000-0000-4000-8000-00000000000f', dispatchId: null };
    const health = await tools.relay_health!({}, caller) as { openRuns: { id: string; stale: boolean }[]; leakedWorktrees: { id: string; reason: string }[] };
    // A stopped slice's copy waits for its retry; only a copy whose run truly ended is leaked.
    expect(health.leakedWorktrees.map(({ id, reason }) => ({ id, reason }))).toEqual([{ id: 'w-leaked', reason: 'ended_run' }]);
    expect(health.openRuns.map(({ id, stale }) => ({ id, stale }))).toEqual([
      { id: 'r-stale', stale: true },
      { id: 'r-fresh', stale: false },
    ]);
  });

  test('pipeline.build keeps the queuing Lead across a restart and records only the milestone completion', async () => {
    const leadId = '00000000-0000-4000-8000-00000000000f';
    const dir = project({ s1: 'docs' });
    const tools = (on: Engine) => composeTools(pipelineTools({
      conn: on.conn, repoDir: on.repo, blobs: on.blobs, recordsDir: join(on.repo, 'records'), pipeline: on.pipeline.handlers,
      chats: {} as never, host: () => Promise.resolve({}),
    }));
    const caller = { role: 'lead' as const, sessionId: leadId, dispatchId: null };
    // Lead queues s1 on an engine that dies before the slice starts: who queued it must outlive that engine.
    const before = await engine(dir);
    seedPrimaryLead(before.conn, leadId, { model: 'opus' });
    before.conn.prepare("UPDATE slices SET landed_to = 'deadbeef1234' WHERE id = ?").run(ids.s1);
    await tools(before).slice_run!({ action: 'build', sliceId: ids.s1 }, caller);
    expect(state(before, 's1')).toBe('queued');
    before.crash();

    const e = await engine(dir, { build: ['ok', 'fail'] });
    await e.connect();
    const pTools = tools(e);
    await until(() => state(e, 's1') === 'completed');

    expect(e.conn.prepare('SELECT lead_session_id AS lead FROM runs WHERE slice_id = ?').get(ids.s1)).toEqual({ lead: leadId });
    // s2 joins the milestone only now, so s1 was its last slice.
    e.conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, created_at, updated_at)
      VALUES (?, ?, ?, 2, 'docs', 'capped-no-retries', 1, 1)`).run(ids.s2, M1, 'Slice s2');
    await pTools.slice_run!({ action: 'build', sliceId: ids.s2 }, caller);
    await until(() => sliceRow(e.conn, ids.s2).hold?.code === 'escalation_exhausted');

    // Driven again (as a merge-queue wake does) while already held or completed, neither slice mails Lead a second time.
    const drive = (sliceId: string): void => (e.pipeline as unknown as { drive(id: string): void }).drive(sliceId);
    drive(ids.s1);
    drive(ids.s2);
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));

    const mail = e.conn.prepare('SELECT recipient_session_id AS toSession, kind, body FROM agent_mail ORDER BY id').all() as { toSession: string; kind: string; body: string }[];
    expect(mail).toHaveLength(1);
    expect(mail[0]).toMatchObject({ toSession: leadId, kind: 'report' });
    expect(mail[0]!.body).toContain('Slice s1');
    expect(mail[0]!.body).toContain('completed');
    expect(mail[0]!.body).toContain('deadbeef1234');
  });
});

describe('Closing summaries for Quick tasks, milestones and batches', () => {
  const ALL = { s1: 'docs', s2: 'docs', s3: 'docs' } as const;
  const BLOCKED = { outcome: 'failed' as const, summary: 'blocked', hold: { code: 'needs_decision' as const, reason: 'Which way?' } };

  async function leadEngine(slices: Parameters<typeof project>[0] = ALL, script: Parameters<typeof engine>[1] = {}, dependsOn: [Name, Name][] = []) {
    const e = await engine(project(slices, dependsOn), script);
    seedPrimaryLead(e.conn, 'lead', { model: 'opus' });
    const mail = (): string[] => (e.conn.prepare('SELECT body FROM agent_mail ORDER BY id').all() as { body: string }[]).map(({ body }) => body);
    const build = async (names: readonly Name[], leadSessionId: string | undefined = 'lead'): Promise<void> => {
      for (const name of names) {
        await e.pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: ids[name] as never, whenReady: true, ...(leadSessionId ? { leadSessionId: leadSessionId as never } : {}) });
      }
    };
    const finished = async (...names: Name[]): Promise<void> => {
      // The scripted merge never wakes the next in the merge queue, as the real one does: resuming does.
      await until(() => names.every((name) => state(e, name) !== 'queued' && state(e, name) !== 'active') || (e.pipeline.resume(), false), true);
    };
    return { e, mail, build, finished };
  }

  function standalone(e: Engine, ...names: Name[]): void {
    for (const name of names) e.conn.prepare('UPDATE slices SET milestone_id = NULL WHERE id = ?').run(ids[name]);
  }

  test('a green slice with unfinished siblings is silent', async () => {
    const { e, mail, build, finished } = await leadEngine();
    await e.connect();
    await build(['s1']);
    await finished('s1');

    expect(mail()).toEqual([]);
  });

  test('a quick task Lead queued mails Lead when it completes, with the summary of a batch it ends', async () => {
    const { e, mail, build, finished } = await leadEngine(ALL, {}, [['s3', 's2']]);
    standalone(e, 's1', 's3');
    await e.connect();
    await build(['s1']);
    await finished('s1');

    const first = expect.stringMatching(/^Slice "Slice s1" completed in \w+\.$/) as string;
    expect(mail()).toEqual([first]);

    // s2 leaves its milestone with nothing to do, which is news of its own; the batch then ends on the task.
    await build(['s2', 's3']);
    await finished('s2', 's3');
    expect(mail()).toEqual([
      first,
      expect.stringMatching(/^Slice "Slice s2" completed in .*\nMilestone "Engine" is complete: 1 slice\(s\) done\.$/) as string,
      expect.stringMatching(/^Slice "Slice s3" completed in \w+\.\nYour queued batch has finished in \w+: 2 done, 0 held, 0 put back\.$/) as string,
    ]);
  });

  test.each([
    ['merged', "pr_state = 'merged', landed_branch = 'main'", ', merged into the target branch'],
    ['landed directly', "landed_branch = 'main'", ', merged into the target branch'],
    ['in open pull requests', "pr_state = 'open'", ', with 2 pull request(s) still open'],
    ['in closed pull requests', "pr_state = 'closed'", ', with 2 pull request(s) closed without merging'],
    ['on the milestone branch', "landed_branch = 'milestone/m1'", ', with work on the milestone branch milestone/m1, not yet on the target branch'],
  ])('the note of a finished milestone says its work is %s', async (_case, delivery, wording) => {
    const { e, mail, build, finished } = await leadEngine();
    e.conn.prepare("UPDATE milestones SET branch_name = 'milestone/m1'").run();
    // Its delivery is what the merge records before the slice completes; the scripted merge records none.
    e.conn.prepare(`UPDATE slices SET ${delivery} WHERE id IN (?, ?)`).run(ids.s1, ids.s2);
    e.conn.prepare("UPDATE slices SET state = 'completed' WHERE id IN (?, ?)").run(ids.s1, ids.s2);
    await build(['s3']);
    await e.connect();
    await finished('s3');

    expect(mail()).toEqual([expect.stringMatching(/^Slice "Slice s3" completed in /) as string]);
    expect(mail()[0]!.split('\n')[1]).toBe(`Milestone "Engine" is complete: 3 slice(s) done${wording}.`);
  });

  test.each([
    ['a whole milestone', ['s1', 's2', 's3'], /Milestone "Engine" is complete: 3 slice\(s\) done\.\nYour queued batch has finished in \w+: 3 done, 0 held, 0 put back\.$/],
    ['part of a milestone', ['s1', 's2'], /^Slice "Slice s\d" completed in \w+\.\nYour queued batch has finished in \w+: 2 done, 0 held, 0 put back\.$/],
  ] as const)('a batch of %s sends one closing note', async (_case, names, note) => {
    const { e, mail, build, finished } = await leadEngine();
    await build(names);
    const batch = e.conn.prepare('SELECT batch_id FROM slices WHERE id = ?').get(ids.s1)!.batch_id;
    await e.connect();
    await finished(...names);

    expect(mail()).toEqual([expect.stringMatching(note) as string]);
    const facts = pipelineFacts(e.conn);
    expect(facts.filter(row => row.kind === 'batch.completed')).toEqual([{ kind: 'batch.completed', subject: batch, scope: null }]);
    expect(facts.map(row => row.kind).sort()).toEqual([
      'batch.completed', ...(names.length === 3 ? ['milestone.completed', 'milestone.target_reached'] : []),
      ...names.map(() => 'slice.completed'),
    ]);
    expect(e.conn.prepare("SELECT count(*) AS n FROM event_deliveries WHERE listener = 'lead'").get()).toEqual({ n: 1 });
  });

  test('owner and Lead queues close independently', async () => {
    const { e, mail, build, finished } = await leadEngine();
    standalone(e, 's1');
    await build(['s1'], '');
    await build(['s2', 's3']);
    await e.connect();
    await finished('s1', 's2', 's3');

    expect(mail()).toHaveLength(2);
    expect(mail()).toContainEqual(expect.stringMatching(/^Slice "Slice s1" completed in \w+\.$/));
    expect(mail()).toContainEqual(expect.stringContaining('2 done, 0 held, 0 put back'));
    expect(pipelineFacts(e.conn).filter(row => row.kind === 'slice.completed').sort((a, b) => String(a.subject).localeCompare(String(b.subject)))).toEqual([
      { kind: 'slice.completed', subject: ids.s1, scope: 'standalone_quick' },
      { kind: 'slice.completed', subject: ids.s2, scope: 'milestone' },
      { kind: 'slice.completed', subject: ids.s3, scope: 'milestone' },
    ]);
  });

  test('a hold is included only when the rest finishes', async () => {
    const { e, mail, build, finished } = await leadEngine({ s1: 'docs', s2: 'docs' }, { build: [BLOCKED] });
    await build(['s1', 's2']);
    await e.connect();
    await finished('s2');

    expect(mail()).toEqual([expect.stringContaining(`1 done, 1 held, 0 put back.\nHeld: Slice s1 (${ids.s1}): Which way?`)]);
  });

  test('work queued behind a held slice, however indirectly, is stopped: one summary names every blocker', async () => {
    const { e, mail, build, finished } = await leadEngine({ ...ALL, s1: 'research' }, { investigate: [BLOCKED] }, [['s2', 's1'], ['s3', 's2']]);
    await build(['s1', 's2', 's3']);
    await e.connect();
    await until(() => mail().length > 0);

    expect(mail()).toHaveLength(1);
    expect(mail()[0]).toContain('0 done, 3 held, 0 put back.');
    expect(mail()[0]).toContain(`Slice s1 (${ids.s1}): Which way?`);
    for (const name of ['s2', 's3'] as const) expect(mail()[0]).toContain(`Slice ${name} (${ids[name]}): Waiting on Slice s1: Which way?`);

    const closures = () => pipelineFacts(e.conn).filter(row => row.kind === 'batch.completed').map(row => row.subject);
    const first = closures();
    expect(first).toHaveLength(1);
    await rpc(e, 'pipeline.resolve', { of: 'failure', sliceId: ids.s1 as never, settle: 'accept' });
    expect(state(e, 's1')).toBe('completed');
    const members = e.conn.prepare('SELECT id, batch_id AS batch FROM slices WHERE batch_id IS NOT NULL ORDER BY position').all();
    const batch = members[0]?.batch;
    expect(batch).toBeTruthy();
    expect(first).not.toContain(batch);
    expect(members).toEqual([{ id: ids.s2, batch }, { id: ids.s3, batch }]);
    await finished('s2', 's3');
    expect(closures()).toEqual([...first, batch]);
    expect(mail()).toEqual([expect.any(String), expect.stringContaining('2 done, 0 held, 0 put back')]);
  });

  test.each(['put back', 'unqueued'] as const)('the last moving slice being %s closes the batch, unless a quota hold is still to be retried', async (how) => {
    const remove = (e: Engine, name: Name) => how === 'put back'
      ? e.pipeline.handlers['pipeline.putBack']({ sliceId: ids[name] as never, reason: 'Not now' })
      : e.pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: ids[name] as never, unqueue: true });
    // Never connected, so nothing starts: the other slices' ends are written as the engine would have left them.
    for (const [other, notes] of [["state = 'completed'", 1], ["hold_code = 'quota', hold_message = 'Out of quota', hold_since = 1", 0]] as const) {
      const { e, mail, build } = await leadEngine();
      await build(['s1', 's2', 's3']);
      e.conn.prepare("UPDATE slices SET state = 'completed' WHERE id = ?").run(ids.s1);
      e.conn.prepare(`UPDATE slices SET ${other} WHERE id = ?`).run(ids.s2);
      await remove(e, 's3');

      expect(mail()).toEqual(notes ? [expect.stringMatching(/Your queued batch has finished in \w+: 2 done, 0 held, 1 put back\.$/) as string] : []);
    }
  });

  const putBack = (e: Engine, name: Name) => e.pipeline.handlers['pipeline.putBack']({ sliceId: ids[name] as never, reason: 'Not now' });

  test('a retried slice joins the newer batch and closes it when it ends last', async ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const { e, mail, build } = await leadEngine();
    await build(['s1']);
    // The first wave closed on a single queued hold before the engine restarted.
    e.conn.prepare("UPDATE slices SET batch_id = NULL, hold_code = 'needs_decision', hold_message = 'Which way?', hold_since = 1 WHERE id = ?").run(ids.s1);
    const today = 86_401_000;
    clock.mockReturnValue(today);
    await build(['s2', 's3']);
    clock.mockReturnValue(today + 2_000);
    await e.pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: ids.s1 as never });
    await putBack(e, 's2');
    await putBack(e, 's3');
    expect(mail()).toEqual([]);
    clock.mockReturnValue(today + 7_000);
    await putBack(e, 's1');

    expect(mail()).toEqual(['Your queued batch has finished in 7s: 0 done, 0 held, 3 put back.']);
  });

  test('a slice queued behind one queued later is closed with it', async () => {
    const { e, mail, build, finished } = await leadEngine(ALL, {}, [['s2', 's1']]);
    await build(['s2', 's1']);
    await e.connect();
    await finished('s1', 's2');

    expect(mail()).toEqual([expect.stringMatching(/^Slice "Slice s2" completed in \w+\.\nYour queued batch has finished in \w+: 2 done, 0 held, 0 put back\.$/) as string]);
  });

  test("Lead's own stop of the last moving slice closes the batch, with no hold note", async () => {
    const { e, mail, build, finished } = await leadEngine(ALL, { build: ['ok', 'ok', 'hang'] }, [['s3', 's1'], ['s3', 's2']]);
    await build(['s1', 's2', 's3']);
    await e.connect();
    await finished('s1', 's2');
    await until(() => running(e, 'build'), true);
    expect(mail()).toEqual([]);
    await e.pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: ids.s3 as never, actor: 'lead' });

    expect(mail()).toEqual([expect.stringContaining(`2 done, 1 held, 0 put back.\nHeld: Slice s3 (${ids.s3}): Stopped by Lead`)]);
  });
});

describe('a merge with nothing to land', () => {
  const NOTHING = 'Nothing committed to merge: rebuild needed';
  const EMPTY = 'The build didn’t change anything, so there’s nothing to merge. Retry to build it again.';

  test('the merge queue holds at once, with no retry, a build worktree with no commits and a run with no build worktree', async () => {
    const repo = tempRepo();
    dirs.push(repo.root);
    const conn = testProject();
    const worktrees = testWorktrees(conn, repo.root, repo.repo);
    const queue = new MergeQueue({ conn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'passed' }) });
    const merged: string[] = [];
    const merge: StepAdapter = { run: (context) => (merged.push(context.sliceId), queue.run(context)) };
    const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge }, testClock());
    for (const sliceId of ['empty', 'none']) {
      addSlice(conn, sliceId);
      runner.start(sliceId, docs);
    }
    await worktrees.createBuild(String(runtimeRow(conn, 'empty').run_id), 'relay/empty');

    for (const sliceId of ['empty', 'none']) {
      expect(await runner.run(sliceId)).toEqual({ status: 'held' });
      // Told plainly; the merge's own words (with the run's id) stay in the detail.
      expect(sliceRow(conn, sliceId)).toMatchObject({ step: 'merge', hold: { code: 'merge_failed', reason: EMPTY, detail: { lastError: expect.stringContaining(NOTHING) } } });
    }
    expect(merged).toEqual(['empty', 'none']);
    // An empty build, never a conflict: nothing is resolved, and the dispatch keeps how it failed.
    expect(conn.prepare("SELECT failure_kind AS kind FROM step_dispatches WHERE step_name = 'merge'").all()).toEqual([{ kind: 'empty_build' }, { kind: 'empty_build' }]);
    expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_name = 'resolve_conflict'").get()).toEqual({ n: 0 });
  });

  // Held at merge with retries and a merge-queue place spent; what the build left decides where the retry starts.
  test.each([
    { left: 'no build worktree', worktree: false, head: null, resumesAt: 'build' },
    { left: 'a build worktree with no commit recorded', worktree: true, head: null, resumesAt: 'build' },
    { left: 'a build worktree with a commit past its base', worktree: true, head: 'c0ffee', resumesAt: 'merge' },
  ])('retrying it with $left carries on at $resumesAt', async ({ worktree, head, resumesAt }) => {
    const failed = { outcome: 'failed', summary: NOTHING, failureKind: 'empty_build' } as const;
    const e = await engine(project({ s1: 'docs' }), { merge: [failed, 'hang'], build: ['ok', 'hang'] });
    await e.connect();
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => sliceRow(e.conn, ids.s1).hold !== null);
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ step: 'merge', hold: { code: 'merge_failed', reason: EMPTY, detail: { lastError: NOTHING } } });
    const runId = String(e.conn.prepare('SELECT run_id FROM pipeline_runtime WHERE slice_id = ?').get(ids.s1)?.run_id);
    if (worktree) {
      e.conn.prepare(`INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at)
        VALUES ('wt-1', ?, 'build', '/nowhere', 'relay/s1', 'base', 'ready', 1)`).run(runId);
      e.conn.prepare("UPDATE step_dispatches SET worktree_id = 'wt-1', head_commit = ? WHERE run_id = ? AND step_name = 'build'").run(head, runId);
    }
    e.conn.prepare('UPDATE pipeline_runtime SET retry_count = 2, merge_queue_seq = 7 WHERE slice_id = ?').run(ids.s1);

    await rpc(e, 'pipeline.retry', { target: 'slice', sliceId: ids.s1 as never });
    await until(() => running(e, resumesAt));
    expect(e.calls).toEqual(['build', 'merge', resumesAt]);
    const counters = e.conn.prepare('SELECT retry_count AS retries, merge_queue_seq AS seq FROM pipeline_runtime WHERE slice_id = ?').get(ids.s1);
    // every retry starts with no retries used; only a rebuild gives up its merge-queue place
    expect(counters).toMatchObject(resumesAt === 'merge' ? { retries: 0 } : { retries: 0, seq: null });
    if (resumesAt === 'merge') return;
    expect(e.conn.prepare("SELECT data_json AS data FROM pipeline_events WHERE slice_id = ? AND kind = 'retry'").get(ids.s1))
      .toEqual({ data: JSON.stringify({ restartAt: 'build', from: 'merge', reason: NOTHING }) });
  });

  test('a merge that keeps failing stops after its retries and holds as merge_failed, the real error kept in its detail', async () => {
    const conn = testProject();
    const clock = testClock();
    const moved = 'main moved to 0123456789ab while landing: the merge runs again on it';
    const { adapters, calls } = scriptedAdapters({ merge: Array.from({ length: 9 }, () => ({ outcome: 'failed' as const, summary: moved })) });
    const runner = testRunner(conn, adapters, clock);
    addSlice(conn, 's1');
    runner.start('s1', docs);

    expect(await drive(runner, clock, 's1')).toEqual({ status: 'held' });
    const merge = docs.steps.find((step) => step.step_type === 'merge');
    expect(calls.filter((step) => step === 'merge')).toHaveLength(1 + (merge?.max_retries ?? 0));
    expect(sliceRow(conn, 's1')).toMatchObject({ step: 'merge', hold: { code: 'merge_failed', reason: 'The slice couldn’t be merged. Open the build to see why, then retry the merge.', detail: { lastError: moved } } });
  });
});

describe('pipeline.resolve of a playbook gate', () => {
  const options = (playbooks?: CoordinatorOptions['playbooks']): CoordinatorOptions => ({
    conn: testProject(), steps: scriptedAdapters().adapters, mergeQueue: idleMergeQueue(), worktrees: {} as never, release: {} as never,
    settled: () => Promise.resolve(), snapshots: () => ({}) as never, now: () => 1_000, ...(playbooks ? { playbooks } : {}),
  });
  const input = { of: 'playbookGate', runId: '00000000-0000-4000-8000-0000000000b1' as RunId, approve: true, note: 'Use option B' } as const;

  test('goes to the playbook runner with the run, the answer and the note, and an engine that runs no playbooks refuses it', async () => {
    const answered: unknown[][] = [];
    const playbooks = { resolveGate: (...args: unknown[]) => (answered.push(args), Promise.resolve()) } as unknown as CoordinatorOptions['playbooks'];
    await new PipelineCoordinator(options(playbooks)).handlers['pipeline.resolve'](input);
    await expect(new PipelineCoordinator(options()).handlers['pipeline.resolve'](input)).rejects.toThrow('Playbooks aren’t available here');
    await new PipelineCoordinator(options(playbooks)).handlers['pipeline.resolve']({ ...input, approve: false, revise: true, expectedGate: { gateStep: 'gate_2', revision: 1 } });
    expect(answered).toEqual([
      [input.runId, true, 'Use option B', undefined, 'owner', undefined], [input.runId, false, 'Use option B', true, 'owner', { gateStep: 'gate_2', revision: 1 }],
    ]);
  });
});
