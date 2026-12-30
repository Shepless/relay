// The live pipeline: Work mutations (`pipeline.*`, `release.decide`) run here over one `WorkflowRunner`, `MergeQueue`, `Worktrees` and `Releases`.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { isId, plainLabel, problem, type ReviewVerdict, type RpcHandlerMap, type RpcInput, type RpcOutput, type SliceId, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { EfficiencyStore, readProjectChecks, moveLinkToPlan, RevisionConflict, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { clearJobRefs } from '../git/bundle';
import type { MergeQueue } from '../git/merge-queue';
import { landMilestoneBranch, syncOpenPrStates, type MergedPullRequests, type WaitingPullRequest } from '../git/milestone-branch';
import type { Worktrees } from '../git/worktrees';
import type { ImageOverrides } from '../release/publish-plan';
import type { ReleaseAdapters, ReleaseRunnerOptions } from '../release/runner';
import { readySlice } from '../release/store';
import { preflight } from '../routing/router';
import { parallelSlicesOf, type Snapshots } from '../views/session';
import { availabilityOf, routeHold } from './adapters';
import { approves } from './dual-review';
import { MergeCoalesce } from './merge-coalesce';
import { commitMoves, told, writeMove, type Report, type UnifiedHold } from './fsm';
import type { AbTestRunner } from './abtest-runner';
import { LEAD_CHAT, type PlaybookRunner } from './playbook-runner';
import { quickFileHints, quickIntent, quickTaskId, quickTitle } from './quick-task';
import { CHECK_REPAIR, laneOf, POST_REBASE_REPAIR, REBASE_REPAIR, repairsLeft, repairStep, RESOLVE_CONFLICT, stepNamed } from './policy';
import { busyWorkspaceHold, missingWorkspaceHold, pairedWorkflow, pairedWorkOf } from './paired';
import { nextStep, WorkflowRunner, type StepAdapters } from './runner';
import { Releases } from './releases';
import { LandingWatch, type LandingEnd } from './landing-watch';
import { batchFor, mailIfBatchEnds, mailOutcome, type OutcomeRow } from './outcome-mail';
import { addRevertSlice } from './revert';
import { reconcileAfterRestart, RuntimeStore, type SliceRuntime } from './runtime';
import { reapActiveProcesses, sweepStaleDispatches } from './watchdog';

export interface CoordinatorOptions {
  readonly conn: SqlConnection;
  readonly steps: StepAdapters;
  readonly mergeQueue: Pick<MergeQueue, 'on' | 'resume' | 'awaitsSharedCheck'>;
  readonly worktrees: Pick<Worktrees, 'project' | 'recover' | 'removeForRun' | 'buildFor' | 'mergedBuildOf' | 'stopMilestoneSetups'>;
  readonly release: ReleaseAdapters;
  /** Where remote jobs stage their files; with it, starting clears what a killed engine's jobs left behind. */
  readonly remoteJobsDir?: string;
  /** What landing a milestone's own branch needs (its worktrees, git and a retest); without it `release.landMilestone` is refused. */
  readonly milestoneLanding?: Parameters<typeof landMilestoneBranch>[0];
  settled(key?: string): Promise<void>;
  readonly snapshots: () => Snapshots;
  /** Where a large Lead mail body is kept (main.ts always gives it). */
  readonly blobs?: Pick<BlobStore, 'put'>;
  readonly onMail?: (sessionId: string) => void;
  /** Playbook runs (thinking workflows run once outside any slice): started, stopped, resumed, reaped and drained with the pipeline. */
  readonly playbooks?: Pick<PlaybookRunner, 'run' | 'owns' | 'stop' | 'resolveGate' | 'resume' | 'abort' | 'close'>;
  /** Replay A/B tests (a challenger replayed on completed slices outside any slice's run): started, stopped, resumed, reaped and drained with the pipeline. */
  readonly abTests?: Pick<AbTestRunner, 'handle' | 'owns' | 'stop' | 'resume' | 'abort' | 'close'>;
  /** Told once each milestone release is released, right after that commits (the `release_shipped` triggers fire on it). */
  readonly onReleased?: ReleaseRunnerOptions['onReleased'];
  /** Told whenever a slice or milestone lands/completes, so background zero-token architecture scans stay fresh. */
  readonly onMerged?: () => void;
  /** Told when a milestone's last slice lands, so a schedule that audits on milestone completion can start. */
  readonly onMilestoneCompleted?: () => void;
  readonly now?: () => number;
  readonly watchdogIntervalMs?: number;
}

type StopActor = 'owner' | 'lead' | 'relay';
type SideRuns = Pick<PlaybookRunner, 'owns' | 'stop' | 'resume' | 'abort' | 'close'>;
const STOP_REASON: Record<StopActor, string> = { owner: 'Stopped by the owner', lead: 'Stopped by Lead', relay: 'Stopped by Relay' };

type OnUsage = { id: string; detail: string | null; slug: string };
type Availability = NonNullable<ReturnType<typeof availabilityOf>>;
/** Where a retry restarts and why; `note` is the owner's feedback when the restart carries it. */
type RestartPlan = { step: string; reason: string; kind: 'rebuild' | 'mergeRepair' | 'repair'; note?: string };

/** The event a retry is recorded as: a plain `retry` (with where it restarts, if anywhere), or `owner_feedback` with the owner's note. */
function restartMove(from: string | null, plan: RestartPlan | null): { event: string; step?: string; data?: unknown } {
  if (plan === null) return { event: 'retry' };
  const { step, reason, note } = plan;
  return note === undefined
    ? { event: 'retry', step, data: { restartAt: step, from, reason } }
    : { event: 'owner_feedback', step, data: { restartAt: step, from, reason, note } };
}
type PipelineHandlers = Pick<RpcHandlerMap, 'pipeline.build' | 'pipeline.stop' | 'pipeline.retry' | 'pipeline.putBack' | 'pipeline.revert' | 'pipeline.resolve'
  | 'pipeline.runWorkflow' | 'pipeline.abTest' | 'roadmap.promote' | 'roadmap.archiveSlice' | 'release.decide' | 'release.cut' | 'release.editNotes' | 'release.setVersion' | 'release.landMilestone'>;

/** The `release.decide` decisions that carry the owner's choice of companion images. */
const OVERRIDES_IMAGES: ReadonlySet<string> = new Set(['go', 'set_images']);

type Landed = Awaited<ReturnType<PipelineHandlers['release.landMilestone']>>;
/** A finished landing: what its caller is answered, and the target branch's move when it landed directly. */
type Landing = { readonly answer: Landed; readonly range: string | null; readonly warning?: string };
type MergeMode = Landed['mode'];
/** A landing under way: how it lands, and the stored attempt its waiting chats are recorded under, once any waits. */
type RunningLanding = { readonly how: MergeMode; readonly done: Promise<Landing>; attempt: string | null };
/** A milestone whose combined pull request merged and left no branch to land. */
const MERGED_MILESTONE_PR = "SELECT pr_number AS prNumber, pr_url AS prUrl FROM milestones WHERE id = ? AND pr_state = 'merged' AND branch_name IS NULL";
const MILESTONE_MERGE_MODE = 'SELECT milestone_merge_mode AS mode FROM project_settings WHERE id = 1';
/** A completed slice of a just-landed milestone still on no release: syncing it gives `auto_on_milestone` its milestone release. */
/** A milestone whose every slice is done and on the target branch, whatever the release cadence (`?` its id). */
const MILESTONE_DONE = `SELECT 1 AS done FROM milestones AS m WHERE m.id = ? AND EXISTS (SELECT 1 FROM slices WHERE milestone_id = m.id)
  AND NOT EXISTS (SELECT 1 FROM slices AS o WHERE o.milestone_id = m.id
    AND (o.state NOT IN ('completed', 'released') OR (o.state = 'completed' AND NOT (${readySlice('o')}))))`;
const SLICE_MILESTONE = 'SELECT milestone_id AS id FROM slices WHERE id = ?';
const LANDED_UNPINNED = "SELECT id FROM slices WHERE milestone_id = ? AND state = 'completed' AND release_id IS NULL LIMIT 1";

const WATCHDOG_INTERVAL_MS = 15_000;
const PR_SYNC_INTERVAL_MS = 45_000;

const UNMET_DEPENDENCIES = `SELECT d.depends_on_id AS id FROM slice_dependencies AS d JOIN slices AS o ON o.id = d.depends_on_id
  WHERE d.slice_id = ? AND o.state NOT IN ('completed', 'released')`;
const DEPENDENCIES_MET = `NOT EXISTS (SELECT 1 FROM slice_dependencies AS d JOIN slices AS o ON o.id = d.depends_on_id
  WHERE d.slice_id = s.id AND o.state NOT IN ('completed', 'released'))`;
/** A promoted quick task still has only its plain intent: it waits for a plan (which gives it checks) before "Build ready" takes it. */
const AWAITS_PLAN = `EXISTS (SELECT 1 FROM pipeline_events WHERE slice_id = s.id AND kind = 'promoted')
  AND NOT EXISTS (SELECT 1 FROM acceptance_checks WHERE slice_id = s.id)`;
const PLANNED = `SELECT s.id FROM slices AS s WHERE s.state = 'planned' AND s.hold_code IS NULL AND s.archived_at IS NULL AND NOT (${AWAITS_PLAN})`;
const PROMOTING = 'SELECT title, state, hold_code AS hold, revision, milestone_id AS milestoneId FROM slices WHERE id = ?';
/** Building everything ready is milestone work only: a standalone quick task starts when launched itself, and archived milestones are history. */
const IN_LIVE_MILESTONE = 's.milestone_id IS NOT NULL AND (SELECT archived_at FROM milestones WHERE id = s.milestone_id) IS NULL';
const READY_ALL = `${PLANNED} AND ${IN_LIVE_MILESTONE} AND ${DEPENDENCIES_MET} ORDER BY s.milestone_id, s.position`;
/** Refusing a build whose milestone is archived: what it names (`milestone`) or a slice inside it (`slice`). */
const MILESTONE_ARCHIVED = (title: string) => `Milestone "${title}" is archived: bring it back before building its work`;
/** What a targeted build must not reach, each read as the archived title or none when live, with the refusal it gives, in order. */
const ARCHIVED_TARGET = {
  milestone: [{ sql: 'SELECT title FROM milestones WHERE id = ? AND archived_at IS NOT NULL', refusal: MILESTONE_ARCHIVED }],
  slice: [
    { sql: 'SELECT title FROM slices WHERE id = ? AND archived_at IS NOT NULL', refusal: (title: string) => `"${title}" is archived: restore it before building it` },
    { sql: 'SELECT m.title FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ? AND m.archived_at IS NOT NULL', refusal: MILESTONE_ARCHIVED },
  ],
} as const;
const QUICK_MADE = 'SELECT spec_markdown AS intent, lanes_json AS hints FROM slices WHERE id = ?';
const NO_CHECK_NOTICE = 'This project has no check set up, so nothing will verify this change before it is merged.';
const PLANNED_IN = `${PLANNED} AND s.milestone_id = ? ORDER BY s.position`;
const NEXT_PLACE = "SELECT coalesce(max(queued_seq), 0) + 1 AS n FROM slices WHERE state = 'queued'";
/** Its queue place, and the Lead session that queued it (NULL when the owner did, or the session is gone). */
const QUEUE_PLACE = 'UPDATE slices SET queued_seq = ?1, queued_by_session_id = (SELECT id FROM sessions WHERE id = ?2) WHERE id = ?3';
const BUILDING = "SELECT count(*) AS n FROM slices WHERE state = 'active' AND hold_code IS NULL";
const STARTABLE = `SELECT s.id, coalesce(s.workflow_slug, s.slice_kind) AS slug FROM slices AS s
  WHERE s.state = 'queued' AND s.hold_code IS NULL AND ${DEPENDENCIES_MET} ORDER BY s.queued_seq, s.updated_at LIMIT ?`;
const RUNNING_OF_SLICE = `SELECT d.id FROM pipeline_runtime AS p JOIN step_dispatches AS d ON d.run_id = p.run_id
  WHERE p.slice_id = ? AND d.ended_at IS NULL`;
const SLICE_OF_RUN = 'SELECT slice_id AS sliceId FROM runs WHERE id = ?';
const HELD_IN = "SELECT id FROM slices WHERE milestone_id = ? AND hold_code IS NOT NULL AND hold_code <> 'waiting_owner'";
const ON_USAGE = "SELECT id, hold_detail_json AS detail, coalesce(workflow_slug, slice_kind) AS slug FROM slices WHERE hold_code = 'quota'";
/** Slices the host's workflows may free: held for lack of a model or reviewer, their slots can change under them. */
const ON_MODEL = "SELECT id, hold_detail_json AS detail, coalesce(workflow_slug, slice_kind) AS slug FROM slices WHERE hold_code IN ('no_model', 'no_reviewer')";
/**
 * The latest finished non-interrupted dispatch of a step in the run: its `rowid`, `outcome` and `verdict`.
 * A dual review's lanes can end in one instant: the one marked `$.merged` carries the round's ruling.
 */
const LAST_STEP_DISPATCH = `SELECT rowid, outcome, verdict FROM step_dispatches
  WHERE run_id = ? AND step_name = ? AND ended_at IS NOT NULL AND outcome IS NOT 'interrupted'
  ORDER BY ended_at DESC, coalesce(json_extract(config_json, '$.merged'), 0) DESC, rowid DESC LIMIT 1`;
const LAST_PASSING_REPAIR = `SELECT max(rowid) AS rowid FROM step_dispatches WHERE run_id = ? AND step_name = ? AND outcome = 'succeeded'`;
const STOP_RUN = "UPDATE runs SET state = 'stopped', updated_at = ?1, ended_at = ?1 WHERE id = ?2 AND ended_at IS NULL";
const SLICE_OUTCOME = `SELECT s.title, s.hold_code AS code, s.hold_message AS message, s.landed_to AS landedTo,
    s.hold_since AS holdSince, s.milestone_id AS milestoneId, r.id AS runId, coalesce(r.lead_session_id, s.queued_by_session_id) AS leadSessionId,
    s.queued_by_session_id AS queuedBy, r.created_at AS runCreatedAt
  FROM slices AS s LEFT JOIN pipeline_runtime AS p ON p.slice_id = s.id LEFT JOIN runs AS r ON r.id = p.run_id
  WHERE s.id = ?`;
const FORGET_RUNTIME = 'DELETE FROM pipeline_runtime WHERE slice_id = ?';
/** A build or repair of the run left a commit in worktree `?2` past its base `?3`. */
const BUILD_COMMITTED = `SELECT 1 FROM step_dispatches WHERE run_id = ?1 AND worktree_id = ?2 AND head_commit IS NOT NULL AND head_commit <> ?3 LIMIT 1`;
/** Steps that work on what the build committed: retried with nothing built, they could only fail again. */
const AFTER_BUILD = new Set(['review', 'merge']);
const REBUILD_REASON = 'Nothing committed to merge: rebuild needed';
/** Steps a repair can fix: held after their repairs ran out, a retry starts a fresh repair rather than failing the same way again. */
const REPAIRABLE_AT = new Set(['review']);

/**
 * Only a held failure is retried: resetting an unheld slice's counters would clear its merge place mid-flight, and a
 * gate parked on the owner is settled by `resolveGate`.
 */
function assertHeldAtStep(sliceId: string, rt: SliceRuntime): void {
  if (rt.hold === null || rt.hold.code === 'waiting_owner') throw problem('slice_not_paused', undefined, `Slice ${sliceId} is not held at a step: there is nothing to retry`);
}

/**
 * The lane repairs a retry starts with: none used, unless the effective resumed step is the workflow's repair step,
 * which spends the first in the lane of the held step (preserving `rt.repairLane` when already held at `repair`,
 * and using `review` when entering `repair` from a held `review`).
 */
function freshRepairs(rt: SliceRuntime, resumedStep: string | null): Pick<SliceRuntime, 'checkRepairs' | 'reviewRepairs' | 'repairLane'> {
  if (resumedStep === CHECK_REPAIR) return { checkRepairs: 1, reviewRepairs: 0, repairLane: null };
  const repair = repairStep(rt.workflow);
  if (!repair || resumedStep !== repair.step_name) return { checkRepairs: 0, reviewRepairs: 0, repairLane: null };
  const held = rt.workflow.steps.find((each) => each.step_name === rt.currentStep);
  const lane = held ? laneOf(held, rt.repairLane) : rt.repairLane;
  return { checkRepairs: lane === 'check' ? 1 : 0, reviewRepairs: lane === 'review' ? 1 : 0, repairLane: lane };
}
const REPAIR_REASON = 'Repairs ran out: a fresh repair of what failed';
const CHECK_REPAIR_REASON = 'The build failed the project’s checks: a fresh check repair';
const POST_REBASE_REPAIR_REASON = 'The rebased build failed the project’s checks: a fresh post-rebase repair on the latest target branch';
/** The run's latest settled dispatch: what its held merge, or its idle repair, last failed on. */
const LAST_SETTLED_DISPATCH = `SELECT step_name AS step, failure_kind AS failureKind,
  json_extract(config_json, '$.mergeCheck.basis') AS basis FROM step_dispatches
  WHERE run_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT 1`;
/** Which merge repair a settled dispatch asks for: its own kind for a repair, else by what a failing merge's check ran on (a rebase is never assumed). */
function repairNamed({ step, failureKind, basis }: { step: string; failureKind: string | null; basis: string | null }): string | null {
  if (step === CHECK_REPAIR) return CHECK_REPAIR;
  if (step === POST_REBASE_REPAIR || step === REBASE_REPAIR) return POST_REBASE_REPAIR;
  if (failureKind !== 'tests_failed') return null;
  return basis === 'rebased' ? POST_REBASE_REPAIR : CHECK_REPAIR;
}
const DONE = { ok: true } as const;
const runnersOf = (detail: string | null): string[] => (detail === null ? [] : (JSON.parse(detail) as { runners?: string[] }).runners ?? []);
const fail = (what: string) => (error: unknown): void => console.error(`relay-engine: ${what}:`, error);
/** The `architecture` workflow's enabled `design` step, as the host last pushed it: what the one replan runs on; null holds for the owner instead. */
function replanStepOf(snapshots: Snapshots): WorkflowStep | null {
  const design = snapshots.workflows?.workflows.find((each) => each.slug === 'architecture')?.steps.find((step) => step.step_name === 'design');
  return design?.enabled ? design : null;
}

/** Why a queued slice cannot start on `workflow`: none by that name, no step it would run, or no slot to run it now; null when it can. */
function startHold(workflow: Workflow | undefined, slug: string, availability: Availability): UnifiedHold | null {
  if (!workflow) return { code: 'owner_requested', reason: told('workflow_missing', { workflow: plainLabel(slug) }) };
  if (nextStep(workflow, null) === undefined) return { code: 'owner_requested', reason: told('workflow_has_no_steps', { workflow: workflow.title }) };
  return preflight(workflow, availability);
}

export class PipelineCoordinator {
  readonly handlers: PipelineHandlers;
  /** The runs outside any slice (playbooks, A/B tests) this engine drives: each stops, resumes, is reaped and drains on its own. */
  private readonly sideRuns: readonly SideRuns[];
  private readonly conn: SqlConnection;
  private readonly runner: WorkflowRunner;
  private readonly coalesce: MergeCoalesce;
  private readonly releases: Releases;
  private readonly runtime: RuntimeStore;
  private readonly now: () => number;
  private readonly driving = new Map<string, Promise<void>>();
  private readonly again = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly halting = new Set<string>();
  private watchdog: NodeJS.Timeout | null = null;
  private recovering = false;
  private closed = false;
  /** Aborted on close, so a milestone landing in flight stops with the engine. */
  private readonly landing = new AbortController();
  /** One landing per milestone at a time: a second call shares it, and `close` awaits them so none leaves a worktree detached. */
  private readonly landings = new Map<string, RunningLanding>();
  private readonly watches: LandingWatch;
  /** Chats told at recovery of an interrupted landing, woken once the host's snapshots are in. */
  private unwoken: readonly string[] = [];
  private prSync: NodeJS.Timeout | null = null;
  /** Pull request syncs in flight, awaited by `close` so none writes to a closed database. */
  private readonly syncs = new Set<Promise<void>>();
  private syncFailure: string | null = null;
  /** Merged pull requests the last sync that reached GitHub had to leave open; kept through a failed one, as they are still merged. */
  private waitingPrs: readonly WaitingPullRequest[] = [];

  constructor(private readonly options: CoordinatorOptions) {
    const { conn } = options;
    this.conn = conn;
    this.now = options.now ?? Date.now;
    this.watches = new LandingWatch(conn, this.now, options.blobs);
    // Read at each failure, so a replan runs on the host's workflows as last pushed (they arrive after the engine starts).
    this.coalesce = new MergeCoalesce({ conn, now: this.now, mergeQueue: options.mergeQueue });
    this.runner = new WorkflowRunner({
      conn, adapters: options.steps, now: this.now, report: this.report, beforeMerge: (rt) => this.beforeMerge(rt),
      get replanStep() { return replanStepOf(options.snapshots()); },
    });
    this.releases = new Releases({
      conn, adapters: options.release, repoDir: () => options.worktrees.project.repoDir, now: this.now, workflows: () => options.snapshots().workflows?.workflows,
      ...(options.blobs ? { blobs: options.blobs } : {}), ...(options.onMail ? { onMail: options.onMail } : {}),
      ...(options.onReleased ? { onReleased: options.onReleased } : {}),
    });
    this.runtime = new RuntimeStore(conn);
    this.sideRuns = [options.playbooks, options.abTests].filter((side) => side !== undefined);
    options.mergeQueue.on('wake', (sliceId) => this.drive(sliceId));
    options.mergeQueue.on('landed', (landed) => new RoadmapStore(conn, this.now).recordLanded(landed));
    this.handlers = {
      // Async, so a refused request rejects rather than throws.
      'pipeline.build': async (input) => {
        if (input.target === 'quick') return this.startQuick(input);
        return input.target === 'slice' ? this.build(input.sliceId, input.whenReady === true, input.leadSessionId) : this.buildReady(input.milestoneId, input.leadSessionId);
      },
      'pipeline.runWorkflow': (input) => {
        if (!options.playbooks) throw new Error('This engine runs no playbooks');
        return Promise.resolve(options.playbooks.run(input));
      },
      'pipeline.abTest': (input) => {
        if (!options.abTests) throw new Error('This engine runs no A/B tests');
        return options.abTests.handle(input);
      },
      'pipeline.stop': async (input) => {
        // A playbook or A/B run builds no slice: it stops on its own.
        const own = input.target === 'run' ? this.sideRuns.find((side) => side.owns(input.runId)) : undefined;
        if (input.target === 'run' && own) return (await own.stop(input.runId, input.actor ?? 'owner'), DONE);
        const sliceId = input.target === 'slice' ? input.sliceId : this.sliceOfRun(input.runId);
        if (input.target === 'slice' && input.unqueue) this.unqueue(sliceId);
        else await this.stop(sliceId, input.actor ?? 'owner');
        return DONE;
      },
      'pipeline.retry': async (input) => {
        if (input.target === 'milestone') await this.retryMilestone(input.milestoneId);
        else this.retry(input.target === 'slice' ? input.sliceId : this.sliceOfRun(input.runId));
        return DONE;
      },
      'pipeline.putBack': async ({ sliceId, reason }) => (await this.putBack(sliceId, reason), DONE),
      'roadmap.promote': (input) => this.promoteQuickTask(input),
      'roadmap.archiveSlice': (input) => this.archiveSlice(input),
      'pipeline.revert': ({ sliceId }) => Promise.resolve({ sliceId: addRevertSlice(conn, this.now, sliceId) }),
      'pipeline.resolve': async (input) => {
        if (input.of === 'playbookGate') {
          if (!options.playbooks) throw new Error('This engine runs no playbooks');
          await options.playbooks.resolveGate(input.runId, input.approve, input.note, input.revise, 'owner', input.expectedGate);
        } else if (input.of === 'gate') { this.runner.resolveGate(input.sliceId, input.approve, input.note, input.revise); this.drive(input.sliceId); }
        else if (input.settle === 'retry') this.retry(input.sliceId, input.note);
        else if (input.settle === 'accept') this.accept(input.sliceId);
        else await this.putBack(input.sliceId, 'The owner put it back');
        return DONE;
      },
      'release.decide': async (input) => (await this.decideRelease(input), DONE),
      'release.cut': async ({ title, version }) => {
        // A pull request GitHub has merged meanwhile rides this train.
        await this.syncPullRequests();
        // Checked before cutting, so a refused version leaves no release behind.
        const chosen = version === undefined ? undefined : await this.releases.freeVersion(version);
        const releaseId = this.releases.cutTrain(title ?? 'Release', chosen);
        if (releaseId === null) throw new Error('No completed slice is ready to release, or a release is already open');
        this.prepareRelease(releaseId);
        return { releaseId };
      },
      'release.editNotes': ({ releaseId, notes }) => (this.releases.editNotes(releaseId, notes), Promise.resolve(DONE)),
      'release.setVersion': async ({ releaseId, version }) => (await this.releases.setVersion(releaseId, version), DONE),
      'release.landMilestone': (input) => this.requestLanding(input),
    };
  }

  /** Lands a milestone's branch; with `async`, a direct landing answers at once and mails its outcome to the chat that asked (else the owner's current Lead chat). */
  private async requestLanding({ milestoneId, mode, async: detached, leadSessionId }: RpcInput<'release.landMilestone'>): Promise<Landed> {
    const deps = this.options.milestoneLanding;
    if (!deps) throw new Error('This engine cannot land milestone branches');
    this.refuseClosing();
    if (!this.landings.has(milestoneId)) {
      const merged = await this.mergedAlready(milestoneId);
      if (merged) return merged;
    }
    // The chat a background landing mails; with none, only waiting can tell the outcome.
    const to = leadSessionId ?? (this.conn.prepare(LEAD_CHAT).get() as { id: string } | undefined)?.id;
    const watcher = detached ? to : undefined;
    // Nothing is awaited between this look-up and the set, so one milestone never has two landings.
    const landing = this.landings.get(milestoneId) ?? this.startLanding(deps, milestoneId, mode, watcher);
    // The running landing's own mode decides, whichever this call asked for.
    if (landing.how !== 'direct' || watcher === undefined) return (await landing.done).answer;
    this.subscribe(milestoneId, landing, watcher);
    return { mode: landing.how, started: true, prUrl: null, prNumber: null };
  }

  /** The answer for a milestone GitHub has already merged, which is never landed again; null when it still needs landing. */
  private async mergedAlready(milestoneId: string): Promise<Landed | null> {
    await this.syncPullRequests();
    const merged = this.conn.prepare(MERGED_MILESTONE_PR).get(milestoneId) as { prNumber: number | null; prUrl: string | null } | undefined;
    if (merged) return { mode: 'pull_request', prUrl: merged.prUrl, prNumber: merged.prNumber, alreadyMerged: true };
    // Already on GitHub's target: landing it again would open a duplicate pull request or diverge the local target.
    const waiting = this.waitingPrs.find(({ id }) => id === milestoneId);
    if (waiting) throw new Error(waiting.reason);
    this.refuseClosing();
    return null;
  }

  private startLanding(deps: NonNullable<CoordinatorOptions['milestoneLanding']>, milestoneId: string, mode: MergeMode | undefined, watcher: string | undefined): RunningLanding {
    const how = mode ?? (this.conn.prepare(MILESTONE_MERGE_MODE).get() as { mode: MergeMode }).mode;
    // A background landing's watch is stored before git is touched, so a crash from here on is still reported.
    const attempt = how === 'direct' && watcher !== undefined ? this.watches.open(milestoneId, watcher) : null;
    const landing: RunningLanding = { how, done: this.landMilestone(deps, milestoneId, how).finally(() => this.landings.delete(milestoneId)), attempt };
    this.landings.set(milestoneId, landing);
    if (attempt !== null) this.reportLanding(milestoneId, landing.done, attempt);
    return landing;
  }

  /** Has chat `sessionId` mailed how the running landing ends; a repeat changes nothing. */
  private subscribe(milestoneId: string, landing: RunningLanding, sessionId: string): void {
    if (landing.attempt !== null) return this.watches.join(landing.attempt, sessionId);
    landing.attempt = this.watches.open(milestoneId, sessionId);
    this.reportLanding(milestoneId, landing.done, landing.attempt);
  }

  /** close() has already awaited `landings`; a landing started after that would run past shutdown. */
  private refuseClosing(): void {
    if (this.closed) throw new Error('Engine is closing');
  }

  private async landMilestone(landing: NonNullable<CoordinatorOptions['milestoneLanding']>, milestoneId: string, how: MergeMode): Promise<Landing> {
    const landed = await landMilestoneBranch(landing, milestoneId, how, this.landing.signal);
    if (!landed.ok) throw new Error(landed.reason);
    if (landed.mode === 'direct') {
      this.milestoneLanded(milestoneId);
      this.milestonesDone([milestoneId]);
      const warning = !landed.warning ? {} : { warning: landed.warning.replace(/^\. /, '') };
      return { answer: { mode: how, prUrl: null, prNumber: null, ...warning }, range: `${landed.from.slice(0, 12)}..${landed.to.slice(0, 12)}`, ...warning };
    }
    return { answer: { mode: how, prUrl: landed.pullRequest.url, prNumber: landed.pullRequest.number }, range: null };
  }

  /** Mails the watchers of `attempt` how the background landing ended, and wakes them. */
  private reportLanding(milestoneId: string, done: Promise<Landing>, attempt: string): void {
    const finish = (end: LandingEnd): void => this.wake(this.watches.finish(attempt, end));
    void done.then(
      ({ range, warning }) => finish({ range, ...(warning === undefined ? {} : { warning }) }),
      // One `close` aborted is left stored, for the next engine to report as interrupted.
      (error: unknown) => { if (!this.closed) finish({ error }); },
    ).catch(fail(`reporting the landing of milestone ${milestoneId}`));
  }

  private wake(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) this.options.onMail?.(sessionId);
  }

  /** Settles the pull requests GitHub has merged or closed and tells the releases; it never calls GitHub with none open, and never throws. */
  private syncPullRequests(): Promise<void> {
    const deps = this.options.milestoneLanding;
    if (!deps || this.closed) return Promise.resolve();
    const sync: Promise<void> = syncOpenPrStates(deps).then((synced) => {
      // Said once per reason: the timer would otherwise repeat it for as long as GitHub is unreachable or the local target is blocked.
      const failure = synced.ok ? synced.waiting.map(({ reason }) => reason).join('\n') || null : synced.reason;
      if (failure !== null && failure !== this.syncFailure) console.error('relay-engine: syncing pull requests:', failure);
      this.syncFailure = failure;
      if (!synced.ok) return;
      this.waitingPrs = synced.waiting;
      this.pullRequestsMerged(synced.merged);
    }).catch(fail('syncing pull requests')).finally(() => this.syncs.delete(sync));
    this.syncs.add(sync);
    return sync;
  }

  /** Once, when the engine starts and before anything is driven: surviving runner groups are reaped, interrupted dispatches/turns reconciled, legacy coordinated runs closed, and worktrees tidied. */
  async recover(): Promise<void> {
    this.recovering = true;
    try {
      await reapActiveProcesses(this.conn);
      reconcileAfterRestart(this.conn, this.now());
      this.unwoken = this.watches.interrupted();
      await this.options.worktrees.recover();
      await this.clearRemoteLeftovers();
    } finally { this.recovering = false; }
    this.startWatchdog();
  }

  /** No remote job outlives its engine: their staged files (copied `.env` files among them) and private refs go. */
  private async clearRemoteLeftovers(): Promise<void> {
    const { remoteJobsDir, worktrees } = this.options;
    if (remoteJobsDir === undefined) return;
    // Neither may stop the engine starting.
    await rm(remoteJobsDir, { recursive: true, force: true }).catch(fail('clearing old remote job files'));
    await clearJobRefs(worktrees.project.repoDir).catch(fail('clearing old remote job refs'));
  }

  resume(): void {
    const availability = availabilityOf(this.options.snapshots(), this.now());
    if (this.closed || !availability) return;
    this.wake(this.unwoken);
    this.unwoken = [];
    if (!this.recovering) this.startWatchdog();
    const workflows = this.options.snapshots().workflows?.workflows ?? [];
    const routable = ({ id, slug }: OnUsage): boolean => {
      const loaded = this.runtime.load(id);
      const rt = loaded && this.conn.transaction(() => this.refreshModels(loaded));
      return (rt ? routeHold(this.conn, rt, availability, replanStepOf(this.options.snapshots())) : this.queuedHold(id, workflows.find((each) => each.slug === slug), slug, availability).hold) === null;
    };
    this.lift(routable);
    this.lift(routable, ON_MODEL);
    this.options.mergeQueue.resume();
    for (const side of this.sideRuns) side.resume();
    for (const sliceId of this.runtime.activeSlices()) this.drive(sliceId);
    for (const { id, state } of this.releases.open()) {
      if (state === 'pending') this.prepareRelease(id);
      else if (state === 'running' || state === 'awaiting_gate') this.driveRelease(id);
    }
    this.pump();
  }

  carryOn(subscriptionId?: string): void {
    for (const { id } of this.lift(({ detail }) => subscriptionId === undefined || runnersOf(detail).includes(subscriptionId))) this.drive(id);
    this.pump();
  }

  private lift(freeable: (held: OnUsage) => boolean, held = ON_USAGE): OnUsage[] {
    const freed = (this.conn.prepare(held).all() as OnUsage[]).filter(freeable);
    if (freed.length === 0) return [];
    return this.conn.transaction(() => freed.filter(({ id }) => writeMove(this.conn, { sliceId: id, event: 'carry_on', at: this.now(), hold: null }) !== 'queued'));
  }

  /** Stops driving: watchdog and retry timers are cancelled and dispatches in flight end as interrupted, then settling is awaited. */
  async close(): Promise<void> {
    this.closed = true;
    this.landing.abort();
    this.stopWatchdog();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const { id } of new EfficiencyStore(this.conn).findStaleDispatches(Number.MAX_SAFE_INTEGER)) {
      this.runner.interrupt(id, 'The engine stopped while this step ran');
      this.releases.interrupt(id, 'The engine stopped while this step ran');
    }
    // After the interrupts, so a step waiting on a milestone worktree ends as interrupted, not failed.
    this.options.worktrees.stopMilestoneSetups();
    await Promise.all(this.sideRuns.map((side) => side.close()));
    // Aborted above, so each landing puts its worktree back on its branch and ends; waiting here is what guarantees that.
    await Promise.allSettled([...[...this.landings.values()].map(({ done }) => done), ...this.syncs]);
    while (this.driving.size > 0) await Promise.allSettled([...this.driving.values()]);
    await this.options.settled();
  }

  private startWatchdog(): void {
    if (this.closed || this.watchdog !== null) return;
    (this.watchdog = setInterval(() => this.sweep(), this.options.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS)).unref();
    // A landing under way moves the target and its worktree, so the sync waits for a tick without one.
    (this.prSync = setInterval(() => { if (this.landings.size === 0) void this.syncPullRequests(); }, PR_SYNC_INTERVAL_MS)).unref();
  }

  private stopWatchdog(): void {
    clearInterval(this.watchdog ?? undefined);
    clearInterval(this.prSync ?? undefined);
    this.watchdog = null;
  }

  private sweep(): void {
    if (this.closed || !this.conn.db.isOpen) return this.stopWatchdog();
    if (this.recovering) return;
    try {
      for (const { id, reason } of sweepStaleDispatches(this.conn, this.now())) {
        this.runner.abort(id, reason);
        this.releases.abort(id, reason);
        for (const side of this.sideRuns) side.abort(id, reason);
      }
    } catch (error) { fail('watchdog sweep')(error); }
  }

  /** Refuses a targeted build of an archived milestone or slice, or of a slice inside an archived milestone: it must be brought back first. */
  private refuseArchived(target: keyof typeof ARCHIVED_TARGET, id: string): void {
    for (const { sql, refusal } of ARCHIVED_TARGET[target]) {
      const archived = this.conn.prepare(sql).get(id) as { title: string } | undefined;
      if (archived) throw new Error(refusal(archived.title));
    }
  }

  private build(sliceId: SliceId, whenReady: boolean, leadSessionId?: string): { queued: SliceId[] } {
    this.conn.transaction(() => {
      this.refuseArchived('slice', sliceId);
      const waiting = (this.conn.prepare(UNMET_DEPENDENCIES).all(sliceId) as { id: string }[]).map(({ id }) => id);
      if (waiting.length > 0 && !whenReady) throw problem('slice_waiting_on_others', undefined, `Slice ${sliceId} waits on ${waiting.join(', ')}`);
      this.enqueue([sliceId], leadSessionId);
    });
    this.pump();
    return { queued: [sliceId] };
  }

  private buildReady(milestoneId: string | undefined, leadSessionId?: string): { queued: SliceId[] } {
    const queued = this.conn.transaction(() => {
      if (milestoneId !== undefined) this.refuseArchived('milestone', milestoneId);
      const ready = milestoneId === undefined ? this.conn.prepare(READY_ALL).all() : this.conn.prepare(PLANNED_IN).all(milestoneId);
      const ids = (ready as { id: SliceId }[]).map(({ id }) => id);
      this.enqueue(ids, leadSessionId);
      return ids;
    });
    this.pump();
    return { queued };
  }

  /** Creates a standalone quick task and queues it, both or neither; a retried `requestKey` answers the task already made. */
  /** `buildQuick`, with `inTx` (a backlog item's work link) written in the same transaction, so the task and its link stand or fall together. */
  startQuick({ intent, title, fileHints, requestKey, leadSessionId }: Extract<RpcInput<'pipeline.build'>, { target: 'quick' }>, inTx?: () => void, workflow?: string): { queued: SliceId[]; notice?: string } {
    const task = { id: quickTaskId(requestKey), intent: quickIntent(intent), lanes: quickFileHints(fileHints) };
    const notice = readProjectChecks(this.conn).length === 0 ? NO_CHECK_NOTICE : undefined;
    const answer = { queued: [task.id], ...(notice ? { notice } : {}) };
    const made = this.conn.prepare(QUICK_MADE).get(task.id) as { intent: string; hints: string } | undefined;
    if (made) {
      if (made.intent !== task.intent || made.hints !== JSON.stringify(task.lanes)) throw new Error(`requestKey ${requestKey} was already used for a different quick task`);
      return answer;
    }
    this.assertQuickWorkflow();
    new RoadmapStore(this.conn, this.now).createQuickTask({ ...task, title: quickTitle(task.intent, title), ...(workflow === undefined ? {} : { workflow }) }, () => {
      inTx?.();
      this.enqueue([task.id], leadSessionId, notice);
    });
    this.pump();
    return answer;
  }

  /**
   * Queues the slice a handed-off pairing workspace becomes, together with `inTx` (the hand-off's lock and link), all or
   * none, then starts what can start. `task` makes it a new quick task; without it slice `sliceId` already exists.
   */
  queueHandOff(sliceId: string, inTx: () => void, task?: { readonly title: string; readonly intent: string }): void {
    const queue = (notice?: string): void => {
      inTx();
      this.enqueue([sliceId], undefined, notice);
    };
    if (task) {
      this.assertQuickWorkflow();
      const notice = readProjectChecks(this.conn).length === 0 ? NO_CHECK_NOTICE : undefined;
      new RoadmapStore(this.conn, this.now).createQuickTask({ id: sliceId, ...task }, () => queue(notice));
    } else this.conn.transaction(() => queue());
    this.pump();
  }

  /** A quick task must end merged, so a `quick` workflow the owner changed so it cannot is refused before anything is made. */
  private assertQuickWorkflow(): void {
    const quick = this.options.snapshots().workflows?.workflows.find((each) => each.slug === 'quick');
    if (quick?.kind !== 'delivery' || !quick.steps.some((step) => step.step_type === 'merge' && step.enabled)) {
      throw new Error('Quick tasks need the "Quick task" workflow to be a delivery workflow with its merge step on: fix or reset it in Workflows');
    }
  }

  /**
   * Moves a standalone quick task into a new milestone. Everything that would refuse it is checked before a run is stopped,
   * so a refused request loses no work; the store checks the revision again as it writes.
   */
  private async promoteQuickTask({ sliceId, revision, milestoneTitle, stopIfActive }: RpcInput<'roadmap.promote'>): Promise<RpcOutput<'roadmap.promote'>> {
    const task = this.conn.prepare(PROMOTING).get(sliceId) as
      | { title: string; state: string; hold: string | null; revision: number; milestoneId: string | null }
      | undefined;
    if (!task) throw problem('slice_gone', undefined, `No slice ${sliceId}`);
    if (task.milestoneId !== null) throw new Error(`Slice "${task.title}" is already in a milestone`);
    if (task.state === 'completed' || task.state === 'released') throw new Error(`Quick task "${task.title}" is ${task.state}: add new work to a milestone instead`);
    if (task.revision !== revision) throw new RevisionConflict('slices', sliceId, revision, task.revision);
    if (task.state !== 'planned' || task.hold !== null) {
      if (!stopIfActive) throw new Error(`Quick task "${task.title}" is ${task.hold === null ? task.state : 'held'}: confirm stopping it (stopIfActive), which discards its unfinished work, to promote it`);
      await this.putBack(sliceId, 'Promoted to a milestone');
    }
    const roadmap = new RoadmapStore(this.conn, this.now);
    const milestoneId = randomUUID();
    if (!isId('milestone', milestoneId)) throw new Error(`randomUUID gave a non-canonical id ${milestoneId}`);
    const next = roadmap.promoteQuickTask(sliceId, revision, { id: milestoneId, title: milestoneTitle ?? task.title, ...roadmap.nextMilestone() },
      () => {
        writeMove(this.conn, { sliceId, event: 'promoted', at: this.now() });
        moveLinkToPlan(this.conn, sliceId, milestoneId);
      });
    return { milestoneId, sliceId, revision: next };
  }

  /**
   * Archives a slice or quick task, or brings it back. A queued, building or held one is put back first only with
   * `stopIfActive` (its unfinished work is discarded, its workspace removed); otherwise the store refuses a queued or
   * building one, and a held one (which the store would archive with its workspace left behind) is refused here.
   */
  private async archiveSlice({ sliceId, archived, stopIfActive }: RpcInput<'roadmap.archiveSlice'>): Promise<RpcOutput<'roadmap.archiveSlice'>> {
    const slice = this.conn.prepare(PROMOTING).get(sliceId) as { title: string; state: string; hold: string | null } | undefined;
    if (!slice) throw problem('slice_gone', undefined, `No slice ${sliceId}`);
    const held = slice.state === 'planned' && slice.hold !== null;
    if (archived && held && !stopIfActive) throw new Error(`Slice "${slice.title}" is held: confirm stopping it (stopIfActive), which discards its unfinished work, to archive it`);
    if (archived && (held || slice.state === 'queued' || slice.state === 'active') && stopIfActive) await this.putBack(sliceId, 'Archived');
    const { revision } = this.conn.prepare(PROMOTING).get(sliceId) as { revision: number };
    new RoadmapStore(this.conn, this.now).archiveSlice(sliceId, revision, archived);
    return DONE;
  }

  private enqueue(sliceIds: readonly string[], leadSessionId?: string, notice?: string): void {
    let place = (this.conn.prepare(NEXT_PLACE).get() as { n: number }).n;
    // Read once, before any of them is queued: the slices queued together are one batch.
    const batch = leadSessionId === undefined ? undefined : { batch: batchFor(this.conn, leadSessionId) };
    const data = notice === undefined ? batch : { ...batch, notice };
    for (const sliceId of sliceIds) {
      writeMove(this.conn, { sliceId, event: 'queued', from: 'planned', to: 'queued', at: this.now(), data });
      this.conn.prepare(QUEUE_PLACE).run(place++, leadSessionId ?? null, sliceId);
    }
  }

  private unqueue(sliceId: string): void {
    const at = this.now();
    const to = this.conn.transaction(() => mailIfBatchEnds(this.conn, sliceId, 'put back', at, this.options.blobs,
      () => writeMove(this.conn, { sliceId, event: 'unqueued', from: 'queued', to: 'planned', at })));
    if (to !== null) this.options.onMail?.(to);
  }

  /** Aborts the slice's dispatch, closes its run, and holds it as stopped once settled; only a slice being built stops. */
  private async stop(sliceId: string, actor: StopActor = 'owner'): Promise<void> {
    this.building(sliceId);
    const reason = STOP_REASON[actor];
    // Lead is not told of its own stop, only of the batch it ends.
    const byLead = actor === 'lead';
    const to = await this.halt(sliceId, () => commitMoves(this.conn, this.report, byLead ? [] : ['held'], (write) => {
      const rt = this.building(sliceId);
      const at = this.now();
      const settle = (): void => {
        // Its merge place goes too, so the slices behind it in the merge queue land.
        this.runtime.saveCounters(sliceId, { ...rt, nextRetryAt: null, mergeQueueSeq: null }, at);
        if (Number(this.conn.prepare(STOP_RUN).run(at, rt.runId).changes) > 0) this.conn.changed('runs', rt.runId);
        write({ sliceId, event: 'stopped', at, runId: rt.runId, hold: { code: 'stopped', reason } });
      };
      if (byLead) return mailIfBatchEnds(this.conn, sliceId, 'stopped', at, this.options.blobs, settle);
      settle();
      return null;
    }), reason);
    if (to !== null) this.options.onMail?.(to);
    this.options.mergeQueue.resume();
    this.pump();
  }

  /** Aborts the slice's dispatch, ends its run and puts it back to planned, freeing its queue and merge places and its worktree. */
  private async putBack(sliceId: string, reason: string): Promise<void> {
    const { runId, to } = await this.halt(sliceId, () => this.conn.transaction(() => {
      const at = this.now();
      const run = this.runtime.load(sliceId)?.runId ?? null;
      const mailed = mailIfBatchEnds(this.conn, sliceId, 'put back', at, this.options.blobs, () => {
        writeMove(this.conn, { sliceId, event: 'put_back', to: 'planned', step: null, hold: null, runId: run, at, data: { reason } });
        if (run === null) return;
        this.conn.prepare(STOP_RUN).run(at, run);
        this.conn.prepare(FORGET_RUNTIME).run(sliceId);
        this.conn.changed('runs', run);
      });
      return { runId: run, to: mailed };
    }));
    if (to !== null) this.options.onMail?.(to);
    if (runId !== null) await this.options.worktrees.removeForRun(runId);
    this.options.mergeQueue.resume();
    this.pump();
  }

  /** Keeps the slice from being driven while its dispatch is interrupted and its adapter settles, then writes `settle`. */
  private async halt<T>(sliceId: string, settle: () => T, interruptReason = STOP_REASON.owner): Promise<T> {
    this.halting.add(sliceId);
    try {
      clearTimeout(this.timers.get(sliceId));
      this.timers.delete(sliceId);
      for (const { id } of this.conn.prepare(RUNNING_OF_SLICE).all(sliceId) as { id: string }[]) this.runner.interrupt(id, interruptReason);
      for (let work = this.driving.get(sliceId); work; work = this.driving.get(sliceId)) await work;
      await this.options.settled(sliceId);
      return settle();
    } finally {
      this.halting.delete(sliceId);
    }
  }

  private retry(sliceId: string, note?: string): void {
    const state = this.conn.transaction(() => {
      const at = this.now();
      if (!this.runtime.load(sliceId)) return writeMove(this.conn, { sliceId, event: 'retry', from: 'queued', at, hold: null });
      const building = this.building(sliceId);
      assertHeldAtStep(sliceId, building);
      const rt = this.refreshModels(building);
      const plan = this.retryRestart(rt, note);
      const kind = plan ? plan.kind : null;
      const restartAt = plan ? plan.step : null;
      const resumedStep = restartAt ?? rt.currentStep;
      // A fresh window: no retries used, and the routes tried on the steps it carries on from are tried again.
      const fresh = new Set([rt.currentStep, restartAt]);
      const triedRoutes = rt.triedRoutes.filter((tried) => !fresh.has(tried.step));
      // A retry also grants a fresh merge-conflict resolution and fresh rebase and lane repairs (entering or resuming one spends the first).
      const leavesQueue = kind === 'rebuild' || kind === 'mergeRepair' || resumedStep === RESOLVE_CONFLICT;
      const counters = {
        ...rt, retryCount: 0, nextRetryAt: null, triedRoutes,
        conflictResolutions: resumedStep === RESOLVE_CONFLICT ? 1 : 0,
        rebaseRepairs: resumedStep === POST_REBASE_REPAIR ? 1 : 0,
        ...freshRepairs(rt, resumedStep),
        mergeQueueSeq: leavesQueue ? null : rt.mergeQueueSeq,
      };
      this.runtime.saveCounters(sliceId, counters, at);
      this.runtime.reopenRun(rt.runId, at);
      writeMove(this.conn, { sliceId, at, runId: rt.runId, hold: null, ...restartMove(rt.currentStep, plan) });
      return leavesQueue ? 'requeued' : 'active';
    });
    if (state === 'queued') return this.pump();
    // Its merge place went with the restart, so the slices behind it in the merge queue land.
    if (state === 'requeued') this.options.mergeQueue.resume();
    this.drive(sliceId);
  }

  /**
   * The owner's feedback on a slice held for a decision restarts it at its repair step; null without feedback,
   * or when the workflow has no repair step (a plain retry).
   */
  private ownerFeedbackPlan(rt: SliceRuntime, feedback: string | undefined): RestartPlan | null {
    if (!feedback) return null;
    const repair = repairStep(rt.workflow);
    return repair ? { step: repair.step_name, reason: `The owner's feedback: ${feedback.slice(0, 200)}`, kind: 'repair', note: feedback } : null;
  }

  /** Which recovery step a retry restarts at, if any, and why; null when it resumes where it stands. */
  private retryRestart(rt: SliceRuntime, note?: string): RestartPlan | null {
    const feedback = rt.hold?.code === 'needs_decision' ? note?.trim() || undefined : undefined;
    const rebuild = this.rebuildFrom(rt);
    if (rebuild !== null) return { step: rebuild, reason: REBUILD_REASON, kind: 'rebuild', ...(feedback ? { note: feedback } : {}) };
    const owner = this.ownerFeedbackPlan(rt, feedback);
    if (owner !== null) return owner;
    const mergeRepair = this.mergeRepairFrom(rt);
    if (mergeRepair !== null) return { step: mergeRepair, reason: mergeRepair === CHECK_REPAIR ? CHECK_REPAIR_REASON : POST_REBASE_REPAIR_REASON, kind: 'mergeRepair' };
    const repair = this.repairFrom(rt);
    if (repair !== null) return { step: repair, reason: REPAIR_REASON, kind: 'repair' };
    return null;
  }

  /**
   * The repair a slice held as `merge_failed` restarts at when its merge check last failed or a merge repair did:
   * a check repair for a build that never moved (a merge failing as built, or a check repair), a post-rebase repair for
   * one brought up to date with newer work (a rebased merge, or a post-rebase repair). Retrying the merge would only
   * re-test the same failing build. Null when it resumes where it stands, as with a workflow that never repairs, or
   * after a repair that changed nothing: the fault may lie on the target branch, so only a fresh merge can tell.
   */
  private mergeRepairFrom(rt: SliceRuntime): string | null {
    if (rt.hold?.code !== 'merge_failed' || rt.workflow.onFailure === 'pause_owner') return null;
    const last = this.conn.prepare(LAST_SETTLED_DISPATCH).get(rt.runId) as { step: string; failureKind: string | null; basis: string | null } | undefined;
    if (!last || last.failureKind === 'empty_build') return null;
    const name = repairNamed(last);
    return name === null ? null : stepNamed(rt.workflow, name, null)?.step_name ?? null;
  }

  /**
   * The step a worktree delivery slice held past its build restarts at when nothing it built is there to carry on from
   * (no live build worktree, or no commit recorded in it): its first enabled build step before where it stands. Null
   * when it resumes where it stands.
   */
  private rebuildFrom(rt: SliceRuntime): string | null {
    const { workflow, runId } = rt;
    const at = workflow.steps.findIndex((each) => each.step_name === rt.currentStep);
    const step = workflow.steps[at];
    if (workflow.kind !== 'delivery' || !workflow.usesWorktree || !step || !AFTER_BUILD.has(step.step_type)) return null;
    const build = workflow.steps.slice(0, at).find((each) => each.enabled && each.step_type === 'agent');
    const { worktrees } = this.options;
    if (!build || worktrees.mergedBuildOf(runId)) return null;
    const worktree = worktrees.buildFor(runId);
    if (worktree && this.conn.prepare(BUILD_COMMITTED).get(runId, worktree.id, worktree.baseCommit)) return null;
    return build.step_name;
  }

  /** The repair step a slice held as `escalation_exhausted` at a check or review restarts at; null when it resumes where it stands. */
  private repairFrom(rt: SliceRuntime): string | null {
    // `pause_owner` never repairs (`onFailure`): the held step itself is tried again.
    if (rt.hold?.code !== 'escalation_exhausted' || rt.workflow.onFailure === 'pause_owner') return null;
    const step = rt.workflow.steps.find((each) => each.step_name === rt.currentStep);
    if (!step || !REPAIRABLE_AT.has(step.step_type)) return null;
    const repair = repairStep(rt.workflow);
    if (!repair) return null;
    if (repairsLeft(repair, laneOf(step, rt.repairLane), rt)) return null;
    // A repair that changed nothing held here so the retry re-checks at no AI cost: another repair would only repeat it.
    const last = this.conn.prepare(LAST_SETTLED_DISPATCH).get(rt.runId) as { step: string; failureKind: string | null } | undefined;
    if (last?.step === repair.step_name && last.failureKind === 'empty_build') return null;
    return this.hasUnrepairedFailure(rt.runId, step, repair.step_name) ? repair.step_name : null;
  }

  /** Whether `step` has a blocking failure newer than the latest passing repair (so a retry repairs it rather than re-running). */
  private hasUnrepairedFailure(runId: string, step: WorkflowStep, repairName: string): boolean {
    const last = this.conn.prepare(LAST_STEP_DISPATCH).get(runId, step.step_name) as { rowid: number; outcome: string | null; verdict: string | null } | undefined;
    if (!last) return false;
    const repaired = this.conn.prepare(LAST_PASSING_REPAIR).get(runId, repairName) as { rowid: number | null } | undefined;
    if (repaired?.rowid !== null && repaired?.rowid !== undefined && repaired.rowid > last.rowid) return false;
    // A review its runners could not run gave no findings; only a blocking ruling has findings to repair.
    if (step.step_type === 'review') return Boolean(last.verdict) && !approves(last.verdict as ReviewVerdict);
    return last.outcome === 'failed';
  }

  /**
   * `rt` with each step's `models` as the host's latest workflow of the same name lists them (a run keeps the workflow it
   * started on), kept on the run (inside the caller's transaction): a slice held for lack of a model or reviewer recovers once the owner fixes the slots.
   */
  private refreshModels(rt: SliceRuntime): SliceRuntime {
    const latest = this.options.snapshots().workflows?.workflows.find((each) => each.slug === rt.workflow.slug);
    if (!latest) return rt;
    const steps = rt.workflow.steps.map((step) => {
      const models = latest.steps.find((each) => each.step_name === step.step_name && each.step_type === step.step_type)?.models;
      return models && JSON.stringify(models) !== JSON.stringify(step.models) ? { ...step, models } : step;
    });
    if (steps.every((step, i) => step === rt.workflow.steps[i])) return rt;
    const workflow = { ...rt.workflow, steps };
    this.runtime.saveWorkflow(rt.runId, workflow, this.now());
    return { ...rt, workflow };
  }

  /** Retries the milestone's held release, and every held slice in it. */
  private async retryMilestone(milestoneId: string): Promise<void> {
    const releaseId = await this.releases.retryHeld(milestoneId);
    if (releaseId) this.driveRelease(releaseId);
    for (const { id } of this.conn.prepare(HELD_IN).all(milestoneId) as { id: string }[]) this.retry(id);
  }

  /** The owner accepts the held step as it is: the slice moves past it, completing when it was the last. */
  private accept(sliceId: string): void {
    const outcome = this.runner.accept(sliceId);
    if (outcome !== 'held') this.drive(sliceId);
  }

  /** The runtime of a slice being built (started, and neither finished nor put back); throws for any other. */
  private building(sliceId: string): SliceRuntime {
    const rt = this.runtime.load(sliceId);
    if (!rt || rt.state !== 'active') throw problem('slice_not_building', undefined, `Slice ${sliceId} is not being built`);
    return rt;
  }

  private sliceOfRun(runId: string): string {
    const row = this.conn.prepare(SLICE_OF_RUN).get(runId) as { sliceId: string | null } | undefined;
    if (!row?.sliceId) throw problem('slice_gone', undefined, `Run ${runId} builds no slice`);
    return row.sliceId;
  }

  /** Starts queued slices whose dependencies are done, in queue order, while fewer than the host's parallel limit are being built. */
  private pump(): void {
    const workflows = this.options.snapshots().workflows?.workflows;
    const availability = availabilityOf(this.options.snapshots(), this.now());
    if (this.closed || !workflows || !availability) return;
    const room = parallelSlicesOf(this.options.snapshots()) - (this.conn.prepare(BUILDING).get() as { n: number }).n;
    if (room <= 0) return;
    let held = false;
    for (const { id, slug } of this.conn.prepare(STARTABLE).all(room) as { id: string; slug: string }[]) {
      if (!this.halting.has(id)) held = this.startQueued(id, workflows.find((candidate) => candidate.slug === slug), slug, availability) || held;
    }
    // A held slice leaves the queue: those behind it start in its place.
    if (held) this.pump();
  }

  /**
   * What a queued slice starts on and what holds it. A handed-off pairing workspace skips the build (checked here, before
   * any model is asked for), so only the steps it will run need a model; one whose workspace is gone holds, never starting on an empty copy.
   */
  private queuedHold(sliceId: string, found: Workflow | undefined, slug: string, availability: Availability): { hold: UnifiedHold | null; workflow: Workflow | undefined; paired: string | null } {
    const work = pairedWorkOf(this.conn, sliceId);
    if (!work) return { hold: startHold(found, slug, availability), workflow: found, paired: null };
    const workflow = found && pairedWorkflow(found);
    const hold = work.worktreeId === null ? missingWorkspaceHold() : !work.free ? busyWorkspaceHold() : startHold(workflow, slug, availability);
    return { hold, workflow, paired: work.worktreeId };
  }

  /** Starts one queued slice and drives it, or holds it; true when it was held. */
  private startQueued(id: string, found: Workflow | undefined, slug: string, availability: Availability): boolean {
    const { hold, workflow, paired } = this.queuedHold(id, found, slug, availability);
    if (hold) commitMoves(this.conn, this.report, ['held'], (write) => write({ sliceId: id, event: 'hold', at: this.now(), hold }));
    else if (workflow) {
      this.runner.start(id, workflow, paired ?? undefined);
      this.drive(id);
    }
    return hold !== null;
  }

  private drive(sliceId: string): void {
    if (!this.halting.has(sliceId)) this.run(sliceId, () => this.advanceSteps(sliceId));
  }

  /** The owner's (or Lead's) answer to a release: its gate, a retry, an abort, the choice of its companion images or a fresh probe of them. */
  private async decideRelease({ releaseId, milestoneId, decision, note, imageOverrides }: RpcInput<'release.decide'>): Promise<void> {
    const ref = releaseId ?? milestoneId;
    if (ref === undefined) throw new Error('release.decide needs a releaseId or a milestoneId');
    if (imageOverrides !== undefined && !OVERRIDES_IMAGES.has(decision)) throw new Error('imageOverrides go with "go" or "set_images"');
    if (decision === 'abort') await this.abortRelease(ref);
    else if (decision === 'set_images') this.releases.setImages(ref, imageOverrides ?? {});
    else if (decision === 'reprobe') this.driveRelease(await this.releases.reprobe(ref));
    else await this.answerGate(ref, decision, note, imageOverrides);
  }

  /** `go`, `notYet` or `dismiss` at the gate, or a `retry` of a held release; the release is driven on when it goes or retries. */
  private async answerGate(ref: string, decision: 'go' | 'notYet' | 'dismiss' | 'retry', note: string | undefined, imageOverrides: ImageOverrides | undefined): Promise<void> {
    const drive = decision === 'retry' ? await this.releases.retryHeld(ref) : this.releases.decide(ref, decision, note, imageOverrides);
    if (decision === 'retry' && drive === null) throw problem('release_not_paused', undefined, `Release ${ref} is not held`);
    if (drive) this.driveRelease(drive);
  }

  /** Aborts the open release `ref`, then waits for its driver and any step in flight to settle, so its worktree is gone when this answers. */
  private async abortRelease(ref: string): Promise<void> {
    const releaseId = this.releases.abortRelease(ref);
    const key = `release:${releaseId}`;
    for (let work = this.driving.get(key); work; work = this.driving.get(key)) await work;
    await this.options.settled(key);
  }

  private driveRelease(releaseId: string): void { this.run(`release:${releaseId}`, () => this.releases.advance(releaseId, () => !this.closed)); }

  /** Runs `work` under `key` unless it is already running, in which case it runs once more after. */
  private run(key: string, work: () => Promise<void>): void {
    if (this.closed) return;
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (this.driving.has(key)) { this.again.add(key); return; }
    const running = work().catch(fail(`driving ${key}`)).finally(() => {
      this.driving.delete(key);
      if (!this.again.delete(key)) this.pump();
      else if (!key.startsWith('release:')) this.drive(key);
      else this.driveRelease(key.slice('release:'.length));
      this.wakeMergeWaiters();
    });
    this.driving.set(key, running);
  }

  /** Advances the slice one dispatch at a time until it waits, is held or is done. */
  private async advanceSteps(sliceId: string): Promise<void> {
    let runId: string | undefined;
    while (!this.closed && !this.halting.has(sliceId)) {
      const rt = this.runtime.load(sliceId);
      runId = await this.runNow(runId, rt);
      if (rt?.state === 'completed') return this.completed(sliceId);
      const availability = availabilityOf(this.options.snapshots(), this.now());
      if (!availability || this.heldOnRoute(sliceId, availability)) return;
      const result = await this.runner.advance(sliceId);
      this.wakeMergeWaiters();
      if (result.status === 'progressed') continue;
      if (result.status === 'waiting' && result.until !== null && !this.closed) {
        this.timers.set(sliceId, setTimeout(() => this.drive(sliceId), Math.max(0, result.until - this.now())));
      }
      if (result.status === 'done') await this.completed(sliceId);
      return;
    }
  }

  /** Holds back a merge a neighbour is about to join; one stopped or drained while git was read is not dispatched. */
  private async beforeMerge(rt: SliceRuntime): ReturnType<MergeCoalesce['hold']> {
    // A failed look is no reason to wait: the merge itself meets the same trouble and reports it.
    const wait = await this.coalesce.hold(rt).catch((error: unknown) => (fail(`checking whether ${rt.sliceId} should wait to merge`)(error), null));
    return this.closed || this.halting.has(rt.sliceId) ? { status: 'waiting', until: null } : wait;
  }

  private wakeMergeWaiters(): void {
    if (this.closed) return;
    for (const sliceId of this.coalesce.released()) this.drive(sliceId);
  }

  /** The run the slice stands in now; one a replan ended for a fresh run has its copy removed, as it is not worked in again. */
  private async runNow(before: string | undefined, rt: SliceRuntime | undefined): Promise<string | undefined> {
    // The step that just ended may have kept its merge place to run again, then lost it to a hold: those behind it land.
    if (before !== undefined && rt?.hold) this.options.mergeQueue.resume();
    if (before !== undefined && rt?.runId !== before) await this.options.worktrees.removeForRun(before);
    return rt?.runId;
  }

  private heldOnRoute(sliceId: string, availability: Availability): boolean {
    const rt = this.runtime.load(sliceId);
    if (!rt || rt.state !== 'active' || rt.hold !== null) return false;
    const hold = routeHold(this.conn, rt, availability, replanStepOf(this.options.snapshots()));
    if (hold) commitMoves(this.conn, this.report, ['held'], (write) => write({ sliceId, event: 'hold', runId: rt.runId, at: this.now(), hold }));
    return hold !== null;
  }

  /** A slice is done: its worktree goes, and when it was its milestone's last, the milestone's release is prepared. */
  private async completed(sliceId: string): Promise<void> {
    const releaseId = this.releases.sliceDone(sliceId);
    const runId = this.runtime.load(sliceId)?.runId;
    if (runId) await this.options.worktrees.removeForRun(runId);
    this.milestonesDone([this.milestoneOf(sliceId)]);
    if (releaseId) this.prepareRelease(releaseId);
    this.options.onMerged?.();
  }

  /**
   * Inside the transaction that holds or completes `sliceId`: mails Lead what of it is news (`outcome-mail.ts`).
   * What it answers, run once that committed, wakes that session (`onMail`).
   */
  private readonly report: Report = (sliceId, outcome) => {
    const row = this.conn.prepare(SLICE_OUTCOME).get(sliceId) as OutcomeRow | undefined;
    if (!row) return () => {};
    const to = mailOutcome(this.conn, sliceId, row, outcome, this.now(), this.options.blobs);
    return () => {
      if (to !== null) this.options.onMail?.(to);
    };
  };

  /** Pull requests a sync found merged put their slices (or a milestone's) on the target branch: the releases they complete are prepared. */
  pullRequestsMerged({ sliceIds, milestoneIds }: MergedPullRequests): void {
    for (const sliceId of sliceIds) {
      const releaseId = this.releases.sliceDone(sliceId);
      if (releaseId) this.prepareRelease(releaseId);
    }
    for (const milestoneId of milestoneIds) this.milestoneLanded(milestoneId);
    // Several slices of one milestone may land in one sync: it finished once.
    this.milestonesDone([...sliceIds.map((sliceId) => this.milestoneOf(sliceId)), ...milestoneIds]);
    if (sliceIds.length > 0 && milestoneIds.length === 0) this.options.onMerged?.();
  }

  /** Its slices now sit on the target branch: under `auto_on_milestone` the milestone's release is prepared, as a last slice's merge would. */
  private milestoneLanded(milestoneId: string): void {
    const row = this.conn.prepare(LANDED_UNPINNED).get(milestoneId) as { id: string } | undefined;
    const releaseId = row ? this.releases.sliceDone(row.id) : null;
    if (releaseId) this.prepareRelease(releaseId);
    this.options.onMerged?.();
  }

  private milestoneOf(sliceId: string): string | null {
    return (this.conn.prepare(SLICE_MILESTONE).get(sliceId) as { id: string | null } | undefined)?.id ?? null;
  }

  /** Tells `onMilestoneCompleted` once when any of `milestoneIds` just finished, independent of release cadence and open releases. */
  private milestonesDone(milestoneIds: readonly (string | null)[]): void {
    const done = [...new Set(milestoneIds)].some((id) => id !== null && this.conn.prepare(MILESTONE_DONE).get(id) !== undefined);
    if (done) this.options.onMilestoneCompleted?.();
  }

  private prepareRelease(releaseId: string): void { if (this.releases.prepare(releaseId)) this.driveRelease(releaseId); }
}
