import { DEFAULT_WORKFLOW_TEMPLATES, type EngineToServer, type DeploymentTarget, type Workflow, type WorkflowStep, type RpcInput, playbookCardKey } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mockRunner, toolTokenOf } from '../_helpers/acp';
import { addOrigin, commit, fakeGitHub, read, sh, tempRepo, testWorktrees } from '../_helpers/git';
import type { RunCommand } from '../../src/git/github';
import { ensureMilestoneBranch } from '../../src/git/milestone-branch';
import { EngineSession, MergeQueue, ToolServer, verdictTool, Worktrees } from '../../src/index';
import { subscription } from '../_helpers/routing';
import { composeTools } from '../../src/tools/actions';
import { pipelineTools } from '../../src/tools/pipeline-tools';
import { rpc, seedPrimaryLead, testEngine } from '../_helpers/views';
import { liveAdapters } from '../../src/pipeline/adapters';
import { PipelineCoordinator, type CoordinatorOptions } from '../../src/pipeline/coordinator';
import { dispatchPending, firstSliceCommit, pipelineFacts, scheduledAudit, waitUntil } from '../_helpers/assembled';
import { addSlice, idleMergeQueue, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow, MINUTE } from '../_helpers/pipeline';
import { RemoteJobError } from '../../src/pipeline/remote-jobs';
import type { StepAdapter, StepAdapters } from '../../src/pipeline/runner';
import { writeMove } from '../../src/pipeline/fsm';
import { joinBatches, recordOutcome } from '../../src/pipeline/outcomes';
import { readSliceDelivery } from '../../src/pipeline/delivery-target';
import { addRevertSlice } from '../../src/pipeline/revert';
import { buildSliceTask } from '../../src/pipeline/slice-prompt';
import { type Snapshots } from '../../src/views/session';
import { RuntimeStore } from '../../src/pipeline/runtime';
import { COALESCE_WAIT_MS, MergeCoalesce } from '../../src/pipeline/merge-coalesce';
import { type StepResult, WorkflowRunner } from '../../src/pipeline/runner';
import { EventDispatcher } from '../../src/events/dispatcher';
import { listeners } from '../../src/events/listeners';
import { AbTestRunner } from '../../src/pipeline/abtest-runner';
import { PlaybookRunner } from '../../src/pipeline/playbook-runner';
import { keepRecord } from '../../src/tools/records';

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

  /** What the merge-held run's last settled dispatch is rewritten to before the owner retries it. */
  type Settled = { step: string; failureKind: string | null; basis?: string };
  const testsFailedAt = (basis?: string): Settled => ({ step: 'merge', failureKind: 'tests_failed', ...(basis ? { basis } : {}) });
  test.each<[string, string, Settled, string, Record<string, number>]>([
    ['a merge whose check failed on the rebased build', 'docs', testsFailedAt('rebased'), 'post_rebase_repair', { check_repairs: 0, rebase_repairs: 1 }],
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

  test('slices waiting on usage go on by themselves once the quota has room again', async () => {
    const e = await engine(project({ s1: 'docs' }));
    await e.connect(100);
    await rpc(e, 'pipeline.build', { target: 'slice', sliceId: ids.s1 as never });
    expect(sliceRow(e.conn, ids.s1)).toMatchObject({ state: 'queued', hold: { code: 'quota' } });

    await e.connect(0);
    await until(() => state(e, 's1') === 'completed');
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
});

describe('liveAdapters', () => {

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

  test.each(['direct'] as const)('a merged milestone pull request the local target cannot take yet is never landed again (%s)', async (mode) => {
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

  test('a verified host handoff settles a slice pull request GitHub reports MERGED under auto_on_milestone releases', async () => {
    let offline = true;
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
    pulls.push({ number: 5, url: 'u5', state: 'MERGED', headRefName: 'h', baseRefName: 'main', headRefOid: sh(e.repo, 'rev-parse', 'M1/engine'), mergeCommit: { oid: squash } });
    e.conn.prepare('DROP TRIGGER gate_waits').run();
    e.conn.prepare('UPDATE project_settings SET release_policy = ? WHERE id = 1').run('auto_on_milestone');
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
    await deliver('pending');
    offline = false;
    writeFileSync(join(e.repo, 'm.txt'), 'local edit');
    await deliver('pending');
    rmSync(join(e.repo, 'm.txt'));
    await deliver('reconciled');
    await deliver('unlinked');
    expect(pipelineFacts(e.conn).map(row => row.kind)).toEqual([...completed, 'pr.merged', 'milestone.target_reached']);

    expect(e.conn.prepare('SELECT pr_state AS state FROM slices WHERE id = ?').get(ids.s1)).toEqual({ state: 'merged' });
    expect(sh(e.repo, 'rev-parse', 'main')).toBe(squash);
    await until(() => releaseState(e) !== undefined, true);
    expect(e.conn.prepare('SELECT milestone_id AS milestoneId FROM releases').all()).toEqual([{ milestoneId: M1 }]);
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

  test.each([
    ['a whole milestone', ['s1', 's2', 's3'], /Milestone "Engine" is complete: 3 slice\(s\) done\.\nYour queued batch has finished in \w+: 3 done, 0 held, 0 put back\.$/],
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

  test.each(['put back'] as const)('the last moving slice being %s closes the batch, unless a quota hold is still to be retried', async (how) => {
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

});

describe('outcomes', () => {
test('a prerequisite pauses a separate Quick queue once, and retry starts fresh membership for both origins', () => {
  const conn = testProject();
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  const ids = ['root', 'other', 'child', 'leaf'];
  for (const id of ids) addSlice(conn, id);
  conn.db.exec(`UPDATE slices SET milestone_id = NULL, queued_by_session_id = 'lead' WHERE id <> 'root';
    INSERT INTO slice_dependencies VALUES ('child','root'), ('child','other'), ('leaf','child')`);
  const batches = () => conn.prepare('SELECT DISTINCT batch_id FROM slices WHERE batch_id IS NOT NULL').all();
  const hold = (sliceId: string, at: number) => {
    writeMove(conn, { sliceId, event: 'hold', at, hold: { code: 'needs_decision', reason: 'Choose a target' } });
    recordOutcome(conn, sliceId, 'held', at);
  };
  conn.transaction(() => joinBatches(conn, ids, 1, 'queued'));
  const initial = batches();
  expect(initial).toHaveLength(2);
  conn.transaction(() => {
    hold('root', 2);
    hold('other', 3);
  });
  conn.transaction(() => recordOutcome(conn, 'root', 'held', 3));
  expect(batches()).toEqual([]);
  expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([{ kind: 'batch.completed' }]);
  expect(conn.prepare('SELECT body FROM agent_mail').get()?.body).toContain('0 done, 3 held, 0 put back');
  const retry = (sliceId: string, at: number) => conn.transaction(() => {
    writeMove(conn, { sliceId, at, event: 'retry' });
    joinBatches(conn, [sliceId], at, 'resume');
  });
  retry('other', 4);
  conn.transaction(() => hold('other', 5));
  expect(conn.prepare('SELECT kind FROM domain_events').all()).toEqual([{ kind: 'batch.completed' }]);
  expect(conn.prepare('SELECT body FROM agent_mail').all()).toHaveLength(1);

  retry('other', 6);
  retry('root', 7);
  expect(conn.prepare('SELECT id FROM slices WHERE batch_id IS NOT NULL').all()).toHaveLength(ids.length);
  const resumed = batches();
  expect(resumed).toHaveLength(2);
  for (const batch of initial) expect(resumed).not.toContainEqual(batch);
  conn.db.close();
});

test('a Quick batch freezes every hold and its reason in the blob before the slices change', ({ onTestFinished }) => {
  const { conn, blobs, remove } = testEngine({}, undefined, undefined, undefined, testProject);
  onTestFinished(remove);
  const ids = Array.from({ length: 12 }, (_, i) => `task-${i}`);
  for (const id of ids) addSlice(conn, id);
  conn.db.exec('UPDATE slices SET milestone_id = NULL');
  conn.transaction(() => {
    joinBatches(conn, ids, 1, 'queued');
    for (const sliceId of ids) {
      writeMove(conn, { sliceId, event: 'hold', at: 2, hold: { code: 'needs_decision', reason: `Decision for ${sliceId} ${'x'.repeat(260)}` } });
      recordOutcome(conn, sliceId, 'held', 2, blobs);
    }
  });
  conn.db.exec("UPDATE slices SET hold_message = 'Changed'");
  const rows = conn.prepare('SELECT body_hash FROM agent_mail').all();
  expect(rows).toHaveLength(1);
  const summary = blobs.read(String(rows[0]!.body_hash));
  for (const id of ids) expect(summary).toContain(`Slice ${id} (${id}): Decision for ${id} `);
});
});

describe('delivery-target', () => {
function quickProject(mode: string) {
  const conn = testProject();
  conn.db.exec(`UPDATE project_settings SET delivery_mode = '${mode}' WHERE id = 1`);
  addSlice(conn, 's1');
  addSlice(conn, 'quick');
  conn.prepare("UPDATE slices SET milestone_id = NULL, spec_markdown = 'Stop the header wrapping' WHERE id = 'quick'").run();
  return conn;
}

test.each([
    ['milestone_branch', 'milestone_branch', 'pull_request', true],
  ])('%s delivery: a milestone slice goes %s, a quick task %s', (mode, planned, quick, standsIn) => {
  const conn = quickProject(mode);
  expect(readSliceDelivery(conn, 's1')).toMatchObject({ intent: null, target: { mode: planned }, standsInForBranch: false });
  expect(readSliceDelivery(conn, 'quick')).toMatchObject({ intent: 'Stop the header wrapping', target: { mode: quick }, standsInForBranch: standsIn });
});

});

describe('revert', () => {
const QUICK = '00000000-0000-4000-8000-000000000001';

test('reverting a landed quick task adds another quick task, in no milestone, naming what it landed', () => {
  const conn = testProject();
  new RoadmapStore(conn, () => 1).createQuickTask({ id: QUICK, title: 'Fix the button', intent: 'Fix it' });
  conn.prepare(`UPDATE slices SET state = 'completed', landed_from = 'aaa', landed_to = 'bbb', landed_paths_json = '["web/button.tsx"]' WHERE id = ?`).run(QUICK);

  const id = addRevertSlice(conn, () => 2, QUICK);

  const revert = conn.prepare(`SELECT milestone_id AS milestone, title, slice_kind AS kind, workflow_slug AS workflow, state,
    lanes_json AS lanes, spec_markdown AS spec FROM slices WHERE id = ?`).get(id) as { spec: string };
  expect(revert).toMatchObject({ milestone: null, title: 'Revert: Fix the button', kind: 'revert', workflow: 'quick', state: 'planned', lanes: '["web/button.tsx"]' });
  expect(revert.spec).toContain('aaa..bbb');
  expect(conn.prepare('SELECT count(*) AS n FROM milestones').get()).toEqual({ n: 1 });
  conn.db.close();
});
});

describe('quick-task', () => {
type Quick = Omit<Extract<RpcInput<'pipeline.build'>, { target: 'quick' }>, 'target'>;

/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
function engine(quick: Workflow = workflow('quick')) {
  const conn = openProjectDatabase(':memory:', () => 1);
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    snapshots: () => ({ workflows: { workflows: [quick], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const start = (input: Quick) => pipeline.handlers['pipeline.build']({ target: 'quick', ...input });
  const all = (sql: string) => conn.prepare(sql).all() as Record<string, unknown>[];
  return { conn, start, all, pipeline };
}

test('merge-queue-mandatory-guard: retrying a quick request queues it once and guardrails still apply without commands', async ({ onTestFinished }) => {
  const { start, all, conn, pipeline } = engine();
  const input = { intent: ' **Fix** the typo in the header\n\nIt says "Recieve". ', fileHints: ['src/header.ts'], requestKey: 'typo-1' };
  const first = await start(input);
  expect(first.notice).toMatch(/no check command.*safeguards still run/);
  expect(await start(input)).toEqual(first);
  expect(all('SELECT id, milestone_id, title, state, workflow_slug, slice_kind, spec_markdown FROM slices')).toEqual([{
    id: first.queued[0], milestone_id: null, title: 'Fix the typo in the header', state: 'queued', workflow_slug: 'quick', slice_kind: 'bugfix',
    spec_markdown: input.intent.trim(),
  }]);
  expect(all('SELECT * FROM acceptance_checks')).toEqual([]);
  expect(all("SELECT data_json ->> '$.notice' AS notice FROM pipeline_events WHERE kind = 'queued'")).toEqual([{ notice: first.notice }]);
  await expect(start({ ...input, intent: 'Something else' })).rejects.toThrow('already used');
  const task = await buildSliceTask(conn, undefined, { id: first.queued[0] as string, title: 'T', plan: input.intent }, 'none', 'Build it');
  expect(task).toContain('Files named with this task (start there):\n- src/header.ts');

  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  onTestFinished(() => conn.db.close());
  const file = 'migrations/001_init.sql';
  commit(repo.repo, { [file]: 'original' });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const merge = new MergeQueue({ conn, worktrees, retest: () => { throw new Error('No commands configured'); } });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge });
  const id = first.queued[0]!;
  runner.start(id, workflow('quick'));
  const build = await worktrees.createBuild(String(runtimeRow(conn, id).run_id), 'quick/header');
  commit(build.path, { [file]: 'changed' });
  expect(await runner.run(id)).toEqual({ status: 'held' });
  expect(sliceRow(conn, id).hold).toMatchObject({ code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check' } } });
  expect(runtimeRow(conn, id).check_repairs).toBe(2);
  expect(all("SELECT last_error, findings_json FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid LIMIT 1"))
    .toEqual([{ last_error: expect.stringContaining(file), findings_json: '["migration"]' }]);

  await pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: id });
  expect(sliceRow(conn, id)).toMatchObject({ step: 'merge', hold: null });
  expect(runtimeRow(conn, id)).toMatchObject({ check_repairs: 0, settled_check_json: '[]', run_id: build.runId });
  commit(build.path, { [file]: 'original', 'header.txt': 'Receive' });
  expect(await runner.run(id)).toEqual({ status: 'done' });
});

test('a task that cannot be queued is not left behind', async () => {
  const { start, all, conn } = engine();
  // The queued event is written after the task is inserted: its failure takes the task with it.
  conn.db.exec("CREATE TRIGGER no_queue BEFORE INSERT ON pipeline_events BEGIN SELECT RAISE(ABORT, 'queue failed'); END");
  await expect(start({ intent: 'Fix it' })).rejects.toThrow('queue failed');
  expect(all('SELECT id FROM slices')).toEqual([]);
});

test.each([
    [{ intent: 'x', fileHints: ['src/../../secret'] }, 'relative path'],
  ] as [Quick, string][])('refuses %j', async (input, why) => {
  const { start, all } = engine();
  await expect(start(input)).rejects.toThrow(why);
  expect(all('SELECT id FROM slices')).toEqual([]);
});

});

describe('promote-quick', () => {
/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
async function queuedTask() {
  const conn = openProjectDatabase(':memory:', () => 1);
  const removed: string[] = [];
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    worktrees: { removeForRun: async (runId: string) => void removed.push(runId) },
    settled: async () => undefined,
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const [id] = (await pipeline.handlers['pipeline.build']({ target: 'quick', intent: 'Fix the header' })).queued;
  const sliceId = id as NonNullable<typeof id>;
  const roadmap = new RoadmapStore(conn);
  const revision = roadmap.attachRecord('slices', sliceId, 1, 'designs/a.html', 'Use it');
  const one = (sql: string) => conn.prepare(sql).get() as Record<string, unknown>;
  const promote = (more: { revision?: number; stopIfActive?: boolean; milestoneTitle?: string } = {}) =>
    pipeline.handlers['roadmap.promote']({ sliceId, revision, ...more });
  /** As the engine leaves a task it is building. */
  const building = (): string => conn.transaction(() => {
    writeMove(conn, { sliceId, event: 'started', to: 'active', at: 2 });
    return new RuntimeStore(conn).openRun(sliceId, workflow('quick'), 2);
  });
  return { conn, pipeline, sliceId, revision, removed, one, promote, building };
}

test('a building task is stopped only when confirmed, keeps its run history and waits for a plan', async () => {
  const { conn, pipeline, sliceId, removed, one, promote, building } = await queuedTask();
  const runId = building();
  await expect(promote()).rejects.toThrow('Stop before moving to a milestone');
  expect(removed).toEqual([]);
  expect(one('SELECT state, milestone_id FROM slices')).toEqual({ state: 'active', milestone_id: null });

  const { milestoneId } = await promote({ stopIfActive: true });
  expect(removed).toEqual([runId]);
  expect(one('SELECT state, slice_id FROM runs')).toEqual({ state: 'stopped', slice_id: sliceId });
  expect(one('SELECT state, hold_code FROM slices')).toEqual({ state: 'planned', hold_code: null });
  const ready = () => Promise.all([{ target: 'ready' }, { target: 'ready', milestoneId }].map((input) => pipeline.handlers['pipeline.build'](input as { target: 'ready' })));
  expect(await ready()).toEqual([{ queued: [] }, { queued: [] }]);
  conn.prepare("INSERT INTO acceptance_checks (slice_id, position, check_key, text) VALUES (?, 1, 'done', 'Done')").run(sliceId);
  expect((await ready())[0]).toEqual({ queued: [sliceId] });
});

test.each([
    ['a completed task', { state: 'completed' }, {}, 'Quick task is already finished'],
  ])('refuses %s without stopping or moving anything', async (_, set, more, why) => {
  const { conn, removed, one, promote, building } = await queuedTask();
  building();
  if ('state' in set) conn.prepare('UPDATE slices SET state = ?').run(set.state);
  await expect(promote({ stopIfActive: true, ...more })).rejects.toThrow(new RegExp(why, 'i'));
  expect(removed).toEqual([]);
  expect(one('SELECT milestone_id FROM slices')).toEqual({ milestone_id: null });
  expect(one('SELECT count(*) AS n FROM milestones')).toEqual({ n: 0 });
});
});

describe('merge-coalesce', () => {
const FLOW = workflow('bugfix', { usesWorktree: false });
const MEDIAN = 10 * MINUTE;

type Conn = ReturnType<typeof testProject>;

/** `count` more finished `review` dispatches of the last week (`s1`'s own is one too), each taking `MEDIAN`, on a run of their own. */
function addSamples(conn: Conn, at: number, count = 3, slug: string = FLOW.slug): void {
  conn.db.exec("INSERT INTO runs (id, objective, pipeline_json, state, created_at, updated_at) VALUES ('past', 'Past', '{}', 'completed', 1, 1)");
  for (let attempt = 1; attempt <= count; attempt += 1) {
    conn.prepare(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, outcome, workflow_slug, created_at, updated_at, ended_at)
      VALUES (?, 'past', 'review', 'review', ?, 'ended', 'succeeded', ?, ?, ?, ?)`).run(`past-${attempt}`, attempt, slug, at - MEDIAN, at, at);
  }
}

/** Every step passes, except that `s2`'s review runs until the test ends it. */
function heldReview(): { adapters: StepAdapters; end: (result?: StepResult) => void; merged: string[] } {
  const scripted = scriptedAdapters().adapters;
  const merged: string[] = [];
  let end: (result: StepResult) => void = () => undefined;
  const review: StepAdapter = {
    run: (context) => (context.sliceId === 's2' ? new Promise((resolve) => (end = resolve)) : scripted.review.run(context)),
  };
  const merge: StepAdapter = { run: (context) => (merged.push(context.sliceId), scripted.merge.run(context)) };
  return { adapters: { ...scripted, review, merge }, merged, end: (result = { outcome: 'succeeded', verdict: 'approve' }) => end(result) };
}

interface Setup {
  /** The neighbour's workflow. */
  readonly flow?: typeof FLOW;
  /** How long the neighbour's review has run when the head reaches its merge. */
  readonly elapsed?: number;
  readonly samples?: number;
  readonly retests?: boolean;
  /** Applied once both slices stand where they should. */
  readonly arrange?: (conn: Conn) => void;
}

/** `s1` at its merge step; `s2` in its review, started `elapsed` ago. */
async function lane({ flow = FLOW, elapsed = MEDIAN / 2, samples = 3, retests = true, arrange }: Setup = {}) {
  const conn = testProject();
  const clock = testClock(100 * MINUTE);
  const steps = heldReview();
  const awaitsSharedCheck = vi.fn(() => Promise.resolve(retests));
  const coalesce = new MergeCoalesce({ conn, now: clock.now, mergeQueue: { awaitsSharedCheck } });
  const runner = new WorkflowRunner({ conn, adapters: steps.adapters, replanStep: null, now: clock.now, beforeMerge: (rt) => coalesce.hold(rt) });
  addSamples(conn, clock.now(), samples, flow.slug);
  for (const sliceId of ['s1', 's2']) {
    addSlice(conn, sliceId);
    runner.start(sliceId, sliceId === 's2' ? flow : FLOW);
    await runner.advance(sliceId);
  }
  await runner.advance('s1');
  const neighbour = runner.advance('s2');
  clock.add(elapsed);
  arrange?.(conn);
  const mergeDispatches = (): number => (conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE step_type = 'merge'").get() as { n: number }).n;
  return { conn, clock, runner, coalesce, awaitsSharedCheck, mergeDispatches, ...steps, neighbour };
}

test.each<[string, Setup, boolean]>([
    ['the branch has not moved', { retests: false }, true],
  ])('a merge is dispatched at once when %s', async (_case, setup, asksGit) => {
  const h = await lane(setup);

  expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
  expect(h.merged).toEqual(['s1']);
  // Git is read only once a neighbour is close.
  expect(h.awaitsSharedCheck).toHaveBeenCalledTimes(asksGit ? 1 : 0);
});

describe('a merge a neighbour is about to join', () => {
  test('waits with no dispatch open, on one deadline it never extends, and only once', async () => {
    const h = await lane();
    const until = h.clock.now() + COALESCE_WAIT_MS;

    expect(await h.runner.advance('s1')).toEqual({ status: 'waiting', until });
    h.clock.add(COALESCE_WAIT_MS - 1);
    expect(await h.runner.advance('s1')).toEqual({ status: 'waiting', until });
    expect(h.coalesce.released()).toEqual([]);
    expect([h.mergeDispatches(), h.merged]).toEqual([0, []]);

    h.clock.add(1);
    expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
    expect(h.merged).toEqual(['s1']);
    expect(h.awaitsSharedCheck).toHaveBeenCalledTimes(1);
  });

  test.each<[string, (h: Awaited<ReturnType<typeof lane>>) => Promise<unknown>]>([
    ['is held', (h) => Promise.resolve(h.conn.db.exec("UPDATE slices SET hold_code = 'stopped', hold_message = 'Stopped', hold_since = 1 WHERE id = 's2'"))],
  ])('is released, once, when the neighbour %s', async (_case, leave) => {
    const h = await lane();
    await h.runner.advance('s1');

    await leave(h);

    expect(h.coalesce.released()).toEqual(['s1']);
    expect(h.coalesce.released()).toEqual([]);
    expect(await h.runner.advance('s1')).toEqual({ status: 'progressed' });
  });
});

test('the coordinator merges a waiting slice as soon as its neighbour queues behind it, without the deadline passing', async () => {
  const conn = testProject();
  const clock = testClock(100 * MINUTE);
  const steps = heldReview();
  addSamples(conn, clock.now());
  const snapshots = {
    workflows: { workflows: [FLOW], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const asked = vi.fn(() => Promise.resolve(true));
  const pipeline = new PipelineCoordinator({
    conn, steps: steps.adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: { ...idleMergeQueue(), awaitsSharedCheck: asked },
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
  });
  const build = async (id: string): Promise<void> => {
    addSlice(conn, id, 'planned');
    conn.prepare('UPDATE slices SET workflow_slug = ? WHERE id = ?').run(FLOW.slug, id);
    await pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: id as never });
  };
  const reaches = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true), { interval: 1 });
  await build('s2');
  await reaches(() => sliceRow(conn, 's2').step === 'review');
  clock.add(MEDIAN / 2);
  await build('s1');
  await reaches(() => asked.mock.calls.length === 1);
  expect(steps.merged).toEqual([]);

  steps.end();

  await reaches(() => sliceRow(conn, 's1').state === 'completed');
  expect(steps.merged).toEqual(['s1']);
  await pipeline.close();
});

afterEach(() => vi.restoreAllMocks());
});

describe('handover-routing', () => {
// Ongoing work follows the chat that owns it now: a handover moves `runs.lead_session_id` and `slices.queued_by_session_id`
// and copies the live cards, and every later write by the background runners lands in the successor.

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const [OLD, NEW, OTHER] = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000c'];
const [OPUS, GPT] = [{ runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }] as const;
const SLICE = '00000000-0000-4000-8000-000000000001';

function addChat(conn: SqlConnection, id: string, updatedAt: number, primary = false): void {
  conn.prepare("INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at) VALUES (?, ?, 'claude', ?, 'open', 1, ?)").run(id, primary ? 'Lead' : 'Chat', Number(primary), updatedAt);
}

/** What the handover's cutover does to `OLD`'s work, then another chat opens, newer than the successor. */
function handOver(conn: SqlConnection): void {
  conn.transaction(() => {
    conn.prepare("INSERT INTO lead_handover (source, request, phase, started_at) VALUES (?, 'r', 'preparing', 2)").run(OLD);
    conn.prepare("UPDATE sessions SET agent_name = 'Lead history', is_primary_lead = 0, state = 'closed', ended_at = 3, archived_at = 3 WHERE id = ?").run(OLD);
    addChat(conn, NEW, 2, true);
    conn.prepare('UPDATE runs SET lead_session_id = ? WHERE lead_session_id = ?').run(NEW, OLD);
    conn.prepare('UPDATE slices SET queued_by_session_id = ? WHERE queued_by_session_id = ?').run(NEW, OLD);
    conn.prepare(`INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
      SELECT ?, item_key, ordinal, kind, payload_json, created_at, updated_at FROM items WHERE session_id = ? AND kind = 'notice'`).run(NEW, OLD);
  });
  addChat(conn, OTHER, 99);
}

/** The chats holding card `key`, each with the state it shows. */
const cards = (conn: SqlConnection, key: string): Record<string, string> => Object.fromEntries(
  (conn.prepare("SELECT session_id AS chat, payload_json AS payload FROM items WHERE item_key = ?").all(key) as { chat: string; payload: string }[])
    .map(({ chat, payload }) => [chat, (JSON.parse((JSON.parse(payload) as { text: string }).text) as { state: string }).state]),
);
const mailedChats = (conn: SqlConnection): string[] => (conn.prepare('SELECT recipient_session_id AS chat FROM agent_mail ORDER BY id').all() as { chat: string }[]).map((row) => row.chat);
const ended = (conn: SqlConnection, runId: string) => () => conn.prepare('SELECT 1 FROM runs WHERE id = ? AND ended_at IS NOT NULL').get(runId) !== undefined;
const parked = (conn: SqlConnection, runId: string) => () => conn.prepare("SELECT 1 FROM runs WHERE id = ? AND state = 'awaiting_gate'").get(runId) !== undefined;

/** A runner that awaits `turn` with its Relay tool token on every prompt. */
const scripted = (turn: (token: string, prompt: string) => Promise<unknown>) => () => {
  let token = '';
  return mockRunner(7, {
    notification: () => undefined,
    request: async (method, params) => {
      if (method === 'session/new') {
        token = toolTokenOf((params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0]?.env);
        return { sessionId: 't1', configOptions: [{ id: 'model', category: 'model' }] };
      }
      if (method !== 'session/prompt') return {};
      await turn(token, (params as { prompt: { text: string }[] }).prompt[0]?.text ?? '');
      return { stopReason: 'end_turn' };
    },
  }).child;
};

const snapshots = (flow: Workflow) => () => ({
  workflows: { workflows: [flow], catalog: [OPUS, GPT].map((slot) => ({ ...slot, available: true })) },
  quota: { subscriptions: [subscription('claude', 0), subscription('codex', 0)] }, agents: null, config: null,
});

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-handover-'));
  const conn = testProject();
  addChat(conn, OLD, 1, true);
  cleanups.push(() => { conn.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const blobs = new BlobStore(join(dir, 'blobs'));
  const deliver = async () => {
    expect(mailedChats(conn)).toEqual([]);
    const dispatcher = new EventDispatcher(conn, blobs, listeners(conn, blobs));
    vi.useFakeTimers();
    try {
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      await dispatcher.drain();
      vi.useRealTimers();
    }
    return mailedChats(conn);
  };
  return { dir, conn, blobs, deliver };
}

const step = (step_name: string, extra: Partial<WorkflowStep> = {}): WorkflowStep => ({
  step_name, step_type: 'agent', role: 'researcher', adapter: null, enabled: true, models: [OPUS], max_retries: 0, timeout_ms: 60_000, idle_timeout_ms: null, output: 'none', ...extra,
});
const gate = step('approve', { step_type: 'gate', role: null, adapter: 'owner-gate', models: [] });

/** A playbook runner whose step `name` calls `onStep(name)` in its turn; `artifact` keeps records as Lead's tools do. */
function playbooks(steps: WorkflowStep[], onStep: (name: string, keep: (action: string, args: object) => Promise<unknown>) => Promise<unknown> | void) {
  const { dir, conn, blobs, deliver } = project();
  const recordsDir = join(dir, 'records');
  const keep = (type: 'report' | 'design') => async (args: Readonly<Record<string, unknown>>) =>
    ({ path: await keepRecord(conn, recordsDir, type, String(args.title), String(args.markdown ?? args.html)) });
  const server = new ToolServer(composeTools({}, { artifact: { write_report: keep('report'), save_design: keep('design') } }));
  const flow: Workflow = { ...workflow('research'), id: 'wf-pb', slug: 'pb', title: 'Probe', steps };
  const runner = new PlaybookRunner({
    conn, blobs, recordsDir, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { project: { repoDir: dir }, removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token, prompt) => onStep(/Do step "([^"]+)"/.exec(prompt)![1]!, (action, args) => server.call(token, 'artifact', { action, ...args }))),
  });
  cleanups.push(() => runner.close());
  return { conn, recordsDir, runner, deliver };
}

test('a running playbook, its gate, a revision and its outcome all follow a handover, on one card in the successor', async () => {
  let handed = false;
  const h = playbooks([step('draft'), gate, step('finish')], (name) => {
    if (name === 'draft' && !handed) { handed = true; handOver(h.conn); }
  });
  const { runId } = h.runner.run({ slug: 'pb', objective: 'Go', sessionId: OLD as never, initiatedBy: 'lead' });
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, false, 'Again', true);
  await waitUntil(parked(h.conn, runId));
  await h.runner.resolveGate(runId, true);
  await waitUntil(ended(h.conn, runId));

  // the old chat's card stays as it was at the handover
  expect(cards(h.conn, playbookCardKey(runId))).toEqual({ [OLD]: 'running', [NEW]: 'completed' });
  expect(await h.deliver()).toEqual([NEW]);
});

/** An A/B runner reviewing landed slice `SLICE`; `onTurn` runs in the replay's turn and `onSave` as `apply` saves the workflow. */
function abTests(onTurn: (conn: SqlConnection) => void, onSave: (conn: SqlConnection) => Promise<void>, replayError?: Error) {
  const { dir, conn, blobs, deliver } = project();
  const flow = workflow('feature');
  conn.prepare(`INSERT INTO slices (id, milestone_id, title, position, state, slice_kind, landed_from, landed_to, created_at, updated_at)
    VALUES (?, 'm1', 'Slice', 1, 'completed', 'feature', 'a', 'b', 1, 1)`).run(SLICE);
  const server = new ToolServer({ verdict: verdictTool(conn, () => 5) });
  const runner = new AbTestRunner({
    conn, blobs, snapshots: snapshots(flow), tools: { server, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    worktrees: { createReplay: () => replayError ? Promise.reject(replayError) : Promise.resolve({ id: 'w1', path: dir }), remove: () => Promise.resolve(), removeForRun: () => Promise.resolve() } as never,
    spawn: scripted(async (token) => {
      onTurn(conn);
      await server.call(token, 'verdict', { verdict: 'approve', summary: 'Fine.', findings: [] });
    }),
    bridge: { host: async (name: string) => {
      if (name === 'global.workflows.list') return { workflows: [{ workflow: flow }] };
      await onSave(conn);
      return { ok: true };
    } } as never,
    projectId: 'p1',
  });
  cleanups.push(() => runner.close());
  const start = async (): Promise<string> =>
    ((await runner.handle({ op: 'start', sessionId: OLD as never, workflowSlug: 'feature', stepName: 'review', challenger: GPT, sliceIds: [SLICE as never], initiatedBy: 'lead' })) as { runId: string }).runId;
  return { conn, runner, deliver, start };
}

test('a handover while an A/B decision is being applied records it in the successor, the apply lock still held', async () => {
  let second: Promise<unknown> | undefined;
  let runId = '';
  const h = abTests(() => undefined, async (conn) => {
    handOver(conn);
    second = expect(h.runner.handle({ op: 'apply', runId: runId as never, target: 'keep' })).rejects.toThrow('being settled now');
  });
  runId = await h.start();
  await waitUntil(ended(h.conn, runId));
  await h.runner.handle({ op: 'apply', runId: runId as never, target: 'global' });
  await second;

  const decided = (chat: string): unknown => h.conn.prepare("SELECT json_extract(json_extract(payload_json, '$.text'), '$.decision.target') AS target FROM items WHERE session_id = ? AND item_key = ?").get(chat, `abtest:${runId}`);
  expect([decided(OLD), decided(NEW)]).toEqual([{ target: null }, { target: 'global' }]);
  expect(await h.deliver()).toEqual([NEW]);
});

});

describe('slice-mail', () => {
const docs = workflow('docs', { usesWorktree: false });
const gate = workflow('feature').steps.find((step) => step.step_name === 'human_gate')!;
/** Docs whose last step is the owner's gate. */
const gateLast: Workflow = { ...docs, id: 'wf-gate-last', slug: 'gate-last', steps: [docs.steps[0]!, { ...gate, enabled: true }] };
const reviewed = workflow('bugfix', { usesWorktree: false });
const empty: Workflow = { ...docs, id: 'wf-empty', slug: 'empty', steps: [] };

const BLOCKED: StepResult = { outcome: 'failed', summary: 'blocked', hold: { code: 'needs_decision', reason: 'Which way?' } };

const open: PipelineCoordinator[] = [];
afterEach(async () => {
  for (const pipeline of open.splice(0)) await pipeline.close();
  vi.restoreAllMocks();
});

function harness(script: Parameters<typeof scriptedAdapters>[0] = {}, slug = 'docs', adapters?: CoordinatorOptions['steps']) {
  const conn = testProject();
  addSlice(conn, 's1', 'planned');
  conn.prepare("UPDATE slices SET workflow_slug = ? WHERE id = 's1'").run(slug);
  seedPrimaryLead(conn, 'lead', { model: 'opus' });
  // Before the fixture's full quota window resets.
  const clock = testClock(1_000);
  const snapshots = {
    workflows: { workflows: [docs, gateLast, empty, reviewed], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] },
    config: null,
  } as unknown as Snapshots;
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters ?? scriptedAdapters(script).adapters, snapshots: () => snapshots, now: clock.now, settled: () => Promise.resolve(),
    mergeQueue: idleMergeQueue(),
    worktrees: { project: { repoDir: '/nowhere' }, removeForRun: () => Promise.resolve(), stopMilestoneSetups: () => undefined } as never,
    release: {} as never,
  });
  open.push(pipeline);
  const mail = () => (conn.prepare('SELECT body FROM agent_mail ORDER BY id').all() as { body: string }[]).map(({ body }) => body);
  const build = () => pipeline.handlers['pipeline.build']({ target: 'slice', sliceId: 's1' as never, leadSessionId: 'lead' as never });
  const stop = (actor?: 'lead') => pipeline.handlers['pipeline.stop']({ target: 'slice', sliceId: 's1' as never, ...(actor ? { actor } : {}) });
  const reaches = async (done: () => boolean) => {
    for (let turn = 0; turn < 100 && !done(); turn++) await new Promise(resolve => setImmediate(resolve));
    expect(done()).toBe(true);
  };
  const held = () => reaches(() => sliceRow(conn, 's1').hold !== null);
  return { conn, pipeline, clock, snapshots, mail, build, stop, reaches, held };
}

describe('only closing results reach the Lead outbox', () => {

  test('a report that cannot be written rolls the completion back with it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = harness();
    h.conn.db.exec("CREATE TRIGGER no_mail BEFORE INSERT ON agent_mail BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await h.build();
    await h.reaches(() => logged.mock.calls.length > 0);

    expect(sliceRow(h.conn, 's1').state).toBe('active');
    expect(h.conn.prepare("SELECT count(*) AS n FROM pipeline_events WHERE to_state = 'completed'").get()).toEqual({ n: 0 });
    expect(h.conn.prepare('SELECT kind FROM domain_events').all()).toEqual([]);
    expect(h.conn.prepare('SELECT batch_id FROM slices').get()?.batch_id).toBeTruthy();
    expect(h.mail()).toEqual([]);
  });

  test('repeated holds stay quiet and acceptance reports completion once', async () => {
    const h = harness({ build: [BLOCKED, BLOCKED] });
    await h.build();
    await h.held();
    h.clock.add(1);
    await h.pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: 's1' as never });
    await h.held();
    expect(h.mail()).toEqual([]);

    await h.pipeline.handlers['pipeline.resolve']({ of: 'held', settle: 'accept', sliceId: 's1' as never } as never);
    await h.reaches(() => sliceRow(h.conn, 's1').state === 'completed');
    expect(h.mail()).toEqual([expect.stringContaining('completed')]);
  });

});
});
