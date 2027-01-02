// The live adapters the pipeline runs on: a model step (`agent`, `review`, `repair`) routed over its own slots and run in one ACP session in the slice's
// build worktree; a `command` step running the project checks it names there and recording it in `check_runs`; the merge queue, re-testing with the same check,
// recorded the same way; and the release steps (notes from the milestone, the check on the repository, the publish through the project's deployment binding). The engine
// never runs Docker and never holds `UPDATER_TOKEN`: a registry release's image is built and pushed by `relay-docker`, over `host.release.job`.
import { enabledSteps, encodeSurfaceDetails, formatCheckLabel, isModelStepType, MAX_PROJECT_CHECKS, parseSurfaceDetails, problem, ProblemError, renderSurface, selectChecksForDiff, selectProjectChecks, withDetails, WORKER_RUNNABLE_AI_TOOLS, type DeploymentTarget, type MachineNeed, type DispatchHandoffKind, type DispatchId, type ProjectCheck, type StepOutputKind, type StepSlotConfig, type WorkerRunnableAiTool, type WorkflowStep } from '@relay-v3/contract';
import { EfficiencyStore, readProjectChecks, readSetup, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AcpSession, whileSession, type AcpSessionOptions, type RelayMcp } from '../acp/session';
import { externalFor, type ExternalMcp } from '../acp/external-mcp';
import { runnerLaunch, secretEnvFor, type RunnerLaunch } from '../acp/spawn';
import { dialectFor } from '../dialects/registry';
import { backToBranch, changedPaths, revParse, runGit } from '../git/git';
import { reviewerCount, reviewRound } from './dual-review';
import { loadReviewHistory, rereviewSection, scopeWarningsSection, type ReviewScope } from './review-scope';
import { fetchRemoteBranch, fetchRemoteTarget, freshTargetBase, MergeQueue, sliceCommitMessage } from '../git/merge-queue';
import { rollupOf, type RanCheck } from '../execution/check-execution';
import { SetupError } from '../execution/setup-command';
import type { Worktree, Worktrees } from '../git/worktrees';
import type { AgentPrompt, PromptAssembler } from '../files/prompt';
import { ensureVersionFree, latestVersion, ownerVersion, suggestedVersions, versionInputs, VersionTakenError } from '../release/version';
import { handlerFor, parsePinnedDeployment } from '../integrations/registry';
import { PublishFailure, type PublishPhase, type PublishRequest } from '../release/publish';
import type { ReleaseAdapters, ReleaseStepContext } from '../release/runner';
import type { GateFacts, PublishedImage, PublishPlan } from '../release/publish-plan';
import { releaseMembers, ReleaseStore } from '../release/store';
import { withCleanTree } from '../release/clean-tree';
import { formatSliceBranch, pickAvailableBranch, resolveBranchContext } from '../git/branch-name';
import { ensureMilestoneBranch, type landMilestoneBranch } from '../git/milestone-branch';
import { runCommand as runGitHub } from '../git/github';
import { routeStep, sameRoute, type Availability } from '../routing/router';
import type { HostBridge } from '../tools/preview';
import { ChatReads } from '../views/chat-reads';
import { withLease, type LeaseClient, type Snapshots } from '../views/session';
import type { LeaseGrant, Leased, ResourceBudget } from './containment';
import { needOf, NoMachineError, runsHere } from './machine-need';
import type { UnifiedHold } from './fsm';
import { REPLAN, replaysBuild, RESOLVE_CONFLICT, stepNamed, type FailureKind } from './policy';
import { excerptFailures, extractHighlights, stripAnsi } from './log-excerpt';
import { evaluateCheckHealth, keptOutput } from '../efficiency/check-health';
import { BuildMovedError, JobCaller, openRemoteTurn, placedChecks, runChecksHere, type Overruled, type PlacedCheckOptions, type RemoteTurn, type SecondOpinion } from './remote';
import { jobInputs, type JobInputs } from './job-inputs';
import { RemoteJobError, type RemoteJobs } from './remote-jobs';
import { insertCheckRun, parallelOf, PLACED_TIMEOUT_MS } from './project-check';
import type { StepAdapter, StepAdapters, StepContext, StepResult } from './runner';
import { CheckoutRefusedError, clearResolution, finishResolution, prepareRebase, prepareResolution, rollbackResolution, type Prepared } from './resolve-conflict';
import { recordDispatchHandoff, RuntimeStore, type SliceRuntime } from './runtime';
import { missingWorkspaceHold, pairedWorkOf, pairingMessages } from './paired';
import { checkRepairScope, pathsIn, rootedPath, type ScopeInput } from './scope-guard';
import { stepIdentity } from './step-prompts';
import { buildSliceTask } from './slice-prompt';
import { readSliceDelivery } from './delivery-target';

export interface LiveDeps {
  readonly conn: SqlConnection;
  readonly blobs: BlobStore;
  readonly worktrees: Worktrees;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly tools: RelayMcp;
  /** External MCP servers a delivery worker's session starts with. */
  readonly externalMcp?: ExternalMcp;
  /** The host's latest pushes: the workflows' catalog, the subscriptions and the agents. */
  readonly snapshots: () => Snapshots;
  /** What the project's `deployment` Area publishes through, as `integrations.bindings` reads it. */
  readonly deployment: () => Promise<DeploymentTarget>;
  readonly now: () => number;
  /** The project's `records/` folder: the attached records a step's prompt names are resolved under it; without it, none are named. */
  readonly recordsDir?: string;
  /** Makes each model step's prompt from the rules and the Living Docs; without it, the step gets only its agent's instructions. */
  readonly assemble?: PromptAssembler;
  /** Global concurrency leases (`agent`/`test`) kept over IPC so active work never idles the engine. */
  readonly leases?: LeaseClient;
  /** Runs jobs on remote workers; without it every check runs on this computer. */
  readonly remoteJobs?: RemoteJobs;
  /** The engine's hop to its host: a registry release's image jobs go to `relay-docker` over it (`host.release.job`). */
  readonly bridge?: Pick<HostBridge, 'host'>;
  /** How often a registry release's sidecar job is polled; 2 s unless a test says otherwise. */
  readonly releasePollMs?: number;
  /** Told once when a runner rejects authentication, so the host can mark its subscription `auth_required`. */
  readonly onAuthFailed?: AcpSessionOptions['onAuthFailed'];
  /** Told of each finished turn, for the host's token ledger. */
  readonly onTurnUsage?: AcpSessionOptions['onTurnUsage'];
}

/** The live adapters: model steps, command check, merge queue, release steps, and `settled` to await in-flight work. */
interface LiveAdapters {
  readonly steps: StepAdapters;
  readonly mergeQueue: MergeQueue;
  readonly release: Required<ReleaseAdapters>;
  /** Landing a milestone's own branch: its rebase retested with the project check, as a merge's is. */
  readonly milestoneLanding: Parameters<typeof landMilestoneBranch>[0];
  settled(key?: string): Promise<void>;
}

/** How much of a failing check's output is kept to say why it failed (its failure blocks and its end). */
const OUTPUT_TAIL = 4_000;
/** A check's or a deferred setup's output beats its dispatch's heartbeat at most this often, as a model step's runner does. */
const HEARTBEAT_EVERY_MS = 5_000;
/** How often a merge retest is run before a build that will not hold still is given up on. */
const MAX_RETEST_ATTEMPTS = 3;
/** A file a docs-only change may touch: documentation, Relay's own records (`.relay/**`) or a `.gitignore`. */
const DOC_FILE = /\.(md|mdx|txt|rst)$|^\.relay\/|(^|\/)\.gitignore$/i;
/** The workflows whose docs-only changes skip the project check. */
const DOCS_FAST_WORKFLOWS = new Set(['docs', 'revert']);
/**
 * A proof a docs-scoped check can rule, its own doc paths taken out: nothing but a path kind, met by the diff (`git diff`) or on disk (`file`,
 * `docs`). Any other word (`review of docs/a.md`, `review the git diff`) asks for a judgement, which stays for a reviewer or the owner.
 */
const PATH_PROOF = /^[\s:,.`()-]*(?:(git diff|diff|git)|(?:docs?|markdown)(?: files?)?|files?)(?: exists?)?[\s:,.`()-]*$/i;
/** A doc path a check names, relative and inside the worktree: no segment starts with `.`, so no `..`, and never absolute. */
const DOC_PATH = /(?<![\w./-])(?:\.\/)?((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:md|mdx|txt|rst))\b/gi;
const RUN_WORKFLOW = 'SELECT workflow_slug AS slug FROM runs WHERE id = ?';

/** What a model step runs from: its run's workflow and whether it builds in a worktree, and its slice's plan. */
const STEP_SOURCE = `SELECT r.workflow_slug AS workflowSlug, r.workflow_kind AS workflowKind, json_extract(r.pipeline_json, '$.usesWorktree') AS usesWorktree,
    r.pipeline_json AS pipelineJson,
    s.id AS sliceId, s.title, s.spec_markdown AS plan
  FROM runs AS r JOIN slices AS s ON s.id = r.slice_id WHERE r.id = ?`;
/**
 * Why the run's latest step other than a repair failed (a review that did not approve included, with its findings), for a repair to fix:
 * a failed repair never replaces the original review findings or test errors a next repair still has to fix.
 * A dual review can end its lanes in one instant: the dispatch marked `$.merged` carries the round's ruling, so it wins the tie.
 */
const LAST_FAILURE = `SELECT id, step_name AS step, coalesce(last_error, 'the reviewer gave ' || verdict) AS error,
    CASE WHEN step_type <> 'merge' THEN findings_json END AS findings,
    failure_kind AS failureKind
  FROM step_dispatches
  WHERE run_id = ? AND step_type <> 'repair'
    AND ((outcome NOT IN ('succeeded', 'interrupted') AND last_error IS NOT NULL) OR verdict NOT IN ('approve', 'approve_with_fixes'))
  ORDER BY ended_at DESC, coalesce(json_extract(config_json, '$.merged'), 0) DESC, required_repair DESC, rowid DESC LIMIT 1`;
/** The failed check runs a `command` step left, one per failing check (kept in blobs: its `last_error` holds only a 4 KB failure-aware excerpt of them). */
const FAILED_CHECK_OUTPUTS = `SELECT cwd, command, output_hash AS hash FROM check_runs
  WHERE dispatch_id = ? AND outcome = 'failed' AND output_hash IS NOT NULL ORDER BY id LIMIT ${MAX_PROJECT_CHECKS}`;
/** What a repair is shown of a check's full output beyond the error's tail, at most. */
const EXCERPT_MAX_CHARS = 4096;
/** The lines a failing check's runners print for what failed (vitest/jest `FAIL`, pytest `FAILED`, TAP `not ok`, tsc `error TS`, assertion errors). */
const FAILING_LINE = /\bFAIL(?:ED)?\b|\bnot ok\b|\berror TS\d+|AssertionError/;
/** What the slice's one replan said to do instead, for each step of the run it restarted in. */
const REPLAN_NOTES = `SELECT d.summary FROM pipeline_runtime AS p JOIN step_dispatches AS d ON d.id = p.replan_dispatch_id
  WHERE p.run_id = ? AND d.outcome = 'succeeded'`;
/** The owner's latest change request or feedback on the run that no later build or repair has succeeded on (ordered by event id, never by clock). */
/** The step a review is handed: the run's latest finished build or repair. */
const BUILT_BEFORE = `SELECT step_name AS step FROM step_dispatches
  WHERE run_id = ? AND step_type IN ('agent', 'repair') AND ended_at IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`;
const OWNER_FEEDBACK = `SELECT e.kind, json_extract(e.data_json, '$.note') AS note FROM pipeline_events AS e
  WHERE e.run_id = ? AND e.kind IN ('gate_changes_requested', 'owner_feedback')
    AND NOT EXISTS (
      SELECT 1 FROM pipeline_events AS ev JOIN step_dispatches AS d ON d.id = ev.dispatch_id
      WHERE ev.run_id = e.run_id AND ev.kind = 'dispatch' AND ev.id > e.id
        AND d.step_type IN ('agent', 'repair') AND d.outcome = 'succeeded'
    )
  ORDER BY e.id DESC LIMIT 1`;
/** The passing runs of the slice's latest passing `command` step (one per check it ran), or its latest passing run alone when kept outside a step. */
const LATEST_PASSING_CHECKS = `WITH latest AS (SELECT id, dispatch_id FROM check_runs WHERE slice_id = ?1 AND outcome = 'passed' ORDER BY id DESC LIMIT 1)
  SELECT c.command, c.cwd, c.counts_known AS countsKnown, c.passed, c.failed, c.duration_ms AS durationMs FROM check_runs AS c JOIN latest AS l ON c.id = l.id OR c.dispatch_id = l.dispatch_id
  WHERE c.slice_id = ?1 AND c.outcome = 'passed' ORDER BY c.id LIMIT ${MAX_PROJECT_CHECKS}`;
/** The passing runs among the project's 200 newest check runs, newest first; bounded, so a long history is never read and an older pass is not reported. */
const RECENT_PASSING_DURATIONS = `SELECT command, cwd, duration_ms AS durationMs
  FROM (SELECT command, cwd, outcome, duration_ms, created_at FROM check_runs ORDER BY created_at DESC LIMIT 200)
  WHERE outcome = 'passed' AND duration_ms > 0 ORDER BY created_at DESC`;
/** A check the project check itself proves: by its tests or as an existing check (`tests`, `Test suite`, `check`: `LIKE` ignores case). */
const TEST_PROOF = "(proof LIKE 'test%' OR proof LIKE 'check%')";
/** A passing check proves the slice's test- and check-proved checks, ruled whole by its step: a reason from an earlier ruling is cleared. */
const MEET_TESTS = `UPDATE acceptance_checks SET met = 1, ruled_by = ?, ruled_at = ?, ruled_reason = NULL
  WHERE slice_id = ? AND ${TEST_PROOF} AND met = 0 RETURNING id`;
/** Whether any of the slice's checks, ruled or not, is proved by the project check: only a real run of the project check can prove it. */
const NEEDS_TESTS = `SELECT 1 FROM acceptance_checks WHERE slice_id = ? AND ${TEST_PROOF} LIMIT 1`;
/** The slice's unruled checks, which a passing check of a docs-only change may rule from the doc paths they name. */
const UNRULED = 'SELECT id, text, proof FROM acceptance_checks WHERE slice_id = ? AND met = 0';
const MARK_CHECK_MET = 'UPDATE acceptance_checks SET met = 1, ruled_by = ?, ruled_at = ?, ruled_reason = NULL WHERE id = ?';
/** A release and the slices it ships (`releaseMembers`), in plan order, in one statement. */
const RELEASE_SOURCE = `SELECT r.title, r.idempotency_key AS releaseKey,
    CASE WHEN json_valid(r.data_json) AND r.data_json ->> '$.versionSource' = 'owner' THEN r.version END AS chosen,
    (SELECT group_concat('- ' || s.title, char(10) ORDER BY s.position) FROM slices AS s WHERE s.id IN (${releaseMembers('r.id')})) AS shipped
  FROM releases AS r WHERE r.id = ?`;

const failed = (summary: string, route?: StepSlotConfig, failureKind?: FailureKind): StepResult =>
  ({ outcome: 'failed', summary, ...(route ? { route } : {}), ...(failureKind ? { failureKind } : {}) });
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** A paired run whose workspace is gone: held for the owner, never rebuilt on an empty copy. */
const pairedGone = (): StepResult => ({ outcome: 'failed', summary: missingWorkspaceHold().reason, hold: missingWorkspaceHold() });
/** A step no machine could take: no route is named, so no model attempt is spent and nothing is ruled. */
const heldForMachine = (error: NoMachineError): StepResult => ({ outcome: 'failed', summary: error.message, hold: error.hold });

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
 * The hold (`quota` or `no_model`) a started slice waits in when no slot can run its current model step now, or null.
 * `replanStep` is what the one replan runs on, as the runner dispatches it (`WorkflowRunner.currentStep`).
 */
export function routeHold(conn: SqlConnection, rt: SliceRuntime, availability: Availability, replanStep: WorkflowStep | null): UnifiedHold | null {
  const step = stepNamed(rt.workflow, rt.currentStep, replanStep);
  if (!step || !isModelStepType(step.step_type)) return null;
  const tried = rt.triedRoutes.filter((t) => t.step === step.step_name);
  const failed = tried.filter((t) => t.executionFailed).map((t) => t.route);
  // A dual re-review runs only its dissenters: a standing approver's free slot must not hide that they cannot run.
  const dual = reviewerCount(step) > 1;
  // As many lanes as `WorkflowRunner.dispatchDual` opens: each needs its own slot, or the round fails on the lane left without one.
  const { kept, lanes } = dual ? reviewRound(new RuntimeStore(conn).standingApprovers(rt.runId, step.step_name), step.models, reviewerCount(step)) : { kept: [], lanes: 1 };
  // Kept approvers and routes given to earlier lanes are taken off the slots rather than excluded, so an exhausted hold names only the routes that failed.
  let routable = withoutSlots(step, kept);
  for (let lane = 0; lane < lanes; lane += 1) {
    const routed = routeStep({ workflowSlug: rt.workflow.slug, step: routable, tried: tried.map((t) => t.route), excluded: failed }, availability);
    if (routed.kind === 'hold') return routed.hold;
    routable = withoutSlots(routable, [routed.route]);
  }
  return null;
}

const withoutSlots = (step: WorkflowStep, routes: readonly StepSlotConfig[]): WorkflowStep =>
  (routes.length === 0 ? step : { ...step, models: step.models.filter((slot) => !routes.some((route) => sameRoute(route, slot))) });

/** Assembles the live adapters over `deps`. */
export function liveAdapters(deps: LiveDeps): LiveAdapters {
  const calls = new Calls();
  const mergeQueue = new MergeQueue({
    conn: deps.conn,
    worktrees: deps.worktrees,
    retest: (worktree, context, batchPaths) => retestPinned(deps, worktree, context, batchPaths),
    track: (sliceId, call) => calls.track(sliceId, call),
  });
  const model = calls.step(modelStep(deps));
  const command = calls.step(commandStep(deps));
  const merge: StepAdapter = {
    async run(context) {
      let merged: StepResult;
      try {
        merged = await mergeQueue.run(context);
      } catch (error) {
        if (error instanceof NoMachineError) return heldForMachine(error);
        throw error;
      }
      // The landed merge is what forgets a resolved conflict's rollback refs.
      // The commit is already on main, so a failed ref deletion must not fail the step; a stale ref is only clutter.
      if (merged.outcome === 'succeeded') await clearResolution(deps.worktrees, context.runId).catch(() => null);
      return merged;
    },
  };
  const release = releaseAdapters(deps);
  return {
    steps: { agent: model, review: model, repair: model, command, merge: calls.step(merge) },
    mergeQueue,
    release: {
      notes: (context) => calls.track(`release:${context.releaseId}`, release.notes(context)),
      check: (context) => calls.track(`release:${context.releaseId}`, release.check(context)),
      prepareGate: (row, baseCommitId) => calls.track(`release:${row.id}`, release.prepareGate(row, baseCommitId)),
      // A publish holds a `test` lease (it builds and pushes), kept by the dispatch's heartbeats while the sidecar works.
      publish: { publish: (request) => {
        const key = request.releaseId ?? request.idempotencyKey;
        return calls.track(`release:${key}`, withLease(deps.leases, 'test', key, () => release.publish.publish(request), request.signal));
      } },
    },
    milestoneLanding: {
      conn: deps.conn, worktrees: deps.worktrees, run: runGitHub, now: deps.now,
      retest: (worktree, signal) => runCheck(deps, worktree.path, signal, () => undefined),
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

/** The check run a merge keeps as the slice's evidence, and the step's own limits on it. */
interface CheckRecord {
  readonly sliceId: string; readonly runId: string; readonly dispatchId: string; readonly step: WorkflowStep; readonly worktree: Worktree;
  /**
   * Set for a check of several slices stacked together: everything they changed. The run is kept on this dispatch alone, is
   * never skipped as docs-only and rules no acceptance checks, since its result is not this slice's own.
   */
  readonly batchPaths?: readonly string[];
  /** The commit the result must be for: should the worktree leave it, nothing is recorded and `BuildMovedError` is thrown. */
  readonly pinned?: string;
  /** Set when the step runs fewer checks than the merge asks for: its pass rules no acceptance checks. */
  readonly partial?: boolean;
}

/** The changed files of a recorded `docs` or `revert` slice when every one is documentation, else null: only then may the doc paths its checks name be ruled. */
async function docsOnlyChange({ conn }: CheckDeps, record: CheckRecord | undefined, diff: ChangedFiles | undefined): Promise<readonly string[] | null> {
  if (!record || !diff || record.batchPaths) return null;
  const slug = (conn.prepare(RUN_WORKFLOW).get(record.runId) as { slug: string | null } | undefined)?.slug;
  if (!slug || !DOCS_FAST_WORKFLOWS.has(slug)) return null;
  const changed = await diff();
  return changed && changed.length > 0 && changed.every((file) => DOC_FILE.test(file)) ? changed : null;
}

/** Skips the full project check for a docs-only change none of whose checks it must prove, recorded as taking the time since `startedAt`; null when it has to run. */
function docsFastCheck(deps: CheckDeps, record: CheckRecord | undefined, docs: readonly string[] | null, startedAt: number): CheckRun | null {
  if (!record || !docs || deps.conn.prepare(NEEDS_TESTS).get(record.sliceId)) return null;
  const summary = `Docs-scoped check passed (${docs.length} doc file${docs.length === 1 ? '' : 's'}; skipped project check)`;
  const durationMs = Math.max(0, deps.now() - startedAt);
  const ran: RanCheck['result'] = { passed: true, classification: 'passed', exitCode: 0, signal: null, output: summary, counts: null, durationMs, summary };
  recordChecks(deps, record, { ran: [{ check: { cwd: '.', command: 'docs-scoped-check' }, result: ran }], docsOnly: true }, docs);
  return { passed: true, summary };
}

/**
 * Rules met each unruled check with a path proof that names doc paths, every one of them in the diff (diff proofs) or on disk; any other
 * stays for the owner. Answers the ids it ruled; runs inside `recordChecks`' transaction.
 */
function ruleDocsProofs({ conn, now }: Pick<LiveDeps, 'conn' | 'now'>, { sliceId, step, worktree }: CheckRecord, changed: readonly string[]): number[] {
  const inDiff = new Set(changed);
  const mark = conn.prepare(MARK_CHECK_MET);
  const at = now();
  return (conn.prepare(UNRULED).all(sliceId) as { id: number; text: string; proof: string }[]).flatMap(({ id, text, proof }) => {
    const kind = PATH_PROOF.exec(proof.replace(DOC_PATH, ''));
    const refs = [...`${proof} ${text}`.matchAll(DOC_PATH)].map((match) => match[1]!);
    if (!kind || refs.length === 0 || !refs.every((ref) => (kind[1] ? inDiff.has(ref) : existsSync(join(worktree.path, ref))))) return [];
    mark.run(step.step_name, at, id);
    return [id];
  });
}

/** What running the project check reaches: the worktree's changed files, for a docs-only fast pass and to scope the checks to a diff. */
type CheckDeps = Pick<LiveDeps, 'conn' | 'blobs' | 'now' | 'leases' | 'remoteJobs'> & {
  readonly worktrees: Pick<Worktrees, 'changedFiles' | 'toolsEnv' | 'setUpIfPending' | 'finishAdoptions' | 'invalidateSetup'>;
};

/** What an unrecorded run checks: the checks its step names and, for an A/B replay (checked like the Control), the files its build changed and the limits that hold it. */
interface CheckScope {
  readonly checkNames?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[];
  readonly limits?: Pick<WorkflowStep, 'timeout_ms' | 'idle_timeout_ms'>;
}

/** The changed files of a worktree, listed once; undefined when git cannot list them (then nothing is skipped on their account). */
type ChangedFiles = () => Promise<readonly string[] | undefined>;
const changedOnce = ({ worktrees }: CheckDeps, { worktree, batchPaths }: CheckRecord): ChangedFiles => {
  let listed: Promise<readonly string[] | undefined> | undefined = batchPaths && Promise.resolve(batchPaths);
  return () => (listed ??= worktrees.changedFiles(worktree).catch(() => undefined));
};

/** The diff a run's checks are scoped to, the step limits that hold it and the checks it names: a recorded run's own, else its `scope`'s, else none. */
function checkScope(deps: CheckDeps, record: CheckRecord | undefined, scope: CheckScope | undefined): CheckScope & { diff?: ChangedFiles } {
  if (record) return { diff: changedOnce(deps, record), limits: record.step, checkNames: record.step.checkNames };
  if (!scope) return {};
  const { changedFiles } = scope;
  return { ...scope, ...(changedFiles ? { diff: () => Promise.resolve(changedFiles) } : {}) };
}

/** Beats `heartbeat` when called, at most every `HEARTBEAT_EVERY_MS`. */
function beating(now: () => number, heartbeat: () => void): () => void {
  let beat = -Infinity;
  return () => {
    const at = now();
    if (at - beat < HEARTBEAT_EVERY_MS) return;
    beat = at;
    heartbeat();
  };
}

/**
 * Runs the setup a build's worktree still owes, if any, before a step uses it here; its output beats the step's heartbeat.
 * The dispatch shows `setup` only while a setup really runs (from `onStart`), so a build owing nothing never flickers.
 * With `grant` the caller already holds the `test` slot the setup runs in (a check).
 */
export async function setUpBuild(
  { conn, worktrees, now }: { readonly conn: SqlConnection; readonly worktrees: Pick<Worktrees, 'setUpIfPending'>; readonly now: () => number },
  build: Worktree, { dispatchId, signal, heartbeat }: Pick<StepContext, 'signal' | 'heartbeat'> & { readonly dispatchId: string }, grant?: LeaseGrant,
): Promise<void> {
  let marked = false;
  const onStart = (): void => {
    if (marked) return;
    marked = true;
    setWaiting(conn, dispatchId, 'setup');
  };
  try {
    await worktrees.setUpIfPending(build, { signal, onOutput: beating(now, heartbeat), onStart, ...(grant ? { grant } : {}) });
  } finally {
    if (marked) clearWaiting(conn, dispatchId);
  }
}

const COMMAND_EVIDENCE = `UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.commandEvidence', json(?)) WHERE id = ?`;
/** Marks the dispatch whose worker's failure this computer overruled, for the Check Health finding that names the machine. */
const MARK_OVERRULED = `UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.overruled', json_object('v', 1, 'workerId', ?)) WHERE id = ?`;
const SET_WAITING = `UPDATE step_dispatches SET config_json = json_set(coalesce(config_json, '{}'), '$.waitingFor', ?) WHERE id = ?`;
const CLEAR_WAITING = `UPDATE step_dispatches SET config_json = json_remove(config_json, '$.waitingFor')
  WHERE id = ? AND json_extract(config_json, '$.waitingFor') IS NOT NULL`;

function setWaiting(conn: SqlConnection, dispatchId: string, slot: 'test_slot' | 'agent_slot' | 'setup'): void {
  conn.transaction(() => {
    conn.prepare(SET_WAITING).run(slot, dispatchId);
    conn.changed('step_dispatches', dispatchId);
  });
}

function clearWaiting(conn: SqlConnection, dispatchId: string): void {
  conn.transaction(() => {
    if (conn.prepare(CLEAR_WAITING).run(dispatchId).changes !== 0) conn.changed('step_dispatches', dispatchId);
  });
}

/**
 * Readies the build a check is about to read, and answers what machine the check needs. Landing returned work finishes
 * here; the build's own setup is left to `env`, run once this computer has been granted the check's slot.
 */
async function readyToCheck(deps: CheckDeps, record: CheckRecord | undefined): Promise<MachineNeed | undefined> {
  // Without a lease client there is nothing to place: everything runs here.
  if (record) await deps.worktrees.finishAdoptions(record.worktree);
  return deps.leases ? needOf(deps.conn) : undefined;
}

/** `lease`, with dispatch `dispatchId` marked as waiting for `slot` until the lease is granted, refused or cancelled. */
function markingWait(conn: SqlConnection, dispatchId: string, slot: 'test_slot' | 'agent_slot', lease: Leased): Leased {
  return async (work, signal) => {
    let waiting = true;
    const clear = (): void => {
      if (!waiting) return;
      clearWaiting(conn, dispatchId);
      waiting = false;
    };
    setWaiting(conn, dispatchId, slot);
    try {
      return await lease((grant) => {
        clear();
        return work(grant);
      }, signal);
    } finally {
      clear();
    }
  };
}

/** A slice step's `agent` lease, its wait shown on the step's dispatch; `remoteTool` lets it be placed on a worker that has it. */
function agentLease(
  { conn, leases }: LiveDeps, { runId, dispatchId }: Pick<StepContext, 'runId' | 'dispatchId'>,
  { remoteTool, need }: { readonly remoteTool?: WorkerRunnableAiTool; readonly need?: MachineNeed | undefined } = {},
): Leased {
  return markingWait(conn, dispatchId, 'agent_slot', (work, signal) => withLease(leases, 'agent', runId, work, signal, { remote: remoteTool ?? false, need }));
}

/** The files `diff` lists and the `checks` they call for: every check when there is no diff to narrow them by. */
async function checksForDiff(
  checks: readonly ProjectCheck[], diff: ChangedFiles | undefined,
): Promise<{ changed: readonly string[] | undefined; selected: readonly ProjectCheck[] }> {
  if (!diff) return { changed: undefined, selected: checks };
  const changed = await diff();
  return { changed, selected: checks.length > 1 ? selectChecksForDiff(checks, changed).selected : checks };
}

/**
 * Runs the project's checks the step (or `scope`) names, all of them when it names none, in `cwd` (or fast-passes a docs-only slice `docsFastCheck` accepts) under one `test` lease; beats `heartbeat` at most
 * every `HEARTBEAT_EVERY_MS`. With a `record`, the runs are kept as the slice's evidence and held to its step's limits, and a change
 * confined to some subfolder checks' folders runs only those and the root checks (`selectChecksForDiff`); without one, every check runs
 * unless a `scope` (nothing recorded) gives the changed files, step limits and check names directly.
 */
export async function runCheck(deps: CheckDeps, cwd: string, signal: AbortSignal, heartbeat: () => void, record?: CheckRecord, scope?: CheckScope): Promise<CheckRun> {
  const { diff, limits, checkNames } = checkScope(deps, record, scope);
  const checks = selectProjectChecks(readProjectChecks(deps.conn), checkNames);
  if (checks.length === 0 && checkNames?.length) return { passed: true, summary: 'Skipped: no matching check configured' };
  const need = await readyToCheck(deps, record);
  const startedAt = deps.now();
  const docs = await docsOnlyChange(deps, record, diff);
  const fast = docsFastCheck(deps, record, docs, startedAt);
  if (fast) return fast;
  if (checks.length === 0) return { passed: true, summary: 'No project check is set' };
  const { changed, selected } = await checksForDiff(checks, diff);
  const lease = (remote: boolean): Leased => {
    const testLease: Leased = (work, leased) => withLease(deps.leases, 'test', record?.dispatchId ?? '', work, leased, { remote, need });
    return record ? markingWait(deps.conn, record.dispatchId, 'test_slot', testLease) : testLease;
  };
  // Prepared only when the checks run here, never for a worker that brings its own.
  // The setup a build owes runs in the check's own slot, never asking for a second one.
  const env = async (grant: LeaseGrant) => {
    if (record) await setUpBuild(deps, record.worktree, { dispatchId: record.dispatchId, signal, heartbeat }, grant);
    return deps.worktrees.toolsEnv(cwd, { signal, onOutput: beating(deps.now, heartbeat) });
  };
  const options = {
    checks: selected, rootDir: cwd, signal, env, parallel: parallelOf(deps.conn, deps.now), changedFiles: changed, logDir: await checkLogDir(record),
    idleTimeoutMs: limits?.idle_timeout_ms || undefined, timeoutMs: limits?.timeout_ms ?? undefined, onOutput: beating(deps.now, heartbeat),
  };
  return endCheck(deps, record, executeChecks(deps, record, docs, options, lease, need));
}

function setupFailure(error: SetupError): string {
  return encodeSurfaceDetails(renderSurface({ code: 'hold.check_did_not_run' }).title, stripAnsi(error.reason), extractHighlights(error.output || error.reason));
}

/** A check that did not run (or whose setup failed) leaves the build's setup owed, so resuming sets it up again first. */
async function endCheck(deps: CheckDeps, record: CheckRecord | undefined, running: Promise<CheckRun>): Promise<CheckRun> {
  let result: CheckRun;
  try {
    result = await running;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    // Never thrown on: callers (a merge retest, a batch) then end as a check that could not run, not as a crash to retry.
    result = { passed: false, failureKind: 'did_not_run', summary: setupFailure(error) };
  }
  if (record && !result.passed && result.failureKind === 'did_not_run') await deps.worktrees.invalidateSetup(record.worktree);
  return result;
}

/**
 * A merge retest, here or on a worker, bound to the commit the queue built: what lands is that commit (a batch's members
 * are already cut from it), so a worktree that left it is put back and tested again.
 */
async function retestPinned(
  deps: CheckDeps, worktree: Worktree, { sliceId, runId, dispatchId, step, signal, heartbeat }: StepContext, batchPaths?: readonly string[],
): Promise<CheckRun> {
  const pinned = await revParse(worktree.path, 'HEAD');
  const record = { sliceId, runId, dispatchId, step, worktree, pinned, ...(batchPaths ? { batchPaths } : {}) };
  for (let attempt = 0; attempt < MAX_RETEST_ATTEMPTS; attempt++) {
    try {
      return await runCheck(deps, worktree.path, signal, heartbeat, record);
    } catch (error) {
      if (!(error instanceof BuildMovedError)) throw error;
      console.error(`relay-engine: ${worktree.path} left ${pinned} during its merge retest`);
      await runGit(worktree.path, ['checkout', '--detach', '--force', '--quiet', pinned], signal);
      await runGit(worktree.path, ['clean', '-fd', '--quiet'], signal);
    }
  }
  return { passed: false, failureKind: 'did_not_run', summary: `The build kept changing while it was tested (${MAX_RETEST_ATTEMPTS} attempts)` };
}

async function assertUnmoved(record: CheckRecord | undefined): Promise<void> {
  if (record?.pinned && await revParse(record.worktree.path, 'HEAD') !== record.pinned) throw new BuildMovedError();
}

async function executeChecks(
  deps: CheckDeps, record: CheckRecord | undefined, docs: readonly string[] | null,
  options: PlacedCheckOptions, lease: (remote: boolean) => Leased, need: MachineNeed | undefined,
): Promise<CheckRun> {
  // A check outside a slice (a merge retest, a release's clean checkout) goes to a worker only when the project needs one.
  const placed = deps.remoteJobs && (record || need)
    ? await placedChecks(deps.conn, record?.runId ?? randomUUID(), deps.remoteJobs, { ...options, timeoutMs: record?.step.timeout_ms ?? PLACED_TIMEOUT_MS }, lease,
      (workerId) => { if (record) setWorker(deps, record.dispatchId, workerId); }, record ? secondOpinionOf(deps, record) : undefined)
    : { ran: await runChecksHere(options, lease(false)), collision: undefined };
  await assertUnmoved(record);
  options.signal.throwIfAborted();
  placed.collision?.onCollision();
  if (record) recordChecks(deps, record, placed, docs);
  return outcomeOf(placed.ran);
}

/**
 * Where a build's failed checks keep their full logs: git's own folder for that worktree, so a log is never committed and
 * goes when the run's worktree does. Undefined (no log, the check still runs) when git cannot say.
 */
async function checkLogDir(record: CheckRecord | undefined): Promise<string | undefined> {
  if (!record) return undefined;
  const { path } = record.worktree;
  try {
    return (await runGit(path, ['rev-parse', '--path-format=absolute', '--git-path', 'relay-checks'])).trim();
  } catch (error) {
    console.error(`relay-engine: no folder for the check logs of ${path}:`, error);
    return undefined;
  }
}

/** How many failure highlight lines a check summary surfaces above its collapsible technical details. */
const CHECK_HIGHLIGHT_LIMIT = 5;

/** Keeps a sentence to a single clean line with no ANSI codes. */
const oneLine = (text: string): string => stripAnsi(text).replace(/\s+/g, ' ').trim();

/** Distributes up to `CHECK_HIGHLIGHT_LIMIT` extracted failure highlights across the failing checks. */
function checkHighlights(failing: readonly RanCheck[]): string[] {
  const perCheck = Math.max(1, Math.floor(CHECK_HIGHLIGHT_LIMIT / failing.length));
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (line: string): void => {
    if (out.length >= CHECK_HIGHLIGHT_LIMIT || seen.has(line)) return;
    seen.add(line);
    out.push(line);
  };
  const extracted = failing.map(({ result }) => extractHighlights(result.output, CHECK_HIGHLIGHT_LIMIT));
  for (const lines of extracted) {
    for (const line of lines.slice(0, perCheck)) add(line);
  }
  for (const lines of extracted) {
    for (const line of lines.slice(perCheck)) add(line);
  }
  return out;
}

/** How the checks that ran ended as a step's outcome: a plain 1-line summary, extracted highlights, and ANSI-stripped details within `OUTPUT_TAIL`. */
function outcomeOf(ran: readonly RanCheck[]): CheckRun {
  const failing = ran.filter(({ result }) => !result.passed);
  if (failing.length === 0) return { passed: true, summary: 'The project check passed' };
  const sentence = failing.length === 1
    ? (() => {
      const { check, result } = failing[0]!;
      const where = check.cwd === '.' ? '' : ` in ${check.cwd}`;
      return `The project check${where}: ${oneLine(result.summary)}`;
    })()
    : `The project checks failed in ${failing.map(({ check }) => (check.cwd === '.' ? 'root' : check.cwd)).join(', ')}`;
  const highlights = checkHighlights(failing);
  const tail = Math.floor(OUTPUT_TAIL / failing.length);
  const detail = failing.map(({ check, result }) => {
    const cleanOutput = excerptFailures(stripAnsi(result.output.trim()), tail);
    const label = check.cwd === '.' ? 'The project check' : `The project check in ${check.cwd}`;
    const head = `${label}: ${oneLine(result.summary)}`;
    return cleanOutput === '' ? head : `${head}\n${cleanOutput}`;
  }).join('\n\n');
  return {
    passed: false,
    failureKind: rollupOf(ran) as FailureKind,
    summary: encodeSurfaceDetails(sentence, detail, highlights),
  };
}

const SELECT_DISPATCH_START = 'SELECT created_at AS createdAt FROM step_dispatches WHERE id = ?';

/** The step's limit runs out `timeout_ms` after its dispatch was created, as the watchdog reaps it (`watchdog.ts` `broken`). */
function secondOpinionOf(deps: Pick<CheckDeps, 'conn' | 'now'>, record: CheckRecord): SecondOpinion {
  const { createdAt } = deps.conn.prepare(SELECT_DISPATCH_START).get(record.dispatchId) as { createdAt: number };
  return { now: deps.now, deadline: createdAt + (record.step.timeout_ms ?? PLACED_TIMEOUT_MS) };
}

/** Keeps each run in `check_runs` (its output as a blob) and, when every check that ran passed, marks met the slice's test- and check-proved checks and, on a docs-only change (`docs`, its files), those its doc paths prove. */
function recordChecks(
  deps: Pick<LiveDeps, 'conn' | 'blobs' | 'now'>, record: CheckRecord,
  { ran, overruled, docsOnly }: { ran: readonly RanCheck[]; overruled?: Overruled; docsOnly?: boolean }, docs: readonly string[] | null,
): void {
  const { conn, blobs, now } = deps;
  conn.transaction(() => {
    for (const { check, result } of overruled ? [...overruled.ran, ...ran] : ran) {
      insertCheckRun(conn, blobs, { sliceId: record.sliceId, dispatchId: record.dispatchId, command: check.command, cwd: check.cwd, result, at: now() });
    }
    if (overruled) {
      conn.prepare(MARK_OVERRULED).run(overruled.workerId, record.dispatchId);
      conn.changed('step_dispatches', record.dispatchId);
    }
    const outcome = rollupOf(ran);
    if (!record.batchPaths && !docsOnly) {
      // Only a completed command round counts. Keep keys bounded regardless of command or log length.
      const keys = outcome === 'tests_failed' ? ran.filter(({ result }) => !result.passed).map(({ check }) =>
        createHash('sha256').update(JSON.stringify([check.cwd, check.command])).digest('base64url')) : [];
      conn.prepare(COMMAND_EVIDENCE).run(JSON.stringify({ outcome, keys }), record.dispatchId);
      conn.changed('step_dispatches', record.dispatchId);
    }
    if (outcome === 'passed' && !record.batchPaths && !record.partial) meetProvedChecks(deps, record, docs);
  });
  evaluateCheckHealth(conn, blobs, now());
}

/** Marks met the slice's acceptance checks a full pass proves; called inside the transaction that records the pass. */
function meetProvedChecks({ conn, now }: Pick<LiveDeps, 'conn' | 'now'>, record: CheckRecord, docs: readonly string[] | null): void {
  const proved = conn.prepare(MEET_TESTS).all(record.step.step_name, now(), record.sliceId) as { id: number }[];
  const met = [...proved.map(({ id }) => id), ...(docs ? ruleDocsProofs({ conn, now }, record, docs) : [])];
  for (const id of met) conn.changed('acceptance_checks', id);
  if (met.length > 0) conn.changed('slices', record.sliceId); // the plan view reads a slice's checks through it
}

interface StepSource {
  readonly workflowSlug: string; readonly workflowKind: string; readonly usesWorktree: number | null;
  readonly pipelineJson: string | null;
  readonly sliceId: string; readonly title: string; readonly plan: string;
}

/**
 * A delivery Checks step: the checks it names, run in the slice's build worktree and kept as its evidence. A pass that ran
 * everything the merge asks for, on a committed build, names the commit it checked, so the merge need not check it again.
 */
function commandStep(deps: LiveDeps): StepAdapter {
  return {
    async run(context) {
      const { sliceId, runId, dispatchId, step, signal, heartbeat } = context;
      if (pairedWorkOf(deps.conn, sliceId) && !deps.worktrees.buildFor(runId)) return pairedGone();
      const source = deps.conn.prepare(STEP_SOURCE).get(runId) as unknown as StepSource;
      // Setup stays owed until the check holds its slot (`runCheck`).
      const build = (await workplace(deps, context, source, true)).build!;
      const all = readProjectChecks(deps.conn);
      const ran = new Set(selectProjectChecks(all, step.checkNames));
      const merge = runSteps(deps.conn, runId)?.find((each) => each.step_type === 'merge');
      const partial = !selectProjectChecks(all, merge?.checkNames).every((check) => ran.has(check));
      const clean = (await runGit(build.path, ['status', '--porcelain'], signal)) === '';
      let result: CheckRun;
      try {
        result = await runCheck(deps, build.path, signal, heartbeat, { sliceId, runId, dispatchId, step, worktree: build, partial });
      } catch (error) {
        if (error instanceof NoMachineError) return heldForMachine(error);
        throw error;
      }
      // What a check writes into a committed build is not the slice's work.
      if (clean && build.branch) await backToBranch(build.path, build.branch, signal);
      if (!result.passed) return failed(result.summary, undefined, result.failureKind);
      const checked = clean && !partial ? { headCommit: await revParse(build.path, 'HEAD') } : {};
      return { outcome: 'succeeded', summary: result.summary, worktreeId: build.id, ...checked };
    },
  };
}

/** Model steps: routed over step slots, run in one ACP turn; reviews pass on their recorded `verdict` tool call. */
function modelStep(deps: LiveDeps): StepAdapter {
  return {
    async run(context) {
      if (context.step.step_name === RESOLVE_CONFLICT) return resolveConflict(deps, context);
      // A check repair runs in place, as any repair turn does; only a post-rebase repair replays the build first.
      if (replaysBuild(context.step.step_name)) return rebaseRepair(deps, context);
      if (pairedWorkOf(deps.conn, context.sliceId) && !deps.worktrees.buildFor(context.runId)) return pairedGone();
      const routed = routeModelStep(deps, context);
      if ('outcome' in routed) return routed;
      try {
        return await placedTurn(deps, context, routed);
      } catch (error) {
        if (error instanceof NoMachineError) return heldForMachine(error);
        return failed(reasonOf(error), routed.route, error instanceof SetupError ? 'did_not_run' : abortKind(context, 'runner_error'));
      }
    },
  };
}

interface Routed { readonly source: StepSource; readonly route: StepSlotConfig; readonly launch: RunnerLaunch }

/** A review's runner abort (`no_verdict`, `runner_error`): the runner switches reviewer on it. Undefined for any other step. */
const abortKind = ({ step }: Pick<StepContext, 'step'>, kind: 'no_verdict' | 'runner_error'): FailureKind | undefined =>
  (step.step_type === 'review' ? kind : undefined);

const REMOTE_STEPS: ReadonlySet<string> = new Set(['agent', 'review', 'repair']);

/** Whether the step is a delivery build, repair or review in the slice's worktree: what a worker can run. */
const canTravel = ({ remoteJobs, recordsDir }: LiveDeps, { step }: StepContext, source: StepSource): boolean =>
  remoteJobs !== undefined && recordsDir !== undefined && source.workflowKind === 'delivery' && source.usesWorktree === 1
  && REMOTE_STEPS.has(step.step_type) && step.step_name !== REPLAN;

/** Why this turn's session cannot reach a worker (`refuseRemote` in `acp/session`), or null when it can. */
async function staysHere(deps: LiveDeps, { launch }: Routed): Promise<string | null> {
  if (launch.toolBridge === 'cli' || dialectFor(launch.providerKey).mcpConfigFile) return `${launch.providerKey} reaches Relay's tools through this computer`;
  const external = await externalFor(deps.externalMcp, 'delivery');
  return external.servers.length > 0 ? 'external MCP servers are only reachable from this computer' : null;
}

/** Stamps which worker runs the dispatch (null: this computer), which is what hides the main-copy tools from its agent. */
function setWorker({ conn }: Pick<LiveDeps, 'conn'>, dispatchId: string, workerId: string | null): void {
  conn.transaction(() => {
    conn.prepare('UPDATE step_dispatches SET worker_id = ? WHERE id = ?').run(workerId, dispatchId);
    conn.changed('step_dispatches', dispatchId);
  });
}

/** A turn that never started on its worker, so it can still run elsewhere. */
class NotSentError extends Error {}

/** What ends a turn on a worker early: the worker gone, or (once its job is open) the worker missing what the send built on. */
type RemoteEnds = Pick<LeaseGrant, 'lost'> & Partial<Pick<RemoteTurn, 'stale'>>;

/** A remote turn that brought no result: an interruption, a run here instead, or its error. */
async function withoutResult(
  deps: LiveDeps, context: StepContext, route: StepSlotConfig, error: unknown, { lost, stale }: RemoteEnds, here: () => Promise<StepResult>,
): Promise<StepResult> {
  context.signal.throwIfAborted();
  if (lost?.aborted || (error instanceof NotSentError && error.cause instanceof RemoteJobError && error.cause.lost)) {
    return { outcome: 'requeue', route, workerLost: true };
  }
  // The worker is still there, so this is no loss: the step runs again and may go back to it, sent in full.
  if (stale?.aborted) return { outcome: 'requeue', route };
  if (!(error instanceof NotSentError)) throw error;
  console.error('relay-engine: a turn could not start on its worker, so it runs here:', error);
  setWorker(deps, context.dispatchId, null);
  return here();
}

/** What machine a step's turn needs: the project's saved Machine setup systems. A turn outside a build worktree needs none. */
function turnNeed({ conn, leases }: LiveDeps, source: StepSource): MachineNeed | undefined {
  return leases && source.usesWorktree === 1 ? needOf(conn) : undefined;
}

/**
 * Whether a turn that runs here whatever the project needs (a conflict resolution, a replan) goes without the project's
 * tools: this computer cannot run them, or the file cannot say (it may be the very thing in conflict).
 */
async function toolsAbsent(deps: LiveDeps, context: StepContext, source: StepSource): Promise<boolean> {
  try {
    const need = turnNeed(deps, source);
    return need !== undefined && !runsHere(need);
  } catch (error) {
    if (error instanceof NoMachineError) return true;
    throw error;
  }
}

/**
 * The step's turn where its `agent` lease places it: on a worker, else here. A lost worker ends it `requeue` (an
 * interruption, never a failure); a turn that could not be sent, or follows such a loss, runs here. A project that needs
 * a kind of machine is only ever granted one that fits, here included.
 */
async function placedTurn(deps: LiveDeps, context: StepContext, routed: Routed, recovery?: RecoveryTurn): Promise<StepResult> {
  // A replan changes nothing and cannot travel, so it asks for no machine.
  if (context.step.step_name === REPLAN) {
    const absent = await toolsAbsent(deps, context, routed.source);
    return agentLease(deps, context)(({ budget }) => runTurn(deps, context, routed, { budget, toolsAbsent: absent }), context.signal);
  }
  const need = turnNeed(deps, routed.source);
  const here = (note?: string): Promise<StepResult> =>
    agentLease(deps, context, { need })(({ budget }) => runTurn(deps, context, routed, { budget, recovery }), context.signal).catch((error: unknown) => {
      throw note && error instanceof NoMachineError ? error.because(note) : error;
    });
  const remote = deps.remoteJobs;
  if (!remote || !canTravel(deps, context, routed.source)) return here();
  const tool = WORKER_RUNNABLE_AI_TOOLS.find((each) => each === routed.route.runner);
  // With a need, this computer may be no fallback for a lost worker: another fitting one is asked for.
  if (!tool || (context.lostWorker && !need)) return here();
  const stays = await staysHere(deps, routed);
  if (stays !== null) return here(`This step can only run on this computer, because ${stays}.`);
  let ends: RemoteEnds = {};
  /** The turn's result once its work is in hand: a worker lost after that changes nothing. */
  let settled: StepResult | undefined;
  const onOpen = (signals: RemoteEnds): void => { ends = signals; };
  try {
    return await agentLease(deps, context, { remoteTool: tool, need })(async (grant) => {
      if (!grant.workerId) return runTurn(deps, context, routed, { budget: grant.budget, recovery });
      onOpen(grant);
      setWorker(deps, context.dispatchId, grant.workerId);
      settled = await runTurn(deps, context, routed, { recovery, placed: { remote, grant, onOpen } });
      return settled;
    }, context.signal);
  } catch (error) {
    return settled ?? withoutResult(deps, context, routed.route, error, ends, () => here(reasonOf(error)));
  }
}

/**
 * A merge-conflict resolution: the build squashed and replayed onto its fresh target (main, or its milestone branch), the Coder's turn on what
 * conflicted (none when it replays cleanly), then the result checked and committed. Any failure rolls the build back
 * to its tip before the resolution and fails as `merge_conflict`, which the runner holds as `merge_failed`.
 */
async function resolveConflict(deps: LiveDeps, context: StepContext): Promise<StepResult> {
  const build = deps.worktrees.buildFor(context.runId);
  if (!build?.branch) return failed(withDetails('Couldn’t resolve the merge conflict because this build has no working copy.', `Run ${context.runId} has no build worktree to resolve`), undefined, 'merge_conflict');
  try {
    return await recover(deps, context, build, prepareResolution);
  } catch (error) {
    const undone = await undoRecovery(deps, context.runId, build, error);
    return failed(`Could not resolve the merge conflict (${undone}): ${reasonOf(error)}`, error instanceof RecoveryError ? error.route : undefined, 'merge_conflict');
  }
}

/**
 * A rebase repair: the build replayed onto its latest target (main, or its milestone branch; kept rebased across attempts, its pre-rebase tip kept for
 * rollback), then the Coder's repair turn there on the failing check's output, held to what the build changed
 * (`scope-guard`), and committed. Should the target have moved into a conflict meanwhile, the turn resolves it instead. A turn
 * that fails keeps the rebased build for the next attempt; a git failure or a conflict left unresolved rolls it back.
 */
async function rebaseRepair(deps: LiveDeps, context: StepContext): Promise<StepResult> {
  const build = deps.worktrees.buildFor(context.runId);
  if (!build?.branch) return failed(withDetails('Nothing committed to merge: rebuild needed.', `Run ${context.runId} has no build worktree to repair`), undefined, 'empty_build');
  try {
    return await recover(deps, context, build, prepareRebase);
  } catch (error) {
    // Nothing ran on the rebased build: it is kept for when a machine fits.
    if (error instanceof NoMachineError) return heldForMachine(error);
    const undone = await undoRecovery(deps, context.runId, build, error);
    return failed(`Could not repair the rebased build (${undone}): ${reasonOf(error)}`, error instanceof RecoveryError ? error.route : undefined, error instanceof SetupError ? 'did_not_run' : undefined);
  }
}

/** Rolls the build back after a failed recovery and says what became of it: a rollback that fails is reported, never claimed. */
async function undoRecovery(deps: LiveDeps, runId: string, build: Worktree, error: unknown): Promise<string> {
  // Rolling back would force the very checkout that was refused to protect the uncommitted work.
  if (error instanceof CheckoutRefusedError) return 'not rolled back';
  try {
    await rollbackResolution(deps.worktrees, deps.worktrees.buildFor(runId) ?? build);
    return 'rolled back';
  } catch (rollbackError) {
    return `rollback failed, the build was not restored: ${reasonOf(rollbackError)}`;
  }
}

/** A recovery's failure after its Coder was routed, carrying the route it ran on. */
class RecoveryError extends Error {
  constructor(message: string, readonly route: StepSlotConfig) {
    super(message);
  }
}

/**
 * The shared body of a merge recovery: `prepare` replays the build onto its target (`recoveryTarget`), then the Coder's turn resolves what
 * conflicted and the result is checked and committed; with nothing conflicted, a rebase repair's turn repairs the
 * rebased build (`runTurn` commits it), while a resolution needs no turn. Throws why it could not recover.
 */
async function recover(
  deps: LiveDeps, context: StepContext, build: Worktree,
  prepare: typeof prepareResolution,
): Promise<StepResult> {
  const source = deps.conn.prepare(STEP_SOURCE).get(context.runId) as StepSource | undefined;
  const message = sliceCommitMessage(source?.title, context.sliceId);
  const { targetCommit, onto } = await recoveryTarget(deps, context.sliceId);
  const absent = await readyToReplay(deps, context, build, source);
  const prepared = await prepare(deps.worktrees, build, message, context.signal, targetCommit);
  const conflicted = prepared.conflicted.length > 0 ? prepared.conflicted : undefined;
  const repairs = replaysBuild(context.step.step_name);
  if (!conflicted && !repairs) return recovered(prepared, await finishResolution(prepared.build, prepared.main, message, context.signal), onto, null, 'replayed cleanly');
  const routed = routeModelStep(deps, context);
  if ('outcome' in routed) throw new Error(routed.summary ?? 'No model can run the recovery now');
  const turn = await recoveryTurn(deps, context, routed, { onto, conflicted }, absent);
  // A repair turn that failed (its scope guard reverted it, or its runner failed) keeps the rebased build for the next attempt.
  if (!conflicted) return turn.outcome === 'failed' ? turn : { ...turn, summary: `Rebased onto ${onto} at ${prepared.main.slice(0, 12)} and repaired: ${turn.summary ?? ''}`.trim() };
  if (turn.outcome === 'failed') throw new RecoveryError(turn.summary ?? 'The Coder could not resolve the conflict', routed.route);
  return recovered(prepared, await finishResolution(prepared.build, prepared.main, message, context.signal), onto, turn, `resolved ${conflicted.length} conflicted files`);
}

/** Readies the build for a recovery's replay; true when the project's tools cannot run here, so no setup is run. */
async function readyToReplay(deps: LiveDeps, context: StepContext, build: Worktree, source: StepSource | undefined): Promise<boolean> {
  const absent = source !== undefined && await toolsAbsent(deps, context, source);
  // Before the replay: a setup run on its conflict markers would fail, and be owed again after every rollback.
  if (absent) await deps.worktrees.finishAdoptions(build);
  else await setUpBuild(deps, build, context);
  return absent;
}

/**
 * A recovery's Coder turn. A conflict is resolved here, with or without the project's tools: the check after it goes where
 * they are. A repair of the rebased build is an ordinary turn, placed where the project can run.
 */
function recoveryTurn(deps: LiveDeps, context: StepContext, routed: Routed, recovery: RecoveryTurn, absent: boolean): Promise<StepResult> {
  if (!recovery.conflicted) return placedTurn(deps, context, routed, recovery);
  return agentLease(deps, context)(({ budget }) => runTurn(deps, context, routed, { budget, recovery, toolsAbsent: absent }), context.signal);
}

/** A recovery target's name, in the step's summary and its Coder's prompt. */
type RecoveryOnto = 'main' | 'the milestone branch' | 'the pull request branch';

/** What a recovery's turn is told: what its build was replayed onto, and the files that conflicted there (none for a repair of the rebased build). */
interface RecoveryTurn {
  readonly onto: RecoveryOnto;
  readonly conflicted?: readonly string[] | undefined;
}

/**
 * What a recovery replays the slice's build onto, and its name: its milestone branch's tip; for a pull request
 * (`delivery-target`) the target branch as the merge queue reads it from origin; else main (no commit given).
 */
async function recoveryTarget({ conn, worktrees }: LiveDeps, sliceId: string): Promise<{ targetCommit: string | undefined; onto: RecoveryOnto }> {
  const milestoneTip = await milestoneBase(conn, worktrees, sliceId);
  if (milestoneTip !== undefined) return { targetCommit: milestoneTip, onto: readSliceDelivery(conn, sliceId)?.prFix ? 'the pull request branch' : 'the milestone branch' };
  const remote = readSliceDelivery(conn, sliceId)?.target.mode === 'pull_request' ? await fetchRemoteTarget(worktrees, runGitHub) : null;
  return { targetCommit: remote ?? undefined, onto: 'main' };
}

/** A recovery's success: the build replayed onto its target (named `onto`) and committed at `headCommit`. */
const recovered = (prepared: Prepared, headCommit: string, onto: RecoveryOnto, turn: StepResult | null, how: string): StepResult =>
  ({ ...turn, outcome: 'succeeded', summary: `Squashed onto ${onto} at ${prepared.main.slice(0, 12)} and ${how}: ${headCommit.slice(0, 12)}`, headCommit, worktreeId: prepared.build.id });

/** The step's route over its own slots, or why it cannot run now. */
function routeModelStep({ conn, snapshots, now }: LiveDeps, context: StepContext): Routed | StepResult {
  const source = conn.prepare(STEP_SOURCE).get(context.runId) as StepSource | undefined;
  if (!source) return failed(withDetails('No slice found for this run.', `Run ${context.runId} has no slice to work on`));
  const snap = snapshots();
  const availability = availabilityOf(snap, now());
  if (!availability) return failed('The host has not said yet which models it can run');
  const { step } = context;
  const routed = routeStep({ workflowSlug: source.workflowSlug, step: withoutSlots(step, context.reserved ?? []), tried: context.triedRoutes, excluded: context.failedRoutes }, availability);
  // The coordinator holds the slice before dispatching a step no slot can run (`routeHold`): this is only a guard
  // (and carries a dual-review fallback's typed `quota`/`no_model` hold back to the runner).
  if (routed.kind === 'hold') {
    return { outcome: 'failed', summary: `No model can run ${step.step_name} now (${routed.hold.code}: ${routed.hold.reason})`, hold: routed.hold };
  }
  // Stamped as soon as it is chosen: a dual review's other reviewer reads it to pick a different model even when launch fails.
  context.routed(routed.route);
  const launch = runnerLaunch(routed.route.runner, availability.subscriptions, secretEnvFor(snap.secrets, routed.route.runner));
  if (typeof launch === 'string') return failed(launch, routed.route, abortKind(context, 'runner_error'));
  return { source, route: routed.route, launch };
}

/** The session callbacks `deps` carries, each left out when absent. */
function sessionHooks({ onAuthFailed, onTurnUsage }: LiveDeps): Pick<AcpSessionOptions, 'onAuthFailed' | 'onTurnUsage'> {
  return { ...(onAuthFailed ? { onAuthFailed } : {}), ...(onTurnUsage ? { onTurnUsage } : {}) };
}

/** Where a turn placed on a worker runs, and who is told how its early end is noticed. */
interface Placed {
  readonly remote: RemoteJobs;
  readonly grant: LeaseGrant;
  readonly onOpen: (ends: RemoteEnds) => void;
}

/** How one turn runs: its `budget` here, what it recovers, the worker it is `placed` on, and whether the project's tools are missing. */
interface TurnOptions {
  readonly budget?: ResourceBudget | undefined;
  readonly recovery?: RecoveryTurn | undefined;
  readonly placed?: Placed;
  readonly toolsAbsent?: boolean;
}

/** A remote turn ready to start: its job, the `spawn` that starts it and the prompt made for the worker's folders. */
interface Sent {
  readonly job: RemoteTurn;
  readonly spawn: AcpSessionOptions['spawn'];
  readonly prompt: string;
  /** Records the docs the prompt gave whole, once its session exists. */
  readonly record: () => void;
}

/** How a worker commits as this computer would: whoever git names here, leaving out what git ignores here alone. */
async function commitSettings(dir: string): Promise<{ name: string; email: string; exclude: string }> {
  const git = async (...args: string[]): Promise<string> => (await runGit(dir, args)).trim();
  const [, name = 'Relay', email = 'relay@localhost'] = /^(.*) <(.*)> \d+ \S+$/.exec(await git('var', 'GIT_COMMITTER_IDENT')) ?? [];
  // `config` exits with an error when the key is unset: git then reads its default file
  const own = await git('config', '--path', 'core.excludesFile').catch(() => join(process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'git', 'ignore'));
  const files = [own, await git('rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')];
  const rules = await Promise.all(files.map((file) => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  })));
  return { name, email, exclude: rules.join('\n') };
}

/** Makes the worker's prompt and packs its job. Any failure is a `NotSentError`: nothing has run yet. */
async function sendTurn(
  deps: LiveDeps, context: StepContext, { source, route }: Routed, build: TurnBuild, { remote, grant, onOpen }: Placed,
  { sessionId, instructions, task }: { sessionId: string; instructions: string; task: (inputs: JobInputs) => Promise<string> },
): Promise<Sent> {
  let job: RemoteTurn | undefined;
  try {
    job = await openRemoteTurn(remote, { conn: deps.conn, build, runId: context.runId, dispatchId: context.dispatchId, grant, signal: context.signal, onAlive: beating(deps.now, context.heartbeat) });
    onOpen(job);
    // `canTravel` has seen that there is a records folder
    const inputs = jobInputs({ recordsDir: deps.recordsDir as string, repoDir: deps.worktrees.project.repoDir, worktreeDir: build.path, jobDir: job.dir });
    let record: () => void = () => undefined;
    const input = { sessionId, instructions, task: await task(inputs), inputs, onRecord: (later: () => void) => { record = later; } };
    const prompt = deps.assemble ? await deps.assemble(input) : await inputs.rewrite(await promptOf(deps, input));
    const commit = context.step.step_type === 'review' ? undefined : { message: sliceCommitMessage(source.title, context.sliceId), ...await commitSettings(build.path) };
    const spawn = await job.start({ runner: route.runner, inputs: inputs.staged(), ...(commit ? { commit } : {}) }, deps.tools.server);
    return { job, spawn, prompt, record };
  } catch (error) {
    await job?.close();
    context.signal.throwIfAborted();
    throw new NotSentError(`The turn could not be sent to a worker: ${reasonOf(error)}`, { cause: error });
  }
}

/** What one turn works from: the build as it stood before it, what its build committed, and its task's text. */
interface TurnPlan {
  readonly builds: TurnBuild | undefined;
  readonly buildFiles: readonly string[];
  readonly task: (inputs?: JobInputs) => Promise<string>;
}

async function planTurn(
  deps: LiveDeps, context: StepContext, { source, route }: Routed, place: Workplace, builds: TurnBuild | undefined, { recovery, toolsAbsent: absent }: TurnOptions,
): Promise<TurnPlan> {
  const conflicted = recovery?.conflicted;
  const scope = await buildScope(deps, context, place.build, builds, conflicted !== undefined, route);
  const asked = recovery && conflicted ? resolveTask(conflicted, recovery.onto) : stepTask(deps, context, builds !== undefined, scope.buildFiles, scope.reviewed, recovery?.onto);
  const ask = absent ? `${asked}\n\n${NO_TOOLS_HERE}` : asked;
  if (!conflicted) recordDispatchHandoff(deps.conn, deps.blobs, context.dispatchId, { ...handoffOf(deps.conn, context), text: ask });
  const audience = conflicted ? 'none' : context.step.step_type === 'review' ? 'review' : 'build';
  const task = (inputs?: JobInputs): Promise<string> =>
    buildSliceTask(deps.conn, deps.recordsDir, { id: context.sliceId, title: source.title, plan: source.plan }, audience, ask, inputs);
  return { builds, buildFiles: scope.buildFiles, task };
}

/** The step's ACP session: here, or on the worker its turn was `sent` to. */
async function startSession(
  deps: LiveDeps, context: StepContext, { route, launch }: Routed,
  { sent, caller, agentName, place, budget, toolsAbsent: absent }: {
    sent: Sent | undefined; caller: JobCaller; agentName: string; place: Workplace; budget: ResourceBudget | undefined; toolsAbsent: boolean | undefined;
  },
): Promise<AcpSession> {
  // A worker's own sign-in failing says nothing about this computer's subscription.
  const { onAuthFailed, ...hooks } = sessionHooks(deps);
  const external = sent ? { servers: [] } : await externalFor(deps.externalMcp, 'delivery');
  // The project's own tools, as a remote worker gets them; a turn sent to a worker is given that worker's.
  const tools = sent || absent ? {} : await deps.worktrees.toolsEnv(place.cwd, { signal: context.signal, onOutput: beating(deps.now, context.heartbeat) });
  return AcpSession.start({
    conn: deps.conn, blobs: deps.blobs, spawn: sent?.spawn ?? deps.spawn, tools: deps.tools, toolBridge: launch.toolBridge, route, now: deps.now, cwd: place.cwd, env: { ...launch.launch.env, ...tools }, externalMcp: external.servers,
    dialect: dialectFor(launch.providerKey), agentName, command: [launch.launch.command, ...launch.launch.args],
    // Only a worktree build/repair runner is contained by the `agent` lease's budget; review/replan/main-checkout steps run uncontained.
    caller, ...(place.writable && budget ? { budget } : {}),
    ...hooks, ...(!sent && onAuthFailed ? { onAuthFailed } : {}),
  }, context.signal).catch((error: unknown) => {
    context.signal.throwIfAborted();
    throw sent ? new NotSentError(`The turn could not start on its worker: ${reasonOf(error)}`, { cause: error }) : error;
  });
}

/**
 * Runs the step as one turn of a fresh ACP session, ended (and its runner gone) before this settles; a worktree build step
 * here is contained by `budget`. A turn `placed` on a worker lands what it committed there on the build, after which it is
 * judged exactly as a local one.
 */
async function runTurn(deps: LiveDeps, context: StepContext, routed: Routed, options: TurnOptions): Promise<StepResult> {
  const { budget, recovery, placed, toolsAbsent: absent } = options;
  const { source, route } = routed;
  // A conflict resolution was set up before its replay: setting up again would run on the conflict markers.
  const place = await workplace(deps, context, source, placed !== undefined || absent === true || recovery?.conflicted !== undefined);
  // Thinking workflows can use an isolated folder without needing a delivery snapshot.
  const tree = source.workflowKind === 'delivery' && place.build
    ? { ...place.build, preTurnHead: await revParse(place.cwd, 'HEAD') }
    : undefined;
  const buildTree = place.writable ? tree : undefined;
  const agent = stepIdentity(context.step, buildTree !== undefined);
  const sessionId = randomUUID();
  const planned = (): Promise<TurnPlan> => planTurn(deps, context, routed, place, buildTree, options);
  // A worker is sent its prompt with the job, so it is planned first; here the runner starts before prompt assembly.
  let plan = placed ? await planned() : undefined;
  const sent = placed && tree && plan
    ? await sendTurn(deps, context, routed, tree, placed, { sessionId, instructions: agent.instructions, task: plan.task })
    : undefined;
  const caller = new JobCaller(sessionId, context.dispatchId, tree, sent !== undefined);
  try {
    const acp = await startSession(deps, context, routed, { sent, caller, agentName: agent.name, place, budget, toolsAbsent: absent });
    return await whileSession(acp, context.signal, async () => {
      plan ??= await planned();
      sent?.record();
      const end = await acp.prompt(sent?.prompt ?? await promptOf(deps, { sessionId, instructions: agent.instructions, task: await plan.task() }), 'step');
      sent?.job.lost.throwIfAborted(); // a lost worker ends the turn as failed: that is an interruption, not a failure
      const usage = turnUsage(deps.conn, context.dispatchId, end.usage);
      const ran = { route, usage };
      if (end.state === 'failed') return { ...failed(end.stopReason ?? 'The runner failed', route, abortKind(context, 'runner_error')), ...ran };
      const said = lastWords(new ChatReads(deps.conn, (hash) => deps.blobs.read(hash)), sessionId);
      await sent?.job.collect(deps.worktrees);
      return { ...withLastWords(await turnOutcome(deps, context, source, { builds: plan.builds, buildFiles: plan.buildFiles, conflicted: recovery?.conflicted, local: sent === undefined }), said), ...ran };
    });
  } finally {
    caller.expire();
    await sent?.job.close();
  }
}

/** Real turn telemetry and saved cost for a dispatch, falling back to `end.usage` when no turn row was recorded. */
export function turnUsage(conn: SqlConnection, dispatchId: string, fallback: { inputTokens: number; outputTokens: number } | null): NonNullable<StepResult['usage']> {
  const t = new EfficiencyStore(conn).dispatchTelemetry(dispatchId);
  return {
    inputTokens: t.inputTokens || fallback?.inputTokens || 0, outputTokens: t.outputTokens || fallback?.outputTokens || 0,
    cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens, thoughtTokens: t.thoughtTokens,
    costUsd: t.costUsd, costSource: t.costSource, activeMs: t.activeMs, waitMs: t.waitMs, heldMs: 0, telemetryQuality: t.telemetryQuality,
  };
}

/** The step's prompt, made with the rules and the Living Docs when it can be; else its agent's instructions, then its task. */
export const promptOf = ({ assemble }: Pick<LiveDeps, 'assemble'>, input: AgentPrompt): Promise<string> | string =>
  (assemble ? assemble(input) : [input.instructions.trim(), input.task].filter(Boolean).join('\n\n'));

/** `result` with the agent's last words, kept even when it never called the tool its step asked for: added to why it failed, else its summary when it has none. */
function withLastWords<T extends Pick<StepResult, 'outcome' | 'summary'>>(result: T, said: string): T {
  if (!said) return result;
  return { ...result, summary: result.outcome === 'failed' ? `${result.summary ?? 'Failed'}. Its last words: ${said}` : result.summary ?? said };
}

/** Where a model step works, the build worktree it works in, and whether it is a build/repair step that writes in the worktree. */
type Workplace = { cwd: string; writable: boolean; build?: Worktree };

async function workplace({ conn, worktrees, now }: LiveDeps, context: StepContext, source: StepSource, elsewhere: boolean): Promise<Workplace> {
  if (source.usesWorktree !== 1) return { cwd: worktrees.project.repoDir, writable: false };
  const build = worktrees.buildFor(context.runId)
    ?? await worktrees.createBuild(context.runId, await pickAvailableBranch(worktrees.project.repoDir, formatSliceBranch(resolveBranchContext(conn, { sliceId: source.sliceId }))), (await milestoneBase(conn, worktrees, source.sliceId)) ?? await freshTargetBase(worktrees, runGitHub), { deferSetup: true });
  // Setup is always owed here, never run inside `createBuild`, so it runs below with the step's live `setup` status, signal and heartbeat.
  // Work run elsewhere, or on a replay in conflict, needs no setup now: it stays owed until something on this computer uses the folder.
  if (elsewhere) await worktrees.finishAdoptions(build);
  else await setUpBuild({ conn, worktrees, now }, build, context);
  return { cwd: build.path, writable: context.step.step_type !== 'review' && context.step.step_name !== REPLAN, build };
}

/** Where a slice's build starts (and is replayed onto when it recovers) under `milestone_branch` delivery: the tip of its milestone's branch (made on first use), so it lands on what its milestone already holds. Undefined (main) otherwise. */
async function milestoneBase(conn: SqlConnection, worktrees: Worktrees, sliceId: string): Promise<string | undefined> {
  const delivery = readSliceDelivery(conn, sliceId);
  // A fix for a pull request alert starts from that pull request's latest commit, fetched now.
  if (delivery?.prFix) {
    const head = await fetchRemoteBranch(worktrees, runGitHub, delivery.prFix.branch);
    // Never main instead: a fix built or replayed without the pull request's commits would push a different change onto it.
    if (head === null) throw new Error(`Could not read ${delivery.prFix.branch} from origin: nothing to build the fix on`);
    return head;
  }
  const target = delivery?.target;
  if (target?.mode !== 'milestone_branch') return undefined;
  const { branch } = await ensureMilestoneBranch(conn, worktrees, target.milestone);
  return revParse(worktrees.project.repoDir, `refs/heads/${branch}`);
}

/**
 * A delivery build or repair: refused when it changed nothing, else its work committed, so the branch tip is what it built.
 * A `local` turn's commits (the agent's own, or made here) were built on this copy's setup, so they owe no new one; a
 * worker's adopted commits stay owed until something here uses them.
 */
async function commitBuild(
  worktrees: Worktrees, build: Worktree, { sliceId, step }: StepContext, title: string, local: boolean,
): Promise<Pick<StepResult, 'outcome' | 'summary' | 'headCommit' | 'worktreeId'>> {
  const changed = await worktrees.changedFiles(build);
  if (changed.length === 0) return { outcome: 'failed', summary: `Step ${step.step_name} made no changes: an empty build is not a build` };
  await worktrees.commitPending(build, sliceCommitMessage(title, sliceId));
  if (local) await worktrees.checkpointSetup(build);
  const headCommit = await revParse(build.path, 'HEAD');
  return { outcome: 'succeeded', summary: `${changed.length} files changed, committed at ${headCommit.slice(0, 12)}`, headCommit, worktreeId: build.id };
}

/** A review's outcome: it passes only on the verdict its reviewer recorded, with its own summary (which ending the step writes back over the dispatch) and findings. */
export function reviewResult(store: RuntimeStore, dispatchId: string): Pick<StepResult, 'outcome' | 'verdict' | 'summary' | 'findings' | 'failureKind'> {
  const recorded = store.recordedVerdict(dispatchId);
  if (!recorded) return { outcome: 'failed', summary: 'The reviewer gave no verdict', failureKind: 'no_verdict' };
  return { ...recorded, outcome: 'succeeded', summary: recorded.summary ?? `Reviewer: ${recorded.verdict}` };
}

const seconds = (durationMs: number): string => `${Math.max(1, Math.round(durationMs / 1000))} s`;

/** How long each project check's newest recent passing run took, as a sentence; '' when none has passed recently (`RECENT_PASSING_DURATIONS`). */
function currentDurations(conn: SqlConnection, checks: readonly ProjectCheck[]): string {
  const rows = conn.prepare(RECENT_PASSING_DURATIONS).all() as { command: string; cwd: string; durationMs: number }[];
  const took = checks.flatMap((check) => {
    const run = rows.find((row) => row.command === check.command && row.cwd === check.cwd);
    return run ? [`${checks.length === 1 ? '' : `\`${formatCheckLabel(check)}\` `}${seconds(run.durationMs)}`] : [];
  });
  return took.length === 0 ? '' : `Recent passing run took ${took.join(', ')}; do not make it slower without need. `;
}

/** The run's enabled workflow steps, or null when its snapshot is unreadable or has none. */
function runSteps(conn: SqlConnection, runId: string): WorkflowStep[] | null {
  const row = conn.prepare('SELECT pipeline_json AS pipelineJson FROM runs WHERE id = ?').get(runId) as { pipelineJson: string | null } | undefined;
  try {
    const parsed = JSON.parse(row?.pipelineJson ?? 'null') as { steps?: WorkflowStep[] } | null;
    return Array.isArray(parsed?.steps) ? enabledSteps({ steps: parsed.steps }) : null;
  } catch {
    return null;
  }
}

/** When the project check runs for a slice: at the merge step, or not at all when that step's checks are off. */
type CheckTiming = 'at_merge' | 'off';

/**
 * When the run's workflow runs the project check: at the merge step unless its `checkBeforeMerge` is off. An unreadable or
 * step-less snapshot counts as checking at Merge, the default.
 */
function checkTiming(conn: SqlConnection, runId: string): CheckTiming {
  const steps = runSteps(conn, runId);
  if (steps === null) return 'at_merge';
  const merge = steps.find((step) => step.step_type === 'merge');
  return merge !== undefined && merge.checkBeforeMerge !== false ? 'at_merge' : 'off';
}

const CHECK_WHEN: Readonly<Record<CheckTiming, string>> = {
  at_merge: 'at Merge, not right after your turn',
  off: 'never on this workflow: checks are off at Merge',
};

/** What a build or repair is told about the project check: when Relay runs the whole of it (at Merge, or not at all), so the Coder runs only what it touched. */
function checkBoundary(conn: SqlConnection, runId: string): string {
  const checks = readProjectChecks(conn);
  const labels = checks.map((check) => `\`${formatCheckLabel(check)}\``).join(', ');
  const when = CHECK_WHEN[checkTiming(conn, runId)];
  const named = checks.length === 0 ? '' : `The project ${checks.length === 1 ? `check is ${labels}; Relay runs it` : `checks are ${labels}; Relay runs them`} ${when}. ${currentDurations(conn, checks)}`;
  return `\n\n${named}Run only the targeted checks for the files you changed: never the full project check, a full build, lint or dead-code run, and never in a throwaway worktree.`;
}

const NO_PASSING_CHECK = 'none has passed yet';

/** The slice's latest passing check run(s) as a review reads them: each check's label, with its counts when they were read and how long it took. */
function latestPassing(conn: SqlConnection, sliceId: string): string {
  const rows = conn.prepare(LATEST_PASSING_CHECKS).all(sliceId) as { command: string; cwd: string; countsKnown: number; passed: number; failed: number; durationMs: number }[];
  const counts = (row: (typeof rows)[number]): string => {
    const parts = [
      ...(row.countsKnown === 1 ? [`${row.passed} passed, ${row.failed} failed`] : []),
      ...(row.durationMs > 0 ? [`took ${seconds(row.durationMs)}`] : []),
    ];
    return parts.length === 0 ? '' : ` (${parts.join('; ')})`;
  };
  const [only] = rows;
  if (rows.length === 0 || !only) return NO_PASSING_CHECK;
  if (rows.length === 1) return `passed${counts(only)} with \`${formatCheckLabel(only)}\``;
  return `passed: ${rows.map((row) => `\`${formatCheckLabel(row)}\`${counts(row)}`).join('; ')}`;
}

/** What a review with no passing check run is told about the project check, when it has not run yet because it runs later or never. */
const REVIEW_CHECK_LINE: Readonly<Record<CheckTiming, string>> = {
  at_merge: 'Project check: runs in the Merge step after review approval. Do not block approval waiting for a recorded project check run, and treat check-only acceptance items as verified at Merge.',
  off: 'Project check: off on this workflow (checks are off at Merge), so Relay never runs it. Do not block approval waiting for a recorded project check run, but do not treat check-only acceptance items as verified: judge them from the diff and the code.',
};

/** What Relay already verified for a review, so the reviewer reads the change instead of re-running the checks. */
function reviewContext(conn: SqlConnection, context: StepContext, reviewed: ReviewScope | undefined): string {
  const lines = ['Already verified by Relay:'];
  if (reviewed) {
    lines.push(`Base commit: ${reviewed.baseCommit}`);
    const { changedFiles } = reviewed;
    if (changedFiles === undefined) lines.push('Changed files: they could not be listed; inspect the diff from the base commit directly.');
    else lines.push(changedFiles.length === 0 ? 'Changed files: none' : `Changed files:\n${changedFiles.map((file) => `- ${file}`).join('\n')}`);
  }
  const latest = latestPassing(conn, context.sliceId);
  const timing = latest === NO_PASSING_CHECK ? checkTiming(conn, context.runId) : null;
  lines.push(timing === null ? `Latest project check: ${latest}` : REVIEW_CHECK_LINE[timing]);
  if (reviewed?.rereview) lines.push(rereviewSection(reviewed.rereview));
  else if (reviewed?.scopeWarnedFiles && reviewed.scopeWarnedFiles.length > 0) lines.push(scopeWarningsSection(reviewed.scopeWarnedFiles));
  lines.push(timing === 'off'
    ? 'Review the diff and read the code. Do not re-run the full project check, builds or linters.'
    : 'Review the diff and read the code. Do not re-run checks, builds, linters or tests: Relay runs them.');
  return lines.join('\n');
}

const NO_TOOLS_HERE = "The project's own tools are not set up on this computer: do not try to build, test or install anything. Relay runs the project check afterwards on a computer that has them.";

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
function doneLine(output: StepOutputKind | undefined, builds: boolean, quick: boolean): string {
  const kind = output ?? (builds ? 'code' : 'report');
  const end = quick ? 'When you are done, end your reply' : TICK_TASKS;
  if (kind === 'code' || kind === 'verdict') return builds ? `${end}: Relay commits and checks what you leave.` : `${end}.`;
  return OUTPUT_DONE[kind];
}

/** A step's playbook brief, as a section of its task; '' when it has none. */
export const briefOf = (step: Pick<WorkflowStep, 'brief'>): string => (step.brief === undefined ? '' : `\n\nThis step's brief:\n${step.brief}`);

/** What a reviewer is asked: the change against the plan (a quick task's intent), then one verdict. */
function reviewTask(conn: SqlConnection, context: StepContext, quick: boolean, reviewed: ReviewScope | undefined): string {
  const decisions = context.decisions.map((d) => `${d.n}. ${d.sentence} (${d.reason})`).join('\n') || 'None recorded.';
  const against = quick ? "the task's intent above." : `the slice's plan and the milestone's decisions:\n${decisions}`;
  const rulings = quick ? '' : ' and your ruling on each acceptance check in `checks` (checkId, met, reason)';
  const paired = pairedWorkOf(conn, context.sliceId);
  const talk = paired ? pairingMessages(conn, paired.sessionId) : '';
  return `Review the change in this folder against ${against}${briefOf(context.step)}${talk ? `\n\n${talk}` : ''}\n\n${reviewContext(conn, context, reviewed)}\n\n`
    + 'Then give exactly one verdict with the relay `verdict` tool: approve, approve_with_fixes, changes_needed or needs_decision, '
    + `with your \`summary\`, each of your \`findings\` (text, file, line, severity, defectClass)${rulings}. `
    + 'When no checks are unmet, reuse a prior defectClass only for the same failure and give each distinct "must" failure its own slug, even in the same file. '
    + 'Optionally add up to 5 \`lookClosely\` hunks (file, line, note) the owner should read closely.';
}

/** What a model step is asked to do, with its playbook brief, ending with how it says it is done: a `verdict`, or what its output names. `onto` is what a rebase repair's build was replayed onto. */
export function stepTask(
  deps: Pick<LiveDeps, 'conn' | 'blobs'>, context: StepContext, builds: boolean, buildFiles: readonly string[] = [], reviewed?: ReviewScope, onto?: RecoveryOnto,
): string {
  const { conn } = deps;
  const { step } = context;
  const brief = briefOf(step);
  // A quick task is its plain intent: it has no milestone decisions, plan tasks or acceptance checks to speak of.
  const quick = readSliceDelivery(conn, context.sliceId)?.intent != null;
  if (step.step_type === 'review') return reviewTask(conn, context, quick, reviewed);
  const done = doneLine(step.output, builds, quick);
  if (step.step_name === REPLAN) {
    return `This slice's work in this folder failed and its repairs ran out. ${lastFailure(deps, context.runId).why}\n\nWork out why, and a better approach. `
      + 'Change nothing: end your reply with the revised approach, step by step. The slice is then built again from its plan, following it.';
  }
  const replanned = (conn.prepare(REPLAN_NOTES).get(context.runId) as { summary: string | null } | undefined)?.summary;
  const notes = replanned ? `\n\nA first attempt failed and the slice was replanned. Follow the revised approach:\n${replanned}` : '';
  const boundary = builds ? checkBoundary(conn, context.runId) + setupNote(conn) : '';
  const feedback = ownerFeedback(conn, context.runId);
  const asked = ownerAsk(feedback);
  if (step.step_type !== 'repair') return `Do step "${step.step_name}" of this slice in this folder.${brief}${asked}${notes}${boundary}\n\n${done}`;
  return repairTask(deps, context, feedback, buildFiles, { rebased: onto ? `It was replayed onto the latest ${branchWords(onto).branch}, where its tests now fail: fix it there. ` : '', brief, asked, notes, boundary, done });
}

/** Tells a builder how its folder was set up, so it can run that again after changing dependencies. */
function setupNote(conn: SqlConnection): string {
  const { workspaceCommand } = readSetup(conn);
  return workspaceCommand === null ? '' : `\n\nThis folder was set up by the project's Workspace setup command, \`${workspaceCommand}\`: run it again if you change dependencies.`;
}

type OwnerFeedback = { kind: 'gate_changes_requested' | 'owner_feedback'; note: string };

/** Prompt for a repair step: gate change requests stand on the owner's note alone, without stale pre-gate failure context. */
function repairTask(
  deps: Pick<LiveDeps, 'conn' | 'blobs'>, context: StepContext, feedback: OwnerFeedback | null, buildFiles: readonly string[],
  sections: { rebased: string; brief: string; asked: string; notes: string; boundary: string; done: string },
): string {
  const { why, findings } = feedback?.kind === 'gate_changes_requested' ? { why: '', findings: [] } : lastFailure(deps, context.runId);
  const apply = findings.length > 0 ? `\n\nApply each of the reviewer's findings:\n${findings.map((finding) => `- ${finding}`).join('\n')}` : '';
  const scope = buildFiles.length > 0
    ? `\n\nThis slice's build changed these files:\n${buildFiles.map((file) => `- ${file}`).join('\n')}\nKeep the repair to them, the paths the plan names and the paths the failure or the owner's feedback names. `
      + 'Do not edit unrelated tests to make them pass: timeout/flaky or unreviewed test edits are reverted, and any out-of-scope edit is flagged for the reviewer.'
    : '';
  const { rebased, brief, asked, notes, boundary, done } = sections;
  const lead = `${rebased}${why}`.trimEnd();
  return `Repair this slice's work in this folder.${lead ? ` ${lead}` : ''}${brief}${apply}${asked}${scope}${notes}${boundary}\n\n${done}`;
}

/** What a delivery step is handed and from which step: the build's work to a review, a failure or the owner's note to a repair, else the plan. */
function handoffOf(conn: SqlConnection, context: StepContext): { kind: DispatchHandoffKind; fromStep: string | null } {
  const { step_type: type } = context.step;
  const stepBefore = (sql: string): string | null => (conn.prepare(sql).get(context.runId) as { step: string } | undefined)?.step ?? null;
  if (type === 'review') return { kind: 'build_to_review', fromStep: stepBefore(BUILT_BEFORE) };
  const feedback = type === 'repair' || type === 'agent' ? ownerFeedback(conn, context.runId) : null;
  if (feedback) return { kind: 'gate_note', fromStep: null };
  return type === 'repair' ? { kind: 'review_to_repair', fromStep: stepBefore(LAST_FAILURE) } : { kind: 'plan', fromStep: null };
}

/** The owner's pending feedback for the run's next build or repair (null when none). */
function ownerFeedback(conn: SqlConnection, runId: string): OwnerFeedback | null {
  const row = conn.prepare(OWNER_FEEDBACK).get(runId) as { kind: OwnerFeedback['kind']; note: string | null } | undefined;
  return row?.note ? { kind: row.kind, note: row.note } : null;
}

/** The owner's pending feedback as the step prompt's paragraph asking for it ('' when none). */
const ownerAsk = (feedback: OwnerFeedback | null): string =>
  (feedback ? `\n\nThe owner reviewed this slice and asked for these changes. Make them:\n${feedback.note}` : '');

/**
 * Why the run's latest step failed, and the reviewer's findings when it was a review. A failed check's `last_error` keeps
 * only a 4 KB failure-aware excerpt of its output, and its blob a larger (12 KB) one: so each failing check's blob adds
 * the failing lines the shorter excerpt lost to `why`, and every path it names to `failurePaths`. A subfolder check's paths
 * are relative to its folder, so they are also named from the repository root, as the scope guard compares them.
 */
function lastFailure(
  { conn, blobs }: Pick<LiveDeps, 'conn' | 'blobs'>, runId: string,
): { why: string; findings: string[]; failureKind: FailureKind | null; failurePaths: string[] } {
  const last = conn.prepare(LAST_FAILURE).get(runId) as { id: string; step: string; error: string; findings: string | null; failureKind: FailureKind | null } | undefined;
  const findings = JSON.parse(last?.findings ?? '[]') as string[];
  const outputs = last ? failedCheckOutputs(conn, blobs, last.id) : [];
  const excerpt = failingExcerpts(outputs, last?.error ?? '');
  const why = last ? `Step ${last.step} failed: ${last.error}${excerpt ? `\nFailing lines from the check's full output:\n${excerpt}` : ''}` : 'Its last check failed.';
  const paths = pathsIn([why, ...findings, ...outputs.map(({ output }) => output)].join('\n'));
  const rooted = outputs.flatMap(({ check, output }) => pathsIn(output).map((path) => rootedPath(check.cwd, path)));
  return { why, findings, failureKind: last?.failureKind ?? null, failurePaths: [...new Set([...paths, ...rooted])] };
}

/** The full output of each of dispatch `dispatchId`'s failed checks, in order; none when it ran none or their blobs are gone (the error's tail then stands alone). */
function failedCheckOutputs(conn: SqlConnection, blobs: Pick<BlobStore, 'read'>, dispatchId: string): { check: ProjectCheck; output: string }[] {
  const rows = conn.prepare(FAILED_CHECK_OUTPUTS).all(dispatchId) as { cwd: string; command: string; hash: string }[];
  return rows.flatMap(({ cwd, command, hash }) => {
    const output = keptOutput(blobs, hash);
    return output === null ? [] : [{ check: { cwd, command }, output }];
  });
}

/** The failing lines of each check's output that `shown` (the error's tail) does not already hold, within `EXCERPT_MAX_CHARS` in all; a check is named when it is not the lone root one. */
function failingExcerpts(outputs: readonly { check: ProjectCheck; output: string }[], shown: string): string {
  const room = Math.floor(EXCERPT_MAX_CHARS / Math.max(1, outputs.length));
  const named = outputs.length > 1 || outputs.some(({ check }) => check.cwd !== '.');
  return outputs.flatMap(({ check, output }) => {
    const lines = failingExcerpt(output, shown, room);
    return lines === '' ? [] : [named ? `[${check.cwd}] ${check.command}\n${lines}` : lines];
  }).join('\n');
}

/** The distinct failing lines of `output` that `shown` (the error's tail) does not already hold, up to `room` characters. */
function failingExcerpt(output: string, shown: string, room: number): string {
  const lines: string[] = [];
  let size = 0;
  for (const line of new Set(output.split('\n').map((each) => each.trimEnd()))) {
    if (!FAILING_LINE.test(line) || shown.includes(line)) continue;
    size += line.length + 1;
    if (size > room) break;
    lines.push(line);
  }
  return lines.join('\n');
}

/** A recovery target as its Coder's prompt names it, and the changes already there that the Coder must keep. */
const branchWords = (onto: RecoveryOnto): { branch: string; changes: string } =>
  (onto === 'main' ? { branch: 'main branch', changes: 'main\'s changes' }
    : onto === 'the pull request branch' ? { branch: 'pull request branch', changes: 'that branch\'s changes (the pull request\'s own work)' }
    : { branch: 'milestone branch', changes: 'that branch\'s changes (work from sibling slices)' });

/** What a Coder resolving a merge conflict with what its build was replayed `onto` is asked to do. */
function resolveTask(conflicted: readonly string[], onto: RecoveryOnto): string {
  const { branch, changes } = branchWords(onto);
  return `This slice's work was squashed and replayed onto the latest ${branch}, and it conflicts there. Resolve the conflicts in these files, `
    + `keeping both ${changes} and this slice's intent:\n${conflicted.map((file) => `- ${file}`).join('\n')}\n\n`
    + 'Remove every conflict marker. Change nothing else, and do not commit: Relay checks for leftover conflicts, commits and tests what you leave, '
    + 'and rolls everything back if it is not resolved.';
}

/**
 * What git says the build committed, for the two steps that need it: a repair's expected scope, and the change a
 * review is shown. Every other step (and a conflict resolution) asks git nothing.
 */
async function buildScope(
  { conn }: LiveDeps, { step, runId }: StepContext, build: Worktree | undefined, writable: Worktree | undefined, conflicted: boolean, route: StepSlotConfig,
): Promise<{ buildFiles: readonly string[]; reviewed: ReviewScope | undefined }> {
  if (conflicted || !build || (step.step_type !== 'repair' && step.step_type !== 'review')) return { buildFiles: [], reviewed: undefined };
  const committed = await committedFiles(build);
  if (step.step_type === 'repair') return { buildFiles: writable ? committed ?? [] : [], reviewed: undefined };
  return { buildFiles: [], reviewed: await reviewScopeOf(conn, runId, build, step, route, committed) };
}

/** The `ReviewScope` for a review step: Round 1 carries pre-review scope warnings directly, Round 2+ inside `rereview`. */
async function reviewScopeOf(
  conn: SqlConnection, runId: string, build: Worktree, step: WorkflowStep, route: StepSlotConfig, changedFiles: readonly string[] | undefined,
): Promise<ReviewScope> {
  const { round, previous, scopeWarnedFiles } = loadReviewHistory(conn, runId, reviewerCount(step) > 1 ? route : undefined);
  const repairFiles = previous?.reviewedCommit ? await changedPaths(build.path, previous.reviewedCommit, 'HEAD').catch(() => undefined) : undefined;
  const rereview = previous ? { round, previous, repairFiles, scopeWarnedFiles } : undefined;
  return { baseCommit: build.baseCommit, changedFiles, ...(previous ? {} : { scopeWarnedFiles }), rereview };
}

/** The files the build committed over its base (what a repair is to stay within, and what a review reads), or undefined when git cannot list them. */
const committedFiles = (build: Worktree): Promise<readonly string[] | undefined> => changedPaths(build.path, build.baseCommit, 'HEAD').catch(() => undefined);

/** The build worktree a build or repair turn writes in, with the commit it was at before the turn. */
type TurnBuild = Worktree & { readonly preTurnHead: string };

/**
 * What a finished turn did: a resolution only says it ended (its caller checks and commits what it left, which may
 * still hold conflicts); a build or repair is committed (a repair checked for scope first); anything else is judged
 * on its verdict.
 */
async function turnOutcome(
  deps: LiveDeps, context: StepContext, source: StepSource,
  { builds, buildFiles, conflicted, local }: { builds: TurnBuild | undefined; buildFiles: readonly string[]; conflicted: readonly string[] | undefined; local: boolean },
): Promise<Pick<StepResult, 'outcome' | 'summary' | 'verdict' | 'findings' | 'headCommit' | 'worktreeId' | 'failureKind' | 'scopeWarning'>> {
  if (conflicted) return { outcome: 'succeeded' };
  if (builds) return finishBuild(deps, builds, context, source, { buildFiles, local });
  return context.step.step_type === 'review' ? reviewResult(new RuntimeStore(deps.conn), context.dispatchId) : { outcome: 'succeeded' };
}

/** The files a repair turn changed: those it committed since `preTurnHead`, its uncommitted tracked edits and new untracked files. */
async function repairedFiles({ path, preTurnHead }: TurnBuild): Promise<string[]> {
  const committed = await changedPaths(path, preTurnHead, 'HEAD');
  const pending = await changedPaths(path, 'HEAD');
  const untracked = (await runGit(path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  return [...new Set([...committed, ...pending, ...untracked])].sort();
}

/** Failure context passed to `checkRepairScope`: gate change requests use only paths from the owner's note and never inherit stale pre-gate check failures. */
function repairScopeFailure(
  deps: Pick<LiveDeps, 'conn' | 'blobs'>, runId: string, feedback: OwnerFeedback | null,
): Pick<ScopeInput, 'failurePaths' | 'failureKind' | 'failureText'> {
  if (feedback?.kind === 'gate_changes_requested') {
    return { failurePaths: pathsIn(feedback.note), failureKind: null, failureText: '' };
  }
  const failure = lastFailure(deps, runId);
  const feedbackPaths = feedback ? pathsIn(feedback.note) : [];
  return { failurePaths: [...failure.failurePaths, ...feedbackPaths], failureKind: failure.failureKind, failureText: failure.why };
}

/** Whether the run's snapshotted workflow has an enabled `review` step to audit out-of-scope repair edits. */
function hasEnabledReview(pipelineJson: string | null): boolean {
  if (!pipelineJson) return false;
  try {
    const parsed = JSON.parse(pipelineJson) as { steps?: WorkflowStep[] };
    return Array.isArray(parsed.steps) && enabledSteps({ steps: parsed.steps }).some((step) => step.step_type === 'review');
  } catch {
    return false;
  }
}

/**
 * A delivery build or repair's end. A repair that changed nothing in its turn fails. A repair's changes, committed during its turn or not, are checked against the
 * slice's scope first (`checkRepairScope`): a repair that blocks (timeout/flaky test edits, or any unrelated edit when
 * the workflow has no enabled `review` step) has its commits and edits rolled back and fails as `scope_violation`; any
 * other out-of-scope edit is committed with a `scopeWarning` so the reviewer audits it.
 */
async function finishBuild(
  deps: LiveDeps, build: TurnBuild, context: StepContext, source: StepSource, { buildFiles, local }: { buildFiles: readonly string[]; local: boolean },
): Promise<Pick<StepResult, 'outcome' | 'summary' | 'headCommit' | 'worktreeId' | 'failureKind' | 'scopeWarning'>> {
  if (context.step.step_type !== 'repair') return commitBuild(deps.worktrees, build, context, source.title, local);
  // Judged on this turn alone: the slice's earlier files would make an idle repair look like work, and be checked again.
  const changed = await repairedFiles(build);
  if (changed.length === 0) return { outcome: 'failed', summary: `Step ${context.step.step_name} made no changes: there is nothing new to check`, failureKind: 'empty_build' };
  const ruling = checkRepairScope({
    changed, buildFiles, planPaths: pathsIn(source.plan),
    auditor: hasEnabledReview(source.pipelineJson) ? 'review' : 'none',
    ...repairScopeFailure(deps, context.runId, ownerFeedback(deps.conn, context.runId)),
  });
  if (ruling.kind === 'block') {
    // `-B` also brings the build's branch back should the turn have committed on it and then switched away.
    await runGit(build.path, ['checkout', '--force', '--quiet', ...(build.branch ? ['-B', build.branch] : ['--detach']), build.preTurnHead]);
    await runGit(build.path, ['clean', '-fd', '--quiet']);
    return { outcome: 'failed', summary: `${ruling.reason}; its edits were reverted`, failureKind: 'scope_violation' };
  }
  const committed = await commitBuild(deps.worktrees, build, context, source.title, local);
  return ruling.kind === 'warn' && committed.outcome === 'succeeded' ? { ...committed, scopeWarning: ruling.unrelated } : committed;
}

/** The release steps: notes from the milestone, the project check on the repository, the publish through the deployment target. */
function releaseAdapters(deps: LiveDeps): Required<ReleaseAdapters> {
  const { conn, worktrees } = deps;
  return {
    notes: async (context) => {
      const { releaseId, signal } = context;
      await pinDeployment(deps, releaseId);
      const draft = await releaseNotes(conn, worktrees.project.repoDir, releaseId, signal);
      const written = await agentNotes(deps, context, draft);
      recordNotesModel(conn, releaseId, written?.model ?? null);
      return { version: draft.version, baseVersion: draft.baseVersion, notes: written?.notes ?? draft.notes };
    },
    async check({ releaseId, runId, step, signal, heartbeat }) {
      const store = new ReleaseStore(conn);
      const row = conn.prepare('SELECT commit_id AS commitId FROM releases WHERE id = ?').get(releaseId) as { commitId: string | null } | undefined;
      // A retried release's images are already planned at a head; otherwise the main branch's head as it stands now.
      const commitId = row?.commitId ?? store.publishPlan(releaseId)?.headCommitId ?? await worktrees.mainHead();
      // The check runs on a clean checkout of the release's commit (its dependencies installed), never the repository folder's working tree.
      const ran = await withCleanTree(worktrees, runId, commitId, true, (tree) => runCheck(deps, tree.path, signal, heartbeat, undefined, { checkNames: step.checkNames }))
        .catch((error: unknown) => {
          if (error instanceof SetupError) throw new Error(setupFailure(error));
          throw error;
        });
      if (!ran.passed) {
        const parsed = parseSurfaceDetails(ran.summary);
        const sentence = oneLine(parsed.sentence) || 'Release checks failed';
        const detail = parsed.details === null ? undefined : stripAnsi(parsed.details);
        throw new Error(encodeSurfaceDetails(sentence, detail, parsed.highlights));
      }
      // What passed is what the gate plans and the publish ships, however far main moves meanwhile.
      signal.throwIfAborted();
      conn.transaction(() => store.pin(releaseId, { commitId }, deps.now()));
    },
    publish: { publish: async (request) => {
      try {
        return await publishRelease(deps, request);
      } catch (error) {
        if (error instanceof ProblemError || error instanceof VersionTakenError) throw error;
        if (error instanceof SetupError) throw new Error(setupFailure(error));
        const raw = stripAnsi(reasonOf(error));
        if (!(error instanceof PublishFailure)) {
          throw new Error(withDetails(renderSurface({ code: 'release.publish_failed' }).title, raw));
        }
        const { sentence, details, highlights } = parseSurfaceDetails(raw);
        const lines = highlights.length ? highlights : extractHighlights(error.output ?? details ?? '');
        throw new Error(encodeSurfaceDetails(oneLine(sentence), details?.slice(-OUTPUT_TAIL), lines));
      }
    } },
    prepareGate: (release, baseCommitId) => gateFacts(deps, release.id, baseCommitId),
  };
}

/**
 * What the gate plans a release's images by: the deployment it pinned, its head commit, the files changed since the last
 * shipped release (`--no-renames`, so a moved file counts at both paths) and the registry's answer over `host.release.probe`
 * (the host holds the credentials). Null when the deployment has no companion images.
 */
async function gateFacts(deps: LiveDeps, releaseId: string, baseCommitId: string | null): Promise<GateFacts | null> {
  const { conn, worktrees, bridge } = deps;
  // A held release whose retry unpinned its recipe takes the project's current one again, as its publish would.
  await pinDeployment(deps, releaseId);
  const commit = conn.prepare('SELECT commit_id AS commitId FROM releases WHERE id = ?').get(releaseId) as { commitId: string | null } | undefined;
  const headCommitId = commit?.commitId ?? await worktrees.mainHead();
  // Read after the last await: the caller snapshots the plan's basis right after this returns, so a deployment saved meanwhile
  // is seen by both and the plan is never made from one recipe and saved against another.
  const row = conn.prepare('SELECT target FROM releases WHERE id = ?').get(releaseId) as { target: string } | undefined;
  const target = parsePinnedDeployment(row?.target ?? null);
  if (!('registry' in target) || !target.companions?.length) return null;
  const { registry } = target;
  const connectionId = target.integrationKey === 'docker-registry' ? target.connectionId : undefined;
  return {
    target, headCommitId,
    readHeadFile: (path) => runGit(worktrees.project.repoDir, ['cat-file', 'blob', `${headCommitId}:${path}`], AbortSignal.timeout(5000))
      .catch(() => null),
    changedFiles: () => (baseCommitId === null ? Promise.resolve([]) : changedPaths(worktrees.project.repoDir, baseCommitId, headCommitId)),
    changedFilesByBase: (base) => changedPaths(worktrees.project.repoDir, base, headCommitId),
    probe: async (targets) => {
      if (!bridge) throw problem('docker_helper_not_set_up', undefined, 'The registry is asked through relay-docker, which this engine cannot reach');
      return (await bridge.host('host.release.probe', { registry, ...(connectionId ? { connectionId } : {}), targets })).results;
    },
  };
}

/** Keeps who wrote the release's notes (`$.notesSource` and `$.notesModel`), leaving an owner edit untouched. */
function recordNotesModel(conn: SqlConnection, releaseId: string, model: string | null): void {
  const data = "CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END";
  const next = model === null
    ? `json_set(json_remove(${data}, '$.notesModel'), '$.notesSource', 'deterministic')`
    : `json_set(${data}, '$.notesSource', 'agent', '$.notesModel', ?)`;
  conn.transaction(() => {
    const { changes } = conn.prepare(`UPDATE releases SET data_json = ${next} WHERE id = ? AND coalesce((${data}) ->> '$.notesSource', '') <> 'owner'`)
      .run(...(model === null ? [releaseId] : [model, releaseId]));
    if (changes !== 0) conn.changed('releases', releaseId);
  });
}

/**
 * The release notes as the configured `release_notes` step's model writes them from the structured `draft` and the step's
 * brief: its last message. Null (the draft stands) when no model can run the step now or its turn fails; an abort is never
 * swallowed, so a reaped dispatch stays reaped.
 */
async function agentNotes(deps: LiveDeps, context: ReleaseStepContext, draft: { notes: string; version: string }): Promise<{ notes: string; model: string } | null> {
  const { signal } = context;
  signal.throwIfAborted();
  const snap = deps.snapshots();
  const availability = availabilityOf(snap, deps.now());
  if (!availability) return null;
  const routed = routeStep({ workflowSlug: 'release', step: context.step, tried: [], excluded: [] }, availability);
  if (routed.kind === 'hold') return null;
  const { route } = routed;
  const launch = runnerLaunch(route.runner, availability.subscriptions, secretEnvFor(snap.secrets, route.runner));
  if (typeof launch === 'string') return null;
  const sessionId = randomUUID();
  const agent = stepIdentity(context.step);
  try {
    return await withLease(deps.leases, 'agent', context.releaseId, async ({ budget }) => {
      const acp = await AcpSession.start({
        conn: deps.conn, blobs: deps.blobs, spawn: deps.spawn, tools: deps.tools, toolBridge: launch.toolBridge, route, now: deps.now, cwd: deps.worktrees.project.repoDir, env: launch.launch.env,
        dialect: dialectFor(launch.providerKey), agentName: agent.name, command: [launch.launch.command, ...launch.launch.args],
        caller: { role: 'worker', sessionId, dispatchId: context.dispatchId as DispatchId }, ...(budget ? { budget } : {}),
        ...sessionHooks(deps),
      }, signal);
      return whileSession(acp, signal, async () => {
        const task = `Write the release notes for ${draft.version}. The slices it ships, as Relay lists them:\n\n${draft.notes}${briefOf(context.step)}`;
        const end = await acp.prompt(await promptOf(deps, { sessionId, instructions: agent.instructions, task }), 'step');
        signal.throwIfAborted(); // an abort kills the runner, which ends the turn as failed: that is an abort, not a fallback
        if (end.state === 'failed') return null;
        const notes = lastWords(new ChatReads(deps.conn, (hash) => deps.blobs.read(hash)), sessionId);
        return notes ? { notes, model: route.model } : null;
      });
    }, signal);
  } catch (error) {
    signal.throwIfAborted();
    console.error(`relay-engine: release notes of ${context.releaseId} fall back to the structured draft:`, error);
    return null;
  }
}

/**
 * The commit a release's publish ships: its stored pin, else the head its gate planned the companion images at, else null
 * (no plan: the caller takes the main branch's head). A stored pin that is not the plan's head means the plan describes other
 * code than would be tagged, so the publish refuses rather than skip an image that changed in between.
 */
function publishCommit(pinned: string | null, plan: PublishPlan | null): string | null {
  if (plan === null) return pinned;
  if (pinned !== null && pinned !== plan.headCommitId) {
    throw new Error(withDetails(
      'The release commit no longer matches its image plan. Plan the images again before publishing.',
      `Pinned commit ${pinned}; image plan commit ${plan.headCommitId}`,
    ));
  }
  return plan.headCommitId;
}

const RELEASE_OF_KEY = `SELECT id, commit_id AS commitId,
    CASE WHEN json_valid(data_json) THEN data_json ->> '$.versionSource' END AS versionSource,
    CASE WHEN json_valid(data_json) THEN data_json ->> '$.publishPhase' END AS phase
  FROM releases WHERE idempotency_key = ?`;

type PublishedRow = { readonly id: string; readonly commitId: string | null; readonly versionSource: string | null; readonly phase: string | null };

/**
 * The version a publish ships: one Relay chose moves past a version taken meanwhile, but the owner's is refused, so the
 * release is held for them to choose again. A version taken at `git` also clears that phase: the tag is not this release's and
 * images are pushed only after it, so nothing is out and the version must not stay frozen on a name it can never have.
 */
async function publishVersion({ conn, worktrees, now }: LiveDeps, store: ReleaseStore, row: PublishedRow, request: PublishRequest): Promise<string> {
  const claim = { releaseId: row.id, idempotencyKey: request.idempotencyKey };
  const { repoDir } = worktrees.project;
  if (row.versionSource !== 'owner') return ensureVersionFree(conn, repoDir, request.version, claim, request.signal);
  try {
    return await ownerVersion(conn, repoDir, request.version, claim, request.signal);
  } catch (error) {
    // A check that failed (git, the database) says nothing about the version, so the phase stands.
    if (row.phase === 'git' && error instanceof VersionTakenError) conn.transaction(() => store.setPhase(row.id, null, now()));
    throw error;
  }
}

/**
 * Publishes the release through the target it pinned: its version checked free once more (`publishVersion`) and its
 * commit pinned (the commit its image plan was made at, else the main branch's head, the first time), each kept on the release before anything is published, so a
 * resume publishes the same version from the same commit. Each phase it enters is recorded (`publishPhase`) and cleared
 * only when the release is released.
 */
async function publishRelease(deps: LiveDeps, request: PublishRequest): Promise<{ version: string; commitId: string | null }> {
  const { conn, worktrees, now } = deps;
  const row = conn.prepare(RELEASE_OF_KEY).get(request.idempotencyKey) as PublishedRow | undefined;
  if (!row) throw problem('release_missing', undefined, `No release ${request.idempotencyKey}`);
  const store = new ReleaseStore(conn);
  await pinDeployment(deps, row.id);
  const target = pinnedDeployment(conn, request.idempotencyKey);
  const handler = handlerFor(target);
  // Resolved before the version check or any publish work, so a pin that disagrees with the plan fails with nothing started.
  const commitId = handler.pinsCommit(target) ? publishCommit(row.commitId, store.publishPlan(row.id)) ?? await worktrees.mainHead() : row.commitId;
  const version = await publishVersion(deps, store, row, request);
  conn.transaction(() => store.pin(row.id, { version, ...(commitId ? { commitId } : {}) }, now()));
  const onPhase = (phase: PublishPhase, detail?: string | null): void => conn.transaction(() => store.setPhase(row.id, phase, now(), detail));
  // A release with companion images keeps each image's digest as it is pushed, so a retry after a partial push resumes from the failed one.
  const plan = store.publishPlan(row.id);
  const images = plan === null ? {} : {
    publishPlan: plan, publishedImages: store.publishedImages(row.id),
    onImagePublished: (image: PublishedImage): void => conn.transaction(() => store.recordPublishedImage(row.id, image, now())),
  };
  // The phase stays recorded after the publish returns: only the release's own atomic end (`ReleaseStore.release`) clears it, so a
  // release whose later step fails or is reaped is still known to be past the point of no return.
  return handler.publisher(deps, target).publish({ ...request, version, commitId, releaseId: row.id, onPhase, ...images });
}

/**
 * Resolves the project's deployment target once, when the release is prepared (before its gate), and keeps it as the
 * release's `target`: the publish runs through that target, whatever the binding or repository holds by then. Throws
 * `UnreadableTargetError` when the target already pinned is not a whole one.
 */
async function pinDeployment(deps: LiveDeps, releaseId: string): Promise<void> {
  const row = deps.conn.prepare('SELECT target FROM releases WHERE id = ?').get(releaseId) as { target: string } | undefined;
  if (!row) return;
  if (row.target.startsWith('{')) {
    parsePinnedDeployment(row.target); // throws when unreadable, so the first step to pin fails rather than the publish
    return;
  }
  const suggested = JSON.stringify(await deps.deployment());
  // Guarded again after the await: a deployment the owner saved meanwhile (already pinned) is never overwritten by this stale one.
  deps.conn.transaction(() => {
    const { changes } = deps.conn.prepare("UPDATE releases SET target = ? WHERE id = ? AND target NOT LIKE '{%'").run(suggested, releaseId);
    if (changes !== 0) deps.conn.changed('releases', releaseId);
  });
}

/** The target a release pinned (a historical recipe pin reads the same); one that never pinned any publishes nothing beyond its version. */
function pinnedDeployment(conn: SqlConnection, idempotencyKey: string): DeploymentTarget {
  const row = conn.prepare('SELECT target FROM releases WHERE idempotency_key = ?').get(idempotencyKey) as { target: string } | undefined;
  return parsePinnedDeployment(row?.target ?? null);
}

/** The release's notes, listing the completed slices it ships, and its semver version (`suggestedVersions`), moved past one
 * something else already took; a tag this release itself made before a crash keeps its version. */
export async function releaseNotes(conn: Pick<SqlConnection, 'prepare'>, repoDir: string, releaseId: string, signal: AbortSignal): Promise<{ notes: string; version: string; baseVersion: string }> {
  const row = conn.prepare(RELEASE_SOURCE).get(releaseId) as
    { title: string; releaseKey: string; chosen: string | null; shipped: string | null } | undefined;
  if (!row) throw problem('release_missing', undefined, `No release ${releaseId}`);
  const notes = row.shipped ? `${row.title}\n\nWhat changed in this release:\n\n${row.shipped}` : row.title;
  // The owner's choice stands: the notes are written for it, and nothing is suggested in its place.
  const inputs = await versionInputs(conn, repoDir, signal);
  const baseVersion = latestVersion(inputs);
  if (row.chosen !== null) return { version: row.chosen, baseVersion, notes };
  const choices = await suggestedVersions(conn, repoDir, releaseId, signal, inputs);
  const next = choices[choices.suggested];
  const version = await ensureVersionFree(conn, repoDir, next, { releaseId, idempotencyKey: row.releaseKey }, signal);
  return { version, baseVersion, notes };
}
