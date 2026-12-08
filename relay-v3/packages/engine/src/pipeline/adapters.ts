// The live adapters the pipeline runs on: a model step (`agent`, `review`, `repair`) routed over its own slots and run
// in one ACP session in the slice's build worktree; a `command` step running the project check there and recording it
// in `check_runs`; the merge queue, re-testing with the same check; and the release steps (notes from the milestone,
// the check on the repository, the publish through the project's recipe). The engine never runs Docker and never holds
// `UPDATER_TOKEN`: a registry release is refused here, for `relay-updater` to build once the server hands it the job.
import type { RpcOutput, StepSlotConfig, WorkflowStep } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { AcpSession, type AcpSessionOptions } from '../acp/session';
import { runnerLaunch, type RunnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { MergeQueue } from '../git/merge-queue';
import type { Worktrees } from '../git/worktrees';
import { commandPublisher, gitTagPublisher, type PublishAdapter } from '../release/publish';
import type { ReleaseAdapters } from '../release/runner';
import { routeStep, type Availability, type StepRoute } from '../routing/router';
import type { Snapshots } from '../views/session';
import type { UnifiedHold } from './fsm';
import type { StepAdapter, StepAdapters, StepContext, StepResult } from './runner';
import type { SliceRuntime } from './runtime';

type Recipe = RpcOutput<'release.recipe'>['recipe'];

export interface LiveDeps {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly worktrees: Worktrees;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: AcpSessionOptions['tools'];
  /** The host's latest pushes: the workflows' catalog, the subscriptions and the agents. */
  readonly snapshots: () => Snapshots;
  /** The project's release recipe, as `release.recipe` reads it. */
  readonly recipe: () => Promise<Recipe>;
  readonly now: () => number;
}

/**
 * What the live pipeline runs on: one adapter per step type (the merge queue for `merge`) and the release steps, and
 * `settled`, which resolves once every call of them still running for `key` (a slice's id, or `release:` and a
 * release's) has ended, its runner exited and its git or shell command gone (every call, when `key` is absent).
 */
interface LiveAdapters {
  readonly steps: StepAdapters;
  readonly mergeQueue: MergeQueue;
  readonly release: ReleaseAdapters;
  settled(key?: string): Promise<void>;
}

/** How much of a check's output is kept to say why it failed. */
const OUTPUT_TAIL = 4_000;
/** A check's output beats its dispatch's heartbeat at most this often, as a model step's runner does. */
const HEARTBEAT_EVERY_MS = 5_000;
const MODEL_STEPS = new Set<WorkflowStep['step_type']>(['agent', 'review', 'repair']);

/** What a model step runs from: its run's workflow and whether it builds in a worktree, and its slice's plan. */
const STEP_SOURCE = `SELECT r.workflow_slug AS workflowSlug, json_extract(r.pipeline_json, '$.usesWorktree') AS usesWorktree,
    s.id AS sliceId, s.title, s.spec_markdown AS plan
  FROM runs AS r JOIN slices AS s ON s.id = r.slice_id WHERE r.id = ?`;
/** The route the run's latest successful build ran on: a review must be another family. */
const BUILT_ON = `SELECT runner_kind AS runner, model_id AS model FROM step_dispatches
  WHERE run_id = ? AND step_type = 'agent' AND outcome = 'succeeded' ORDER BY ended_at DESC LIMIT 1`;
/** Why the run's latest step failed (a review that did not approve included), for a repair to fix. */
const LAST_FAILURE = `SELECT step_name AS step, coalesce(last_error, 'the reviewer gave ' || verdict) AS error FROM step_dispatches
  WHERE run_id = ? AND ((outcome NOT IN ('succeeded', 'interrupted') AND last_error IS NOT NULL) OR verdict <> 'approve')
  ORDER BY ended_at DESC, rowid DESC LIMIT 1`;
const VERDICT = 'SELECT verdict FROM step_dispatches WHERE id = ?';
const CHECK_COMMAND = 'SELECT check_command AS command FROM project_settings WHERE id = 1';
const RECORD_CHECK = `INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, duration_ms, created_at)
  VALUES (?, ?, ?, ?, ?, ?) RETURNING id`;
/** A release's milestone and the slices it ships, in plan order, in one statement. */
const RELEASE_SOURCE = `SELECT m.id AS milestoneId, nullif(m.code, '') AS code, m.title, r.idempotency_key AS releaseKey,
    (SELECT group_concat('- ' || s.title, char(10) ORDER BY s.position) FROM slices AS s
      WHERE s.milestone_id = m.id AND s.state IN ('completed', 'released')) AS shipped
  FROM releases AS r JOIN milestones AS m ON m.id = r.milestone_id WHERE r.id = ?`;

const failed = (summary: string, route?: StepSlotConfig): StepResult => ({ outcome: 'failed', summary, ...(route ? { route } : {}) });
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The host as the router sees it, or null until the server has sent both its workflows' catalog and its subscriptions. */
export function availabilityOf(snapshots: Snapshots, now: number): Availability | null {
  if (!snapshots.workflows || !snapshots.quota) return null;
  const spillWatermarkPercent = snapshots.config?.settings.spillWatermarkPercent;
  return { catalog: snapshots.workflows.catalog, subscriptions: snapshots.quota.subscriptions, now, ...(spillWatermarkPercent === undefined ? {} : { spillWatermarkPercent }) };
}

/** A model step's route over its own slots, a review away from the family its run was built on. */
function routeOf(conn: SqlConnection, runId: string, workflowSlug: string, step: WorkflowStep, tried: readonly StepSlotConfig[], availability: Availability): StepRoute {
  const builtOn = step.step_type === 'review' ? (conn.prepare(BUILT_ON).get(runId) as StepSlotConfig | undefined) ?? null : null;
  return routeStep({ workflowSlug, step, tried, builtOn }, availability);
}

/**
 * The hold (`quota`, `no_model` or `no_reviewer`) a started slice waits in because no slot can run its current model step
 * now, or null when it can run (or its step is no model step). Checked before each dispatch, so a quota that fills
 * mid-run holds the slice for a carry-on instead of failing its step.
 */
export function routeHold(conn: SqlConnection, rt: SliceRuntime, availability: Availability): UnifiedHold | null {
  const step = rt.workflow.steps.find((candidate) => candidate.step_name === rt.currentStep);
  if (!step || !MODEL_STEPS.has(step.step_type)) return null;
  const tried = rt.triedRoutes.filter((t) => t.step === step.step_name).map((t) => t.route);
  const routed = routeOf(conn, rt.runId, rt.workflow.slug, step, tried, availability);
  return routed.kind === 'hold' ? routed.hold : null;
}

/** Assembles the live adapters over `deps`. */
export function liveAdapters(deps: LiveDeps): LiveAdapters {
  const mergeQueue = new MergeQueue({
    conn: deps.conn,
    worktrees: deps.worktrees,
    retest: async (worktree, signal) => (await runCheck(deps, worktree.path, signal, () => undefined)).passed,
  });
  const calls = new Calls();
  const model = calls.step(modelStep(deps));
  const release = releaseAdapters(deps);
  return {
    steps: { agent: model, review: model, repair: model, command: calls.step(checkStep(deps)), merge: calls.step(mergeQueue) },
    mergeQueue,
    release: {
      notes: (context) => calls.track(`release:${context.releaseId}`, release.notes(context)),
      check: (context) => calls.track(`release:${context.releaseId}`, release.check(context)),
      publish: { publish: (request) => calls.track('release:publish', release.publish.publish(request)) },
    },
    settled: (key) => calls.settled(key),
  };
}

/**
 * The adapter calls still running, by key. A step's dispatch settles as soon as it is aborted; its call goes on until
 * its runner has exited and its command has ended, which a stop or drain awaits before the worktree or database goes.
 */
class Calls {
  private readonly running = new Map<Promise<void>, string>();

  track<T>(key: string, call: Promise<T>): Promise<T> {
    const ended: Promise<void> = call.then(() => undefined, () => undefined).finally(() => this.running.delete(ended));
    this.running.set(ended, key);
    return call;
  }

  /** A step adapter whose calls are tracked by their slice. */
  step(adapter: StepAdapter): StepAdapter {
    return { run: (context) => this.track(context.sliceId, adapter.run(context)) };
  }

  async settled(key?: string): Promise<void> {
    await Promise.all([...this.running].filter(([, of]) => key === undefined || of === key).map(([ended]) => ended));
  }
}

/**
 * Runs `command` through the shell in `cwd`; `onOutput` hears each sign of life. Aborting `signal` stops hearing it and
 * ends the command, and this rejects only once it has exited.
 */
function runShell(
  command: string, cwd: string, signal: AbortSignal, env: Readonly<Record<string, string>> = {}, onOutput: () => void = () => undefined,
): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn('sh', ['-c', command], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const take = (chunk: Buffer): void => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL);
      onOutput();
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    // Its output is no longer read, so `close` comes as soon as it has exited.
    const abort = (): void => {
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill();
    };
    signal.addEventListener('abort', abort, { once: true });
    // Only a command that never started has no `close` to wait for.
    child.once('error', (error) => {
      if (child.pid !== undefined) return;
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else resolve({ exitCode: code ?? 1, output });
    });
  });
}

interface CheckRun {
  readonly passed: boolean;
  readonly summary: string;
}

/**
 * Runs the project check in `cwd`; a project with none set passes. Its output beats `heartbeat` at most every
 * `HEARTBEAT_EVERY_MS`. When `record` is given, the run is kept in `check_runs` for the slice's evidence.
 */
async function runCheck(
  { conn, now }: Pick<LiveDeps, 'conn' | 'now'>, cwd: string, signal: AbortSignal, heartbeat: () => void, record?: { sliceId: string; dispatchId: string },
): Promise<CheckRun> {
  const { command } = conn.prepare(CHECK_COMMAND).get() as { command: string | null };
  if (command === null || command.trim() === '') return { passed: true, summary: 'No project check is set' };
  const started = now();
  let beat = started;
  const { exitCode, output } = await runShell(command, cwd, signal, {}, () => {
    const at = now();
    if (at - beat < HEARTBEAT_EVERY_MS) return;
    beat = at;
    heartbeat();
  });
  const passed = exitCode === 0;
  if (record) {
    conn.transaction(() => {
      const at = now();
      const row = conn.prepare(RECORD_CHECK).get(record.sliceId, record.dispatchId, command, passed ? 'passed' : 'failed', at - started, at) as { id: number };
      conn.changed('check_runs', row.id);
    });
  }
  return { passed, summary: passed ? 'The project check passed' : `The project check exited ${exitCode}: ${output.trim()}` };
}

/** The `command` step: the project check in the slice's build worktree. */
function checkStep(deps: LiveDeps): StepAdapter {
  return {
    async run({ sliceId, runId, dispatchId, signal, heartbeat }) {
      const build = deps.worktrees.buildFor(runId);
      if (!build) return failed(`Run ${runId} has no build worktree to check`);
      const ran = await runCheck(deps, build.path, signal, heartbeat, { sliceId, dispatchId });
      return ran.passed ? { outcome: 'succeeded', summary: ran.summary } : failed(ran.summary);
    },
  };
}

interface StepSource {
  readonly workflowSlug: string;
  readonly usesWorktree: number | null;
  readonly sliceId: string;
  readonly title: string;
  readonly plan: string;
}

/**
 * The model steps: routed over the step's own slots (a review away from the builder's family), then run as one turn of
 * one ACP session, as a worker with relay-mcp. A build or repair works in the slice's build worktree (made on its first
 * step); a review, or a read-only agent, only looks there; a thinking workflow without a worktree only looks at the repository. A review
 * passes on the verdict its reviewer gave through the `verdict` tool.
 */
function modelStep(deps: LiveDeps): StepAdapter {
  return {
    async run(context) {
      const routed = routeModelStep(deps, context);
      if ('outcome' in routed) return routed;
      try {
        return await runTurn(deps, context, routed);
      } catch (error) {
        return failed(reasonOf(error), routed.route);
      }
    },
  };
}

/** Where a model step runs: its slice, its route and how that route's runner starts. */
interface Routed {
  readonly source: StepSource;
  readonly route: StepSlotConfig;
  readonly launch: RunnerLaunch;
}

/** The step's route over its own slots (a review away from the builder's family), or why it cannot run now. */
function routeModelStep({ conn, snapshots, now }: LiveDeps, context: StepContext): Routed | StepResult {
  const source = conn.prepare(STEP_SOURCE).get(context.runId) as StepSource | undefined;
  if (!source) return failed(`Run ${context.runId} has no slice to work on`);
  const availability = availabilityOf(snapshots(), now());
  if (!availability) return failed('The host has not said yet which models it can run');
  const { step } = context;
  const routed = routeOf(conn, context.runId, source.workflowSlug, step, context.triedRoutes, availability);
  // The coordinator holds the slice before dispatching a step no slot can run (`routeHold`): this is only a guard.
  if (routed.kind === 'hold') return failed(`No model can run ${step.step_name} now (${routed.hold.code}: ${routed.hold.reason})`);
  const launch = runnerLaunch(routed.route.runner, availability.subscriptions);
  return typeof launch === 'string' ? failed(launch, routed.route) : { source, route: routed.route, launch };
}

/** Runs the step as one turn of a fresh ACP session, ended (and its runner gone) before this settles. */
async function runTurn(deps: LiveDeps, context: StepContext, { source, route, launch }: Routed): Promise<StepResult> {
  const { conn } = deps;
  const place = await workplace(deps, context, source);
  const agent = agentFor(deps.snapshots(), context);
  const acp = await AcpSession.start({
    conn, blobs: deps.blobs, spawn: deps.spawn, tools: deps.tools, route, now: deps.now, cwd: place.cwd, env: launch.launch.env,
    dialect: dialectFor(launch.providerKey), agentName: agent.name,
    command: [launch.launch.command, ...launch.launch.args],
    // Workspace access only: a read-only reviewer still records its verdict through the ToolServer, which goes by role.
    caller: { role: 'worker', readOnly: place.looksOnly || agent.readOnly, sessionId: randomUUID(), dispatchId: context.dispatchId },
  }, context.signal);
  const stop = (): void => acp.kill();
  context.signal.addEventListener('abort', stop, { once: true });
  try {
    const end = await acp.prompt(stepPrompt(conn, context, source, agent.instructions), 'step');
    const usage = { inputTokens: end.usage?.inputTokens ?? 0, outputTokens: end.usage?.outputTokens ?? 0, costUsd: 0 };
    if (end.state === 'failed') return { ...failed(end.stopReason ?? 'The runner failed', route), usage };
    return { ...verdictOf(conn, context), route, usage };
  } finally {
    context.signal.removeEventListener('abort', stop);
    acp.kill();
    await acp.exited;
  }
}

/** The host's agent for the step's role, or the role itself, edit-capable with no instructions, when the host has none. */
function agentFor(snapshots: Snapshots, { step }: StepContext): { name: string; instructions: string; readOnly: boolean } {
  const agent = snapshots.agents?.find((candidate) => candidate.role === step.role);
  return agent ?? { name: step.role ?? step.step_name, instructions: '', readOnly: false };
}

/** Where a model step works and whether it may change anything there. */
async function workplace({ worktrees }: LiveDeps, context: StepContext, source: StepSource): Promise<{ cwd: string; looksOnly: boolean }> {
  if (source.usesWorktree !== 1) return { cwd: worktrees.project.repoDir, looksOnly: true };
  const build = worktrees.buildFor(context.runId) ?? await worktrees.createBuild(context.runId, `relay/${source.sliceId}/${context.runId.slice(0, 8)}`);
  return { cwd: build.path, looksOnly: context.step.step_type === 'review' };
}

/** A finished turn's outcome: a review passes only on the verdict its reviewer recorded. */
function verdictOf(conn: SqlConnection, context: StepContext): Pick<StepResult, 'outcome' | 'verdict' | 'summary'> {
  if (context.step.step_type !== 'review') return { outcome: 'succeeded' };
  const { verdict } = conn.prepare(VERDICT).get(context.dispatchId) as { verdict: StepResult['verdict'] | null };
  if (!verdict) return { outcome: 'failed', summary: 'The reviewer gave no verdict' };
  return { outcome: 'succeeded', verdict, summary: `Reviewer: ${verdict}` };
}

/** What a model step is told: its agent's instructions, the slice's plan, and what this step is to do. */
function stepPrompt(conn: SqlConnection, context: StepContext, source: StepSource, instructions: string): string {
  const { step } = context;
  const task = ((): string => {
    if (step.step_type === 'review') {
      const decisions = context.decisions.map((d) => `${d.n}. ${d.sentence} (${d.reason})`).join('\n') || 'None recorded.';
      return `Review the change in this folder against the slice's plan and the milestone's decisions:\n${decisions}\n\n`
        + 'Then give exactly one verdict with the relay `verdict` tool: approve, approve_with_fixes, changes_needed or needs_decision.';
    }
    if (step.step_type === 'repair') {
      const last = conn.prepare(LAST_FAILURE).get(context.runId) as { step: string; error: string } | undefined;
      return `Repair this slice's work in this folder. ${last ? `Step ${last.step} failed: ${last.error}` : 'Its last check failed.'}`;
    }
    return `Do step "${step.step_name}" of this slice in this folder.`;
  })();
  return [instructions.trim(), `# Slice: ${source.title}\n\n${source.plan.trim()}`, `# Task\n\n${task}`].filter(Boolean).join('\n\n');
}

/** The release steps: notes from the milestone, the project check on the repository, the publish through the recipe. */
function releaseAdapters(deps: LiveDeps): ReleaseAdapters {
  const { conn, worktrees } = deps;
  return {
    notes: ({ releaseId }) => Promise.resolve(releaseNotes(conn, releaseId)),
    async check({ signal, heartbeat }) {
      const ran = await runCheck(deps, worktrees.project.repoDir, signal, heartbeat);
      if (!ran.passed) throw new Error(ran.summary);
    },
    publish: { publish: async (request) => publisherFor(deps, await deps.recipe()).publish(request) },
  };
}

/**
 * The release's notes, listing the slices it ships, and its version: the milestone's code (else the start of its id)
 * and the release's number, so every release of every milestone has its own.
 */
function releaseNotes(conn: SqlConnection, releaseId: string): { notes: string; version: string } {
  const row = conn.prepare(RELEASE_SOURCE).get(releaseId) as
    { milestoneId: string; code: string | null; title: string; releaseKey: string; shipped: string | null } | undefined;
  if (!row) throw new Error(`No release ${releaseId}`);
  const number = row.releaseKey.slice(row.releaseKey.lastIndexOf(':') + 1);
  const version = `${row.code ?? row.milestoneId.slice(0, 8)}.${number}`;
  return { version, notes: `${row.title}\n\n${row.shipped ?? ''}`.trim() };
}

/** The publish the recipe names. */
function publisherFor({ worktrees }: LiveDeps, recipe: Recipe): PublishAdapter {
  const { project } = worktrees;
  switch (recipe.kind) {
    case 'none':
      return { publish: async ({ version }) => ({ version, commitId: await worktrees.mainHead() }) };
    case 'tag':
      return gitTagPublisher(project);
    case 'command':
      return commandPublisher((command, env, signal) => runShell(command, project.repoDir, signal, env), recipe.command);
    case 'registry':
      return {
        publish: () => Promise.reject(new Error('A registry release is built by relay-updater, which this engine cannot reach: publish it from the server')),
      };
  }
}
