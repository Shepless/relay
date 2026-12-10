// The live adapters the pipeline runs on: a model step (`agent`, `review`, `repair`) routed over its own slots and run in one ACP session in the slice's
// build worktree; a `command` step running the project check there and recording it in `check_runs`; the merge queue, re-testing with the same check,
// recorded the same way; and the release steps (notes from the milestone, the check on the repository, the publish through the project's recipe). The engine
// never runs Docker and never holds `UPDATER_TOKEN`: a registry release's image is built and pushed by `relay-updater`, over `host.release.job`.
import type { RpcOutput, StepOutputKind, StepSlotConfig, WorkflowStep } from '@relay-v3/contract';
import { EfficiencyStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AcpSession, type AcpSessionOptions, type RelayMcp } from '../acp/session';
import { runnerLaunch, type RunnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { changedPaths, revParse, runGit } from '../git/git';
import { MergeQueue, sliceCommitMessage } from '../git/merge-queue';
import { WorktreeSetupError } from '../git/worktree-setup';
import type { Worktree, Worktrees } from '../git/worktrees';
import type { AgentPrompt, PromptAssembler } from '../knowledge/deliver';
import { ensureVersionFree, nextReleaseVersion } from '../release/version';
import { commandPublisher, gitTagPublisher, registryPublisher, type PublishAdapter, type PublishRequest } from '../release/publish';
import type { ReleaseAdapters } from '../release/runner';
import { ReleaseStore } from '../release/store';
import { routeStep, type Availability, type StepRoute } from '../routing/router';
import { agentNamed, agentWithRole } from '../tools/agents';
import type { HostBridge } from '../tools/preview';
import { ChatReads } from '../views/chat-reads';
import { withLease, type LeaseClient, type Snapshots } from '../views/session';
import type { ResourceBudget } from './containment';
import type { UnifiedHold } from './fsm';
import { REBASE_REPAIR, REPLAN, RESOLVE_CONFLICT, stepNamed, type FailureKind } from './policy';
import { checkCommand, insertCheckRun, type CheckResult } from './project-check';
import { runCommand, type CommandResult } from './run-command';
import type { StepAdapter, StepAdapters, StepContext, StepResult } from './runner';
import { clearResolution, finishResolution, pendingResolution, prepareRebase, prepareResolution, rollbackResolution, type Prepared } from './resolve-conflict';
import { RuntimeStore, type SliceRuntime } from './runtime';
import { checkRepairScope, pathsIn } from './scope-guard';
import { buildSliceTask } from './slice-prompt';

type Recipe = RpcOutput<'release.recipe'>['recipe'];

export interface LiveDeps {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly worktrees: Worktrees;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: RelayMcp;
  /** The host's latest pushes: the workflows' catalog, the subscriptions and the agents. */
  readonly snapshots: () => Snapshots;
  /** The project's release recipe, as `release.recipe` reads it. */
  readonly recipe: () => Promise<Recipe>;
  readonly now: () => number;
  /** The project's `records/` folder: the attached records a step's prompt names are resolved under it; without it, none are named. */
  readonly recordsDir?: string;
  /** Makes each model step's prompt from the rules and the packs for its role and the slice's lanes; without it, the step gets only its agent's instructions. */
  readonly assemble?: PromptAssembler;
  /** Global concurrency leases (`agent`/`test`) kept over IPC so active work never idles the engine. */
  readonly leases?: LeaseClient;
  /** The engine's hop to its host: a registry release's image jobs go to `relay-updater` over it (`host.release.job`). */
  readonly bridge?: Pick<HostBridge, 'host'>;
  /** How often a registry release's sidecar job is polled; 2 s unless a test says otherwise. */
  readonly releasePollMs?: number;
}

/** The live adapters: model steps, command check, merge queue, release steps, and `settled` to await in-flight work. */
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
/** A file a docs-only change may touch: documentation, Relay's own records (`.relay/**`) or a `.gitignore`. */
const DOC_FILE = /\.(md|mdx|txt|rst)$|^\.relay\/|(^|\/)\.gitignore$/i;
/** The workflows whose docs-only changes skip the project check. */
const DOCS_FAST_WORKFLOWS = new Set(['docs', 'revert']);
/** A proof a docs-scoped check can rule: the paths it names in the diff (`diff`, `git`) or on disk (`file`, `docs`). */
const PATH_PROOF = /\b(?:(diff|git)|files?|docs?|markdown)\b/i;
/** A doc path a check names, relative and inside the worktree: no segment starts with `.`, so no `..`, and never absolute. */
const DOC_PATH = /(?<![\w./-])(?:\.\/)?((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:md|mdx|txt|rst))\b/gi;
const RUN_WORKFLOW = 'SELECT workflow_slug AS slug FROM runs WHERE id = ?';

/** What a model step runs from: its run's workflow and whether it builds in a worktree, and its slice's plan. */
const STEP_SOURCE = `SELECT r.workflow_slug AS workflowSlug, r.workflow_kind AS workflowKind, json_extract(r.pipeline_json, '$.usesWorktree') AS usesWorktree,
    s.id AS sliceId, s.title, s.spec_markdown AS plan, s.lanes_json AS lanes
  FROM runs AS r JOIN slices AS s ON s.id = r.slice_id WHERE r.id = ?`;
/** The route the run's latest successful build or repair ran on: a review must be another family. */
const BUILT_ON = `SELECT runner_kind AS runner, model_id AS model FROM step_dispatches
  WHERE run_id = ? AND step_type IN ('agent', 'repair') AND outcome = 'succeeded' ORDER BY ended_at DESC, rowid DESC LIMIT 1`;
/**
 * Why the run's latest step other than a repair failed (a review that did not approve included, with its findings), for a repair to fix:
 * a failed repair never replaces the original review findings or test errors a next repair still has to fix.
 */
const LAST_FAILURE = `SELECT id, step_name AS step, coalesce(last_error, 'the reviewer gave ' || verdict) AS error, findings_json AS findings,
    failure_kind AS failureKind
  FROM step_dispatches
  WHERE run_id = ? AND step_type <> 'repair' AND ((outcome NOT IN ('succeeded', 'interrupted') AND last_error IS NOT NULL) OR verdict <> 'approve')
  ORDER BY ended_at DESC, rowid DESC LIMIT 1`;
/** The output of the failed check run a `command` step left (kept in a blob: its `last_error` holds only the output's tail). */
const FAILED_CHECK_OUTPUT = "SELECT output_hash AS hash FROM check_runs WHERE dispatch_id = ? AND outcome = 'failed' AND output_hash IS NOT NULL ORDER BY id DESC LIMIT 1";
/** What a repair is shown of a check's full output beyond the error's tail, at most. */
const EXCERPT_MAX_CHARS = 4096;
/** The lines a failing check's runners print for what failed (vitest/jest `FAIL`, pytest `FAILED`, TAP `not ok`, tsc `error TS`, assertion errors). */
const FAILING_LINE = /\bFAIL(?:ED)?\b|\bnot ok\b|\berror TS\d+|AssertionError/;
/** What the slice's one replan said to do instead, for each step of the run it restarted in. */
const REPLAN_NOTES = `SELECT d.summary FROM pipeline_runtime AS p JOIN step_dispatches AS d ON d.id = p.replan_dispatch_id
  WHERE p.run_id = ? AND d.outcome = 'succeeded'`;
const VERDICT = 'SELECT verdict, summary, findings_json AS findings FROM step_dispatches WHERE id = ?';
const LATEST_PASSING_CHECK = `SELECT command, counts_known AS countsKnown, passed, failed FROM check_runs
  WHERE slice_id = ? AND outcome = 'passed' ORDER BY id DESC LIMIT 1`;
/** A check whose proof is its tests (`tests`, `Test`, `test suite`: `LIKE` ignores case). */
const TEST_PROOF = "proof LIKE 'test%'";
/** A passing check proves the slice's test-proved checks, ruled whole by its step: a reason from an earlier ruling is cleared. */
const MEET_TESTS = `UPDATE acceptance_checks SET met = 1, ruled_by = ?, ruled_at = ?, ruled_reason = NULL
  WHERE slice_id = ? AND ${TEST_PROOF} AND met = 0 RETURNING id`;
/** The slice's other unruled checks, which a docs-scoped check may rule from the doc paths they name. */
const UNRULED_NON_TEST = `SELECT id, text, proof FROM acceptance_checks WHERE slice_id = ? AND NOT ${TEST_PROOF} AND met = 0`;
const MARK_CHECK_MET = 'UPDATE acceptance_checks SET met = 1, ruled_by = ?, ruled_at = ?, ruled_reason = NULL WHERE id = ?';
/** A release's milestone and the slices it ships (completed, not yet released by an earlier release), in plan order, in one statement. */
const RELEASE_SOURCE = `SELECT m.id AS milestoneId, m.title, r.idempotency_key AS releaseKey,
    (SELECT group_concat('- ' || s.title, char(10) ORDER BY s.position) FROM slices AS s
      WHERE s.milestone_id = m.id AND s.state = 'completed') AS shipped
  FROM releases AS r JOIN milestones AS m ON m.id = r.milestone_id WHERE r.id = ?`;

const failed = (summary: string, route?: StepSlotConfig, failureKind?: FailureKind): StepResult =>
  ({ outcome: 'failed', summary, ...(route ? { route } : {}), ...(failureKind ? { failureKind } : {}) });
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The last thing the agent said in `sessionId`, from its newest items. */
export function lastWords(reads: ChatReads, sessionId: string): string {
  const last = (reads.transcript(sessionId, undefined, 20).items ?? []).filter((item) => item.kind === 'assistant_message').at(-1);
  return last && 'text' in last ? last.text.trim() : '';
}

/** The host as the router sees it, or null until the server has sent both its workflows' catalog and its subscriptions. */
export function availabilityOf(snapshots: Snapshots, now: number): Availability | null {
  if (!snapshots.workflows || !snapshots.quota) return null;
  const spillWatermarkPercent = snapshots.config?.settings.spillWatermarkPercent;
  return { catalog: snapshots.workflows.catalog, subscriptions: snapshots.quota.subscriptions, now, ...(spillWatermarkPercent === undefined ? {} : { spillWatermarkPercent }) };
}

/**
 * A model step's route over its own slots, a review away from the family its run was built on (a coordinated worker's
 * too). Routes that `failed` to run are never taken again; once a review's rival reviewers have all failed to run, the
 * router may fall back, audited, to the builder's own family.
 */
export function routeOf(
  conn: SqlConnection, runId: string, workflowSlug: string, step: WorkflowStep, tried: readonly StepSlotConfig[], availability: Availability,
  failed: readonly StepSlotConfig[] = [],
): StepRoute {
  const builtOn = step.step_type === 'review' ? (conn.prepare(BUILT_ON).get(runId) as StepSlotConfig | undefined) ?? null : null;
  return routeStep({ workflowSlug, step, tried, builtOn, excluded: failed, allowSameFamilyFallback: failed.length > 0 }, availability);
}

/**
 * The hold (`quota`, `no_model` or `no_reviewer`) a started slice waits in when no slot can run its current model step now, or null.
 * `replanStep` is what the one replan runs on, as the runner dispatches it (`WorkflowRunner.currentStep`).
 */
export function routeHold(conn: SqlConnection, rt: SliceRuntime, availability: Availability, replanStep: WorkflowStep | null): UnifiedHold | null {
  const step = stepNamed(rt.workflow, rt.currentStep, replanStep);
  if (!step || !MODEL_STEPS.has(step.step_type)) return null;
  const tried = rt.triedRoutes.filter((t) => t.step === step.step_name);
  const failed = tried.filter((t) => t.executionFailed).map((t) => t.route);
  const routed = routeOf(conn, rt.runId, rt.workflow.slug, step, tried.map((t) => t.route), availability, failed);
  return routed.kind === 'hold' ? routed.hold : null;
}

/** Assembles the live adapters over `deps`. */
export function liveAdapters(deps: LiveDeps): LiveAdapters {
  const mergeQueue = new MergeQueue({
    conn: deps.conn,
    worktrees: deps.worktrees,
    retest: (worktree, { sliceId, runId, dispatchId, step, signal, heartbeat }) =>
      runCheck(deps, worktree.path, signal, heartbeat, { sliceId, runId, dispatchId, step, worktree }),
  });
  const calls = new Calls();
  const model = calls.step(modelStep(deps));
  const merge: StepAdapter = {
    async run(context) {
      const merged = await mergeQueue.run(context);
      // A workflow with no check never confirms a resolved conflict (`checkStep`): the landed merge is what forgets its rollback refs.
      // The commit is already on main, so a failed ref deletion must not fail the step; a stale ref is only clutter.
      if (merged.outcome === 'succeeded') await clearResolution(deps.worktrees, context.runId).catch(() => null);
      return merged;
    },
  };
  const release = releaseAdapters(deps);
  return {
    steps: { agent: model, review: model, repair: model, command: calls.step(checkStep(deps)), merge: calls.step(merge) },
    mergeQueue,
    release: {
      notes: (context) => calls.track(`release:${context.releaseId}`, release.notes(context)),
      check: (context) => calls.track(`release:${context.releaseId}`, release.check(context)),
      // A publish holds a `test` lease (it builds and pushes), kept by the dispatch's heartbeats while the sidecar works.
      publish: { publish: (request) => {
        const key = request.releaseId ?? request.idempotencyKey;
        return calls.track(`release:${key}`, withLease(deps.leases, 'test', key, () => release.publish.publish(request), request.signal));
      } },
    },
    settled: (key) => calls.settled(key),
  };
}

/** Adapter calls still running, by key, awaited on stop or drain before the worktree or database closes. */
class Calls {
  private readonly running = new Map<Promise<void>, string>();
  track<T>(key: string, call: Promise<T>): Promise<T> {
    const ended: Promise<void> = call.then(() => undefined, () => undefined).finally(() => this.running.delete(ended));
    this.running.set(ended, key);
    return call;
  }
  step(adapter: StepAdapter): StepAdapter {
    return { run: (context) => this.track(context.sliceId, adapter.run(context)) };
  }
  async settled(key?: string): Promise<void> {
    await Promise.all([...this.running].filter(([, of]) => key === undefined || of === key).map(([ended]) => ended));
  }
}

/** A check's outcome; `failureKind`: how one that did not pass ended (only `tests_failed` is something a repair can fix). */
interface CheckRun { readonly passed: boolean; readonly summary: string; readonly failureKind?: FailureKind }

/** The check run a `command` step keeps as the slice's evidence, and the step's own limits on it. */
interface CheckRecord { readonly sliceId: string; readonly runId: string; readonly dispatchId: string; readonly step: WorkflowStep; readonly worktree: Worktree }

/** Skips the full project check for `docs` and `revert` slices whose changed files are all documentation, and rules the doc paths their checks name. */
async function docsFastCheck(deps: CheckDeps, record: CheckRecord): Promise<CheckRun | null> {
  const slug = (deps.conn.prepare(RUN_WORKFLOW).get(record.runId) as { slug: string | null } | undefined)?.slug;
  if (!slug || !DOCS_FAST_WORKFLOWS.has(slug)) return null;
  const started = deps.now();
  const changed = await deps.worktrees.changedFiles(record.worktree);
  if (changed.length === 0 || !changed.every((file) => DOC_FILE.test(file))) return null;
  const summary = `Docs-scoped check passed (${changed.length} doc file${changed.length === 1 ? '' : 's'}; skipped project check)`;
  const ran: CheckResult & Pick<CommandResult, 'outputTail' | 'summary'> = {
    passed: true, classification: 'passed', exitCode: 0, signal: null,
    output: summary, outputTail: summary, counts: null, durationMs: Math.max(0, deps.now() - started), summary,
  };
  recordCheck(deps, record, 'docs-scoped-check', ran);
  ruleDocsProofs(deps, record, changed);
  return { passed: true, summary };
}

/** Rules met each unruled check with a path proof that names doc paths, every one of them in the diff (diff proofs) or on disk; any other stays for the owner. */
function ruleDocsProofs({ conn, now }: Pick<LiveDeps, 'conn' | 'now'>, { sliceId, step, worktree }: CheckRecord, changed: readonly string[]): void {
  const inDiff = new Set(changed);
  const mark = conn.prepare(MARK_CHECK_MET);
  const at = now();
  conn.transaction(() => {
    let ruled = false;
    for (const { id, text, proof } of conn.prepare(UNRULED_NON_TEST).all(sliceId) as { id: number; text: string; proof: string }[]) {
      const kind = PATH_PROOF.exec(proof);
      const refs = [...`${proof} ${text}`.matchAll(DOC_PATH)].map((match) => match[1]!);
      if (!kind || refs.length === 0 || !refs.every((ref) => (kind[1] ? inDiff.has(ref) : existsSync(join(worktree.path, ref))))) continue;
      mark.run(step.step_name, at, id);
      conn.changed('acceptance_checks', id);
      ruled = true;
    }
    if (ruled) conn.changed('slices', sliceId); // the plan view reads a slice's checks through it
  });
}

/** What running the project check reaches: the worktree's changed files only for a docs-only fast pass. */
type CheckDeps = Pick<LiveDeps, 'conn' | 'blobs' | 'now' | 'leases'> & { readonly worktrees: Pick<Worktrees, 'changedFiles'> };

/**
 * Runs the project check in `cwd` (or fast-passes docs-only `docs` and `revert` slices) under a `test` lease; beats `heartbeat` at most
 * every `HEARTBEAT_EVERY_MS`. With a `record`, the run is kept as the slice's evidence and held to its step's limits.
 */
export async function runCheck(deps: CheckDeps, cwd: string, signal: AbortSignal, heartbeat: () => void, record?: CheckRecord): Promise<CheckRun> {
  if (record) {
    const fast = await docsFastCheck(deps, record);
    if (fast) return fast;
  }
  const command = checkCommand(deps.conn);
  if (command === null) return { passed: true, summary: 'No project check is set' };
  let beat = deps.now();
  const idle = record?.step.idle_timeout_ms;
  const ran = await withLease(deps.leases, 'test', record?.dispatchId ?? '', ({ budget, waitMs }) => runCommand({
    command, cwd, signal, checkDeps: true, budget, leaseWaitMs: waitMs,
    ...(record ? { timeoutMs: record.step.timeout_ms } : {}), ...(idle ? { idleTimeoutMs: idle } : {}),
    onOutput: () => {
      const at = deps.now();
      if (at - beat < HEARTBEAT_EVERY_MS) return;
      beat = at;
      heartbeat();
    },
  }), signal);
  if (record) recordCheck(deps, record, command, ran);
  if (ran.passed) return { passed: true, summary: 'The project check passed' };
  return { passed: false, failureKind: ran.classification as FailureKind, summary: `The project check: ${ran.summary}\n${ran.outputTail.trim().slice(-OUTPUT_TAIL)}` };
}

/** Keeps the run in `check_runs` (its output as a blob) and, when it passed, marks the slice's test-proved checks met. */
function recordCheck({ conn, blobs, now }: Pick<LiveDeps, 'conn' | 'blobs' | 'now'>, record: CheckRecord, command: string, ran: CheckResult): void {
  conn.transaction(() => {
    insertCheckRun(conn, blobs, { sliceId: record.sliceId, dispatchId: record.dispatchId, command, result: ran, at: now() });
    if (!ran.passed) return;
    const met = conn.prepare(MEET_TESTS).all(record.step.step_name, now(), record.sliceId) as { id: number }[];
    for (const { id } of met) conn.changed('acceptance_checks', id);
    if (met.length > 0) conn.changed('slices', record.sliceId); // the plan view reads a slice's checks through it
  });
}

/**
 * The `command` step: the project check in the slice's build worktree; with none to check in, the check did not run. On a
 * build a merge recovery just changed (a resolved conflict or a rebase repair), a pass confirms the recovery; failing
 * tests keep the rebased build for its rebase repair to fix; a check that could not run or ran out of time rolls it back.
 */
function checkStep(deps: LiveDeps): StepAdapter {
  return {
    async run({ sliceId, runId, dispatchId, step, signal, heartbeat }) {
      const build = deps.worktrees.buildFor(runId);
      if (!build) return failed(`Run ${runId} has no build worktree to check`, undefined, 'did_not_run');
      const ran = await runCheck(deps, build.path, signal, heartbeat, { sliceId, runId, dispatchId, step, worktree: build });
      const recovered = new RuntimeStore(deps.conn).inMergeRecovery(runId) && await pendingResolution(deps.worktrees, runId);
      if (ran.passed) {
        if (recovered) await clearResolution(deps.worktrees, runId);
        return { outcome: 'succeeded', summary: ran.summary };
      }
      if (!recovered || ran.failureKind === 'tests_failed') return failed(ran.summary, undefined, ran.failureKind);
      await rollbackResolution(deps.worktrees, build);
      return failed(`The check could not finish on the rebased build, which was rolled back: ${ran.summary}`, undefined, ran.failureKind);
    },
  };
}

interface StepSource {
  readonly workflowSlug: string; readonly workflowKind: string; readonly usesWorktree: number | null;
  readonly sliceId: string; readonly title: string; readonly plan: string; readonly lanes: string;
}

/** Model steps: routed over step slots, run in one ACP turn; reviews pass on their recorded `verdict` tool call. */
function modelStep(deps: LiveDeps): StepAdapter {
  return {
    async run(context) {
      if (context.step.step_name === RESOLVE_CONFLICT) return resolveConflict(deps, context);
      if (context.step.step_name === REBASE_REPAIR) return rebaseRepair(deps, context);
      const routed = routeModelStep(deps, context);
      if ('outcome' in routed) return routed;
      try {
        return await withLease(deps.leases, 'agent', context.runId, ({ budget }) => runTurn(deps, context, routed, budget), context.signal);
      } catch (error) {
        return failed(reasonOf(error), routed.route, error instanceof WorktreeSetupError ? 'did_not_run' : abortKind(context, 'runner_error'));
      }
    },
  };
}

interface Routed { readonly source: StepSource; readonly route: StepSlotConfig; readonly launch: RunnerLaunch; readonly fallback: boolean }

/** A review's runner abort (`no_verdict`, `runner_error`): the runner switches reviewer on it. Undefined for any other step. */
const abortKind = ({ step }: Pick<StepContext, 'step'>, kind: 'no_verdict' | 'runner_error'): FailureKind | undefined =>
  (step.step_type === 'review' ? kind : undefined);

/**
 * The one merge-conflict resolution: the build squashed and replayed onto a fresh main, the Coder's turn on what
 * conflicted (none when it replays cleanly), then the result checked and committed. Any failure rolls the build back
 * to its tip before the resolution and fails as `merge_conflict`, which the runner holds as `merge_failed`.
 */
async function resolveConflict(deps: LiveDeps, context: StepContext): Promise<StepResult> {
  const build = deps.worktrees.buildFor(context.runId);
  if (!build?.branch) return failed(`Run ${context.runId} has no build worktree to resolve`, undefined, 'merge_conflict');
  try {
    return await recover(deps, context, build, prepareResolution);
  } catch (error) {
    await rollbackResolution(deps.worktrees, deps.worktrees.buildFor(context.runId) ?? build).catch(() => null);
    return failed(`Could not resolve the merge conflict (rolled back): ${reasonOf(error)}`, error instanceof RecoveryError ? error.route : undefined, 'merge_conflict');
  }
}

/**
 * A rebase repair: the build replayed onto the latest main (kept rebased across attempts, its pre-rebase tip kept for
 * rollback), then the Coder's repair turn there on the failing check's output, held to what the build changed
 * (`scope-guard`), and committed. Should main have moved into a conflict meanwhile, the turn resolves it instead. A turn
 * that fails keeps the rebased build for the next attempt; a git failure or a conflict left unresolved rolls it back.
 */
async function rebaseRepair(deps: LiveDeps, context: StepContext): Promise<StepResult> {
  const build = deps.worktrees.buildFor(context.runId);
  if (!build?.branch) return failed(`Nothing committed to merge: rebuild needed (run ${context.runId} has no build worktree to repair)`, undefined, 'empty_build');
  try {
    return await recover(deps, context, build, prepareRebase);
  } catch (error) {
    await rollbackResolution(deps.worktrees, deps.worktrees.buildFor(context.runId) ?? build).catch(() => null);
    return failed(`Could not repair the rebased build (rolled back): ${reasonOf(error)}`, error instanceof RecoveryError ? error.route : undefined);
  }
}

/** A recovery's failure after its Coder was routed, carrying the route it ran on. */
class RecoveryError extends Error {
  constructor(message: string, readonly route: StepSlotConfig) {
    super(message);
  }
}

/**
 * The shared body of a merge recovery: `prepare` replays the build onto main, then the Coder's turn resolves what
 * conflicted and the result is checked and committed; with nothing conflicted, a rebase repair's turn repairs the
 * rebased build (`runTurn` commits it), while a resolution needs no turn. Throws why it could not recover.
 */
async function recover(
  deps: LiveDeps, context: StepContext, build: Worktree,
  prepare: (worktrees: Worktrees, build: Worktree, message: string, signal: AbortSignal) => Promise<Prepared>,
): Promise<StepResult> {
  const title = (deps.conn.prepare(STEP_SOURCE).get(context.runId) as StepSource | undefined)?.title;
  const message = sliceCommitMessage(title, context.sliceId);
  const prepared = await prepare(deps.worktrees, build, message, context.signal);
  const conflicted = prepared.conflicted.length > 0 ? prepared.conflicted : undefined;
  const repairs = context.step.step_name === REBASE_REPAIR;
  if (!conflicted && !repairs) return recovered(prepared, await finishResolution(prepared.build, prepared.main, message, context.signal), null, 'replayed cleanly');
  const routed = routeModelStep(deps, context);
  if ('outcome' in routed) throw new Error(routed.summary ?? 'No model can run the recovery now');
  const turn = await withLease(deps.leases, 'agent', context.runId, ({ budget }) => runTurn(deps, context, routed, budget, conflicted), context.signal);
  // A repair turn that failed (its scope guard reverted it, or its runner failed) keeps the rebased build for the next attempt.
  if (!conflicted) return turn.outcome === 'failed' ? turn : { ...turn, summary: `Rebased onto main at ${prepared.main.slice(0, 12)} and repaired: ${turn.summary ?? ''}`.trim() };
  if (turn.outcome === 'failed') throw new RecoveryError(turn.summary ?? 'The Coder could not resolve the conflict', routed.route);
  return recovered(prepared, await finishResolution(prepared.build, prepared.main, message, context.signal), turn, `resolved ${conflicted.length} conflicted files`);
}

/** A recovery's success: the build replayed onto `main` and committed at `headCommit`. */
const recovered = (prepared: Prepared, headCommit: string, turn: StepResult | null, how: string): StepResult =>
  ({ ...turn, outcome: 'succeeded', summary: `Squashed onto main at ${prepared.main.slice(0, 12)} and ${how}: ${headCommit.slice(0, 12)}`, headCommit, worktreeId: prepared.build.id });

/** The step's route over its own slots (a review away from the builder's family), or why it cannot run now. */
function routeModelStep({ conn, snapshots, now }: LiveDeps, context: StepContext): Routed | StepResult {
  const source = conn.prepare(STEP_SOURCE).get(context.runId) as StepSource | undefined;
  if (!source) return failed(`Run ${context.runId} has no slice to work on`);
  const availability = availabilityOf(snapshots(), now());
  if (!availability) return failed('The host has not said yet which models it can run');
  const { step } = context;
  const routed = routeOf(conn, context.runId, source.workflowSlug, step, context.triedRoutes, availability, context.failedRoutes);
  // The coordinator holds the slice before dispatching a step no slot can run (`routeHold`): this is only a guard.
  if (routed.kind === 'hold') return failed(`No model can run ${step.step_name} now (${routed.hold.code}: ${routed.hold.reason})`);
  const launch = runnerLaunch(routed.route.runner, availability.subscriptions);
  if (typeof launch === 'string') return failed(launch, routed.route, abortKind(context, 'runner_error'));
  return { source, route: routed.route, launch, fallback: routed.fallback === true };
}

/** Runs the step as one turn of a fresh ACP session, ended (and its runner gone) before this settles; a worktree build step is contained by `budget`. */
async function runTurn(deps: LiveDeps, context: StepContext, { source, route, launch, fallback }: Routed, budget?: ResourceBudget, conflicted?: readonly string[]): Promise<StepResult> {
  context.routed(route);
  const place = await workplace(deps, context, source);
  const agent = agentFor(deps.snapshots(), context);
  const sessionId = randomUUID();
  const acp = await AcpSession.start({
    conn: deps.conn, blobs: deps.blobs, spawn: deps.spawn, tools: deps.tools, route, now: deps.now, cwd: place.cwd, env: launch.launch.env,
    dialect: dialectFor(launch.providerKey), agentName: agent.name, command: [launch.launch.command, ...launch.launch.args],
    // Only a worktree build/repair runner is contained by the `agent` lease's budget; review/replan/main-checkout steps run uncontained.
    caller: { role: 'worker', sessionId, dispatchId: context.dispatchId }, ...(place.writable && budget ? { budget } : {}),
  }, context.signal);
  const stop = (): void => acp.kill();
  context.signal.addEventListener('abort', stop, { once: true });
  try {
    const builds = source.workflowKind === 'delivery' && place.writable ? place.build : undefined;
    const scope = await buildScope(context, place.build, builds, conflicted !== undefined);
    const ask = conflicted ? resolveTask(conflicted) : stepTask(deps, context, builds !== undefined, scope.buildFiles, scope.reviewed);
    const task = await buildSliceTask(deps.conn, deps.recordsDir, { id: context.sliceId, title: source.title, plan: source.plan }, conflicted ? 'none' : context.step.step_type === 'review' ? 'review' : 'build', ask);
    const end = await acp.prompt(await promptOf(deps, { sessionId, role: agent.role, instructions: agent.instructions, lanes: JSON.parse(source.lanes) as string[], task }), 'step');
    const usage = turnUsage(deps.conn, context.dispatchId, route.model, end.usage);
    const ran = { route, usage, ...(fallback ? { fallback: true as const } : {}) };
    if (end.state === 'failed') return { ...failed(end.stopReason ?? 'The runner failed', route, abortKind(context, 'runner_error')), ...ran };
    const said = lastWords(new ChatReads(deps.conn, (hash) => deps.blobs.read(hash)), sessionId);
    return { ...withLastWords(await turnOutcome(deps, context, source, { builds, buildFiles: scope.buildFiles, conflicted }), said), ...ran };
  } finally {
    context.signal.removeEventListener('abort', stop);
    acp.kill();
    await acp.exited;
  }
}

/** Real turn telemetry and estimated cost for a dispatch, falling back to `end.usage` when no turn row was recorded. */
export function turnUsage(conn: SqlConnection, dispatchId: string, model: string, fallback: { inputTokens: number; outputTokens: number } | null): NonNullable<StepResult['usage']> {
  const t = new EfficiencyStore(conn).dispatchTelemetry(dispatchId, model);
  return {
    inputTokens: t.inputTokens || fallback?.inputTokens || 0, outputTokens: t.outputTokens || fallback?.outputTokens || 0,
    cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens, thoughtTokens: t.thoughtTokens,
    costUsd: t.costUsd, costSource: t.costSource, activeMs: t.activeMs, waitMs: t.waitMs, heldMs: 0, telemetryQuality: t.telemetryQuality,
  };
}

/** The step's prompt, made with the rules and the packs for its role and lanes when it can be; else its agent's instructions, then its task. */
export const promptOf = ({ assemble }: Pick<LiveDeps, 'assemble'>, input: AgentPrompt): Promise<string> | string =>
  (assemble ? assemble(input) : [input.instructions.trim(), input.task].filter(Boolean).join('\n\n'));

/** `result` with the agent's last words, kept even when it never called the tool its step asked for: added to why it failed, else its summary when it has none. */
function withLastWords<T extends Pick<StepResult, 'outcome' | 'summary'>>(result: T, said: string): T {
  if (!said) return result;
  return { ...result, summary: result.outcome === 'failed' ? `${result.summary ?? 'Failed'}. Its last words: ${said}` : result.summary ?? said };
}

/** The host's agent the step names or whose role it plays (ignoring case), or the role itself with no instructions when the host has none. */
export function agentFor(snapshots: Snapshots, { step }: Pick<StepContext, 'step'>): { name: string; role: string; instructions: string } {
  const role = step.role ?? step.step_name;
  const agent = step.role === null ? undefined : agentNamed(snapshots.agents, step.role) ?? agentWithRole(snapshots.agents, step.role);
  return { name: agent?.name ?? role, role, instructions: agent?.instructions ?? '' };
}

/** Where a model step works, the build worktree it works in, and whether it is a build/repair step that writes in the worktree. */
async function workplace({ worktrees }: LiveDeps, context: StepContext, source: StepSource): Promise<{ cwd: string; writable: boolean; build?: Worktree }> {
  if (source.usesWorktree !== 1) return { cwd: worktrees.project.repoDir, writable: false };
  const build = worktrees.buildFor(context.runId) ?? await worktrees.createBuild(context.runId, `relay/${source.sliceId}/${context.runId.slice(0, 8)}`);
  return { cwd: build.path, writable: context.step.step_type !== 'review' && context.step.step_name !== REPLAN, build };
}

/** A delivery build or repair: refused when it changed nothing, else its work committed, so the branch tip is what it built. */
async function commitBuild(worktrees: Worktrees, build: Worktree, { sliceId, step }: StepContext, title: string): Promise<Pick<StepResult, 'outcome' | 'summary' | 'headCommit' | 'worktreeId'>> {
  const changed = await worktrees.changedFiles(build);
  if (changed.length === 0) return { outcome: 'failed', summary: `Step ${step.step_name} made no changes: an empty build is not a build` };
  await worktrees.commitPending(build, sliceCommitMessage(title, sliceId));
  const headCommit = await revParse(build.path, 'HEAD');
  return { outcome: 'succeeded', summary: `${changed.length} files changed, committed at ${headCommit.slice(0, 12)}`, headCommit, worktreeId: build.id };
}

/** A finished turn's outcome: a review passes only on the verdict its reviewer recorded, with its own summary (which ending the step writes back over the dispatch) and findings. */
function verdictOf(conn: SqlConnection, context: StepContext): Pick<StepResult, 'outcome' | 'verdict' | 'summary' | 'findings' | 'failureKind'> {
  if (context.step.step_type !== 'review') return { outcome: 'succeeded' };
  const { verdict, summary, findings } = conn.prepare(VERDICT).get(context.dispatchId) as
    { verdict: StepResult['verdict'] | null; summary: string | null; findings: string | null };
  if (!verdict) return { outcome: 'failed', summary: 'The reviewer gave no verdict', failureKind: 'no_verdict' };
  return { outcome: 'succeeded', verdict, summary: summary ?? `Reviewer: ${verdict}`, ...(findings === null ? {} : { findings: JSON.parse(findings) as string[] }) };
}

/** The change a review is shown: the commit the build started from, and the files it committed over it (undefined when git could not list them). */
interface ReviewScope {
  readonly baseCommit: string;
  readonly changedFiles: readonly string[] | undefined;
}

/** What a build or repair is told about the project check: Relay runs the whole of it after the turn, so the Coder runs only what it touched. */
function checkBoundary(conn: SqlConnection): string {
  const command = checkCommand(conn);
  const named = command === null ? '' : `The project check is \`${command}\`; Relay runs it right after your turn. `;
  return `\n\n${named}Run only the targeted checks for the files you changed: never the full project check, a full build, lint or dead-code run, and never in a throwaway worktree.`;
}

/** What Relay already verified for a review, so the reviewer reads the change instead of re-running the checks. */
function reviewContext(conn: SqlConnection, sliceId: string, reviewed: ReviewScope | undefined): string {
  const lines = ['Already verified by Relay:'];
  if (reviewed) {
    lines.push(`Base commit: ${reviewed.baseCommit}`);
    const { changedFiles } = reviewed;
    if (changedFiles === undefined) lines.push('Changed files: they could not be listed; inspect the diff from the base commit directly.');
    else lines.push(changedFiles.length === 0 ? 'Changed files: none' : `Changed files:\n${changedFiles.map((file) => `- ${file}`).join('\n')}`);
  }
  const ran = conn.prepare(LATEST_PASSING_CHECK).get(sliceId) as { command: string; countsKnown: number; passed: number; failed: number } | undefined;
  const counts = ran?.countsKnown === 1 ? ` (${ran.passed} passed, ${ran.failed} failed)` : '';
  lines.push(`Latest project check: ${ran ? `passed${counts} with \`${ran.command}\`` : 'none has passed yet'}`);
  lines.push('Review the diff and read the code. Do not re-run checks, builds, linters or tests: Relay runs them.');
  return lines.join('\n');
}

const TICK_TASKS = 'Tick each of the plan\'s tasks with the relay `task_done` tool as you finish it, then end your reply';

/** How a model step that leaves `output` says it is done; a review's verdict is asked for in full by the review task itself. */
export const OUTPUT_DONE: Readonly<Record<Exclude<StepOutputKind, 'verdict' | 'code'>, string>> = {
  none: 'End your reply when the step is done.',
  report: 'Keep what you found with the relay `artifact` tool (`write_report`), then end your reply.',
  design: 'Keep your mock-up with the relay `artifact` tool (`save_design`, one HTML page), check the path it returns with '
    + '`visual_qa` (desktop and mobile) and save again until it is clean, then end your reply.',
  slices: 'Keep the slices you propose with the relay `artifact` tool (`write_report`): one section per slice with its title, '
    + 'outcome, acceptance checks and tasks. Then end your reply.',
};

/**
 * How a model step says it is done: what its `output` names, or else what it implies (committed code for a delivery build,
 * a report otherwise). Only a delivery build's code is committed and checked by Relay.
 */
function doneLine(output: StepOutputKind | undefined, builds: boolean): string {
  const kind = output ?? (builds ? 'code' : 'report');
  if (kind === 'code' || kind === 'verdict') return builds ? `${TICK_TASKS}: Relay commits and checks what you leave.` : `${TICK_TASKS}.`;
  return OUTPUT_DONE[kind];
}

/** A step's playbook brief, as a section of its task; '' when it has none. */
export const briefOf = (step: Pick<WorkflowStep, 'brief'>): string => (step.brief === undefined ? '' : `\n\nThis step's brief:\n${step.brief}`);

/** What a model step is asked to do, with its playbook brief, ending with how it says it is done: a `verdict`, or what its output names. */
export function stepTask(deps: Pick<LiveDeps, 'conn' | 'blobs'>, context: StepContext, builds: boolean, buildFiles: readonly string[] = [], reviewed?: ReviewScope): string {
  const { conn } = deps;
  const { step } = context;
  const brief = briefOf(step);
  if (step.step_type === 'review') {
    const decisions = context.decisions.map((d) => `${d.n}. ${d.sentence} (${d.reason})`).join('\n') || 'None recorded.';
    return `Review the change in this folder against the slice's plan and the milestone's decisions:\n${decisions}${brief}\n\n${reviewContext(conn, context.sliceId, reviewed)}\n\n`
      + 'Then give exactly one verdict with the relay `verdict` tool: approve, approve_with_fixes, changes_needed or needs_decision, '
      + 'with your `summary`, each of your `findings` (text, file, line, severity) and your ruling on each acceptance check in `checks` (checkId, met, reason).';
  }
  const done = doneLine(step.output, builds);
  if (step.step_name === REPLAN) {
    return `This slice's work in this folder failed and its repairs ran out. ${lastFailure(deps, context.runId).why}\n\nWork out why, and a better approach. `
      + 'Change nothing: end your reply with the revised approach, step by step. The slice is then built again from its plan, following it.';
  }
  const replanned = (conn.prepare(REPLAN_NOTES).get(context.runId) as { summary: string | null } | undefined)?.summary;
  const notes = replanned ? `\n\nA first attempt failed and the slice was replanned. Follow the revised approach:\n${replanned}` : '';
  const boundary = builds ? checkBoundary(conn) : '';
  if (step.step_type !== 'repair') return `Do step "${step.step_name}" of this slice in this folder.${brief}${notes}${boundary}\n\n${done}`;
  const { why, findings } = lastFailure(deps, context.runId);
  const apply = findings.length > 0 ? `\n\nApply each of the reviewer's findings:\n${findings.map((finding) => `- ${finding}`).join('\n')}` : '';
  const scope = buildFiles.length > 0
    ? `\n\nThis slice's build changed these files:\n${buildFiles.map((file) => `- ${file}`).join('\n')}\nKeep the repair to them, the paths the plan names and the paths the failure names. `
      + 'Do not edit unrelated tests to make them pass: a repair that does is reverted.'
    : '';
  const rebased = step.step_name === REBASE_REPAIR ? 'It was replayed onto the latest main branch, where its tests now fail: fix it there. ' : '';
  return `Repair this slice's work in this folder. ${rebased}${why}${brief}${apply}${scope}${notes}${boundary}\n\n${done}`;
}

/**
 * Why the run's latest step failed, and the reviewer's findings when it was a review. A failed check's `last_error` keeps
 * only its output's tail, which a multi-gate check fills with later passing gates: so the check's full output (its blob)
 * adds the failing lines the tail lost to `why`, and every path it names to `failurePaths`.
 */
function lastFailure(
  { conn, blobs }: Pick<LiveDeps, 'conn' | 'blobs'>, runId: string,
): { why: string; findings: string[]; failureKind: FailureKind | null; failurePaths: string[] } {
  const last = conn.prepare(LAST_FAILURE).get(runId) as { id: string; step: string; error: string; findings: string | null; failureKind: FailureKind | null } | undefined;
  const findings = JSON.parse(last?.findings ?? '[]') as string[];
  const output = last ? failedCheckOutput(conn, blobs, last.id) : '';
  const excerpt = failingExcerpt(output, last?.error ?? '');
  const why = last ? `Step ${last.step} failed: ${last.error}${excerpt ? `\nFailing lines from the check's full output:\n${excerpt}` : ''}` : 'Its last check failed.';
  return { why, findings, failureKind: last?.failureKind ?? null, failurePaths: pathsIn([why, ...findings, output].join('\n')) };
}

/** The full output of dispatch `dispatchId`'s failed check, or '' when it ran none or its blob is gone (the error's tail then stands alone). */
function failedCheckOutput(conn: SqlConnection, blobs: Pick<BlobStore, 'read'>, dispatchId: string): string {
  const hash = (conn.prepare(FAILED_CHECK_OUTPUT).get(dispatchId) as { hash: string } | undefined)?.hash;
  if (!hash) return '';
  try {
    return blobs.read(hash);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** The distinct failing lines of `output` that `shown` (the error's tail) does not already hold, up to `EXCERPT_MAX_CHARS`. */
function failingExcerpt(output: string, shown: string): string {
  const lines: string[] = [];
  let size = 0;
  for (const line of new Set(output.split('\n').map((each) => each.trimEnd()))) {
    if (!FAILING_LINE.test(line) || shown.includes(line)) continue;
    size += line.length + 1;
    if (size > EXCERPT_MAX_CHARS) break;
    lines.push(line);
  }
  return lines.join('\n');
}

/** What a Coder resolving a merge conflict is asked to do. */
function resolveTask(conflicted: readonly string[]): string {
  return 'This slice\'s work was squashed and replayed onto the latest main branch, and it conflicts there. Resolve the conflicts in these files, '
    + `keeping both main's changes and this slice's intent:\n${conflicted.map((file) => `- ${file}`).join('\n')}\n\n`
    + 'Remove every conflict marker. Change nothing else, and do not commit: Relay checks for leftover conflicts, commits and tests what you leave, '
    + 'and rolls everything back if it is not resolved.';
}

/**
 * What git says the build committed, for the two steps that need it: a repair's expected scope, and the change a
 * review is shown. Every other step (and a conflict resolution) asks git nothing.
 */
async function buildScope(
  { step }: StepContext, build: Worktree | undefined, writable: Worktree | undefined, conflicted: boolean,
): Promise<{ buildFiles: readonly string[]; reviewed: ReviewScope | undefined }> {
  if (conflicted || !build || (step.step_type !== 'repair' && step.step_type !== 'review')) return { buildFiles: [], reviewed: undefined };
  const committed = await committedFiles(build);
  if (step.step_type === 'review') return { buildFiles: [], reviewed: { baseCommit: build.baseCommit, changedFiles: committed } };
  return { buildFiles: writable ? committed ?? [] : [], reviewed: undefined };
}

/** The files the build committed over its base (what a repair is to stay within, and what a review reads), or undefined when git cannot list them. */
const committedFiles = (build: Worktree): Promise<readonly string[] | undefined> => changedPaths(build.path, build.baseCommit, 'HEAD').catch(() => undefined);

/**
 * What a finished turn did: a resolution only says it ended (its caller checks and commits what it left, which may
 * still hold conflicts); a build or repair is committed (a repair checked for scope first); anything else is judged
 * on its verdict.
 */
async function turnOutcome(
  deps: LiveDeps, context: StepContext, source: StepSource,
  { builds, buildFiles, conflicted }: { builds: Worktree | undefined; buildFiles: readonly string[]; conflicted: readonly string[] | undefined },
): Promise<Pick<StepResult, 'outcome' | 'summary' | 'verdict' | 'findings' | 'headCommit' | 'worktreeId' | 'failureKind' | 'scopeWarning'>> {
  if (conflicted) return { outcome: 'succeeded' };
  return builds ? finishBuild(deps, builds, context, source, buildFiles) : verdictOf(deps.conn, context);
}

/** The files a repair changed and has not committed: tracked edits and new untracked files. */
async function uncommittedFiles(build: Worktree): Promise<string[]> {
  const tracked = (await runGit(build.path, ['diff', '--name-only', '-z', 'HEAD', '--'])).split('\0');
  const untracked = (await runGit(build.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0');
  return [...new Set([...tracked, ...untracked].filter(Boolean))].sort();
}

/**
 * A delivery build or repair's end. A repair's uncommitted changes are checked against the slice's scope first
 * (`checkRepairScope`): a repair out of scope has its edits reverted and fails as `scope_violation`; one that touched
 * a few unrelated source files is committed with a `scopeWarning`, so the slice is reviewed again.
 */
async function finishBuild(deps: LiveDeps, build: Worktree, context: StepContext, source: StepSource, buildFiles: readonly string[]): Promise<Pick<StepResult, 'outcome' | 'summary' | 'headCommit' | 'worktreeId' | 'failureKind' | 'scopeWarning'>> {
  if (context.step.step_type !== 'repair') return commitBuild(deps.worktrees, build, context, source.title);
  const failure = lastFailure(deps, context.runId);
  const ruling = checkRepairScope({
    changed: await uncommittedFiles(build), buildFiles, planPaths: pathsIn(source.plan),
    failurePaths: failure.failurePaths, failureKind: failure.failureKind, failureText: failure.why,
  });
  if (ruling.kind === 'block') {
    await runGit(build.path, ['reset', '--hard', '--quiet', 'HEAD']);
    await runGit(build.path, ['clean', '-fd', '--quiet']);
    return { outcome: 'failed', summary: `${ruling.reason}; its edits were reverted`, failureKind: 'scope_violation' };
  }
  const committed = await commitBuild(deps.worktrees, build, context, source.title);
  return ruling.kind === 'warn' && committed.outcome === 'succeeded' ? { ...committed, scopeWarning: ruling.unrelated } : committed;
}

/** The release steps: notes from the milestone, the project check on the repository, the publish through the recipe. */
function releaseAdapters(deps: LiveDeps): ReleaseAdapters {
  const { conn, worktrees } = deps;
  return {
    notes: async ({ releaseId, signal }) => {
      await pinRecipe(deps, releaseId);
      return releaseNotes(conn, worktrees.project.repoDir, releaseId, signal);
    },
    async check({ signal, heartbeat }) {
      const ran = await runCheck(deps, worktrees.project.repoDir, signal, heartbeat);
      if (!ran.passed) throw new Error(ran.summary);
    },
    publish: { publish: (request) => publishRelease(deps, request) },
  };
}

const RELEASE_OF_KEY = 'SELECT id, version, commit_id AS commitId FROM releases WHERE idempotency_key = ?';

/**
 * Publishes the release through the recipe it pinned: its version checked free once more (`ensureVersionFree`) and its
 * commit pinned (the main branch's head, the first time), each kept on the release before anything is published, so a
 * resume publishes the same version from the same commit. Each phase it enters is recorded (`publishPhase`) and cleared
 * once the publish succeeds.
 */
async function publishRelease(deps: LiveDeps, request: PublishRequest): Promise<{ version: string; commitId: string | null }> {
  const { conn, worktrees, now } = deps;
  const row = conn.prepare(RELEASE_OF_KEY).get(request.idempotencyKey) as { id: string; version: string | null; commitId: string | null } | undefined;
  if (!row) throw new Error(`No release ${request.idempotencyKey}`);
  const store = new ReleaseStore(conn);
  await pinRecipe(deps, row.id);
  const recipe = pinnedRecipe(conn, request.idempotencyKey);
  const version = await ensureVersionFree(conn, worktrees.project.repoDir, request.version, { releaseId: row.id, idempotencyKey: request.idempotencyKey }, request.signal);
  const pinsCommit = recipe.kind === 'tag' || recipe.kind === 'registry';
  const commitId = pinsCommit ? row.commitId ?? await worktrees.mainHead() : row.commitId;
  conn.transaction(() => store.pin(row.id, { version, ...(commitId ? { commitId } : {}) }, now()));
  const onPhase = (phase: string | null): void => conn.transaction(() => store.setPhase(row.id, phase, now()));
  const published = await publisherFor(deps, recipe).publish({ ...request, version, commitId, releaseId: row.id, onPhase });
  onPhase(null);
  return published;
}

/**
 * Resolves the project's recipe once, when the release is prepared (before its gate), and keeps it as the release's
 * `target`: the publish runs that recipe, whatever the repository holds by then.
 */
async function pinRecipe(deps: LiveDeps, releaseId: string): Promise<void> {
  const row = deps.conn.prepare('SELECT target FROM releases WHERE id = ?').get(releaseId) as { target: string } | undefined;
  if (!row || row.target.startsWith('{')) return;
  deps.conn.prepare('UPDATE releases SET target = ? WHERE id = ?').run(JSON.stringify(await deps.recipe()), releaseId);
}

/** The recipe a release pinned; a release that never pinned one (opened before this) publishes nothing beyond its version. */
function pinnedRecipe(conn: SqlConnection, idempotencyKey: string): Recipe {
  const row = conn.prepare('SELECT target FROM releases WHERE idempotency_key = ?').get(idempotencyKey) as { target: string } | undefined;
  try {
    return row?.target.startsWith('{') ? (JSON.parse(row.target) as Recipe) : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
}

/** The release's notes, listing the completed slices it ships, and its semver version (`nextReleaseVersion`), moved past one
 * something else already took; a tag this release itself made before a crash keeps its version. */
export async function releaseNotes(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, releaseId: string, signal: AbortSignal): Promise<{ notes: string; version: string }> {
  const row = conn.prepare(RELEASE_SOURCE).get(releaseId) as
    { milestoneId: string; title: string; releaseKey: string; shipped: string | null } | undefined;
  if (!row) throw new Error(`No release ${releaseId}`);
  const next = await nextReleaseVersion(conn, repoDir, row.milestoneId, signal);
  const version = await ensureVersionFree(conn, repoDir, next, { releaseId, idempotencyKey: row.releaseKey }, signal);
  return { version, notes: `${row.title}\n\n${row.shipped ?? ''}`.trim() };
}

/** The publish the recipe names. */
function publisherFor({ worktrees, bridge, releasePollMs }: LiveDeps, recipe: Recipe): PublishAdapter {
  const { project } = worktrees;
  switch (recipe.kind) {
    case 'none': return { publish: async ({ version }) => ({ version, commitId: await worktrees.mainHead() }) };
    case 'tag': return gitTagPublisher(project);
    case 'command':
      return commandPublisher(async (command, env, signal) => {
        const ran = await runCommand({ command, cwd: project.repoDir, env, signal });
        return { exitCode: ran.exitCode ?? 1, output: ran.outputTail };
      }, recipe.command);
    case 'registry': {
      if (!bridge) return { publish: () => Promise.reject(new Error('A registry release is built by relay-updater, which this engine cannot reach')) };
      const { registry, image, dockerfile, context } = recipe;
      const target = { registry, image, ...(dockerfile ? { dockerfile } : {}), ...(context ? { context } : {}) };
      return registryPublisher((input) => bridge.host('host.release.job', input), project, target, releasePollMs);
    }
  }
}
