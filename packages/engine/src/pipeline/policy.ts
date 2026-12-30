// What happens after a step fails: the workflow's `onFailure` policy as one pure decision, so every runner path and
// every test reads the same rule.
import { MERGE_REPAIR_STEP_NAMES, RECOVERY_STEPS, RETIRED_RECOVERY_STEP_NAMES, RUNNER_ABORT_KINDS, type DispatchId, type ReviewVerdict, type StepFailureKind, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { holdOf, type HoldDetail, type UnifiedHold } from './fsm';

/** What the runner does next about a failed step. */
export type FailureAction =
  /** Runs the step again: after a backoff, or at once (`immediate`) as the one rerun a failed test run gets. */
  | { readonly kind: 'retry'; readonly immediate?: true }
  /** A review its runner could not run (no verdict): its route is marked failed and the next reviewer runs at once. */
  | { readonly kind: 'switch' }
  /** A merge that conflicted with main: the slice gives up its queue place and a Coder resolves it, a bounded number of times. */
  | { readonly kind: 'resolve_conflict'; readonly step: WorkflowStep }
  /** A build that fails the project's checks as built: the slice gives up its queue place and a Coder repairs it where it stands, within the check-repair budget. */
  | { readonly kind: 'check_repair'; readonly step: WorkflowStep }
  /** A build that fails its checks once rebased onto newer work: a Coder repairs it on the rebased build, a bounded number of times. */
  | { readonly kind: 'post_rebase_repair'; readonly step: WorkflowStep }
  | { readonly kind: 'repair'; readonly step: WorkflowStep }
  | { readonly kind: 'replan' }
  /** Holds for the owner; `heldAt` names the step the slice stands on while held (default: the failed step, or the merge for a failed merge). */
  | { readonly kind: 'owner'; readonly hold: UnifiedHold; readonly heldAt?: string };

/**
 * Why a step failed, when its adapter knows (`step_dispatches.failure_kind`): tests that ran and failed, a check that
 * never ran or ran out of time (an environment or setup fault a repair cannot fix), a merge that conflicted with main or
 * found nothing committed to merge, a repair that strayed out of scope, or a runner that ended with no verdict.
 */
export type FailureKind = StepFailureKind;

/** The step name a merge-conflict resolution runs under: the Coder's repair, on the slice's rebased build. */
export const RESOLVE_CONFLICT = RECOVERY_STEPS.resolveConflict;
/** Conflict resolutions a slice gets per owner retry. */
const CONFLICT_RESOLUTIONS = 3;
/** The step name a check repair runs under: the Coder's repair, in place on the build whose checks failed as built. */
export const CHECK_REPAIR = RECOVERY_STEPS.checkRepair;
/** The step name a post-rebase repair runs under: the Coder's repair, on the rebased build whose checks failed. */
export const POST_REBASE_REPAIR = RECOVERY_STEPS.postRebaseRepair;
/** The name older history gave every merge-time repair; it reads as a post-rebase repair. */
export const REBASE_REPAIR = RETIRED_RECOVERY_STEP_NAMES[0];
const MERGE_REPAIRS: ReadonlySet<string> = new Set(MERGE_REPAIR_STEP_NAMES);
/** Whether `name` is a repair of a failed merge check (a check repair or a post-rebase repair, retired name included). */
export const isMergeRepair = (name: string): boolean => MERGE_REPAIRS.has(name);
/** Whether `name` replays the build onto its latest target before it repairs. */
export const replaysBuild = (name: string): boolean => name === POST_REBASE_REPAIR || name === REBASE_REPAIR;
/** The current step the one replan runs as, so a restart mid-replan replans again rather than losing it. */
export const REPLAN = RECOVERY_STEPS.replan;
/** Post-rebase repairs a slice gets per owner retry. */
const MAX_REBASE_REPAIRS = 2;
/** How a failed merge that is not a clash is told; the clash is `merge_failed`'s own sentence. */
const EMPTY_BUILD_HOLD = 'The build didn’t change anything, so there’s nothing to merge. Retry to build it again.';
const IDLE_MERGE_REPAIR_HOLD = 'The repair found nothing to change. Retry to check the merge again.';
const MERGE_FAILED_HOLD = 'The slice couldn’t be merged. Open the build to see why, then retry the merge.';

const RUNNER_ABORTS: ReadonlySet<string> = new Set(RUNNER_ABORT_KINDS);
/** Whether `kind` is a runner aborting (no verdict, an error) rather than a verdict on the work. */
export const isRunnerAbort = (kind: FailureKind | undefined): boolean => kind !== undefined && RUNNER_ABORTS.has(kind);

/** Which budget a repair draws on: `review` for a reviewer's findings, `check` for everything else (a failed check, a failed build). */
export type RepairLane = 'check' | 'review';

/** The lane a failure of `step` is repaired in: a failing repair stays in the lane it was scheduled for. */
export function laneOf(step: WorkflowStep, repairLane: RepairLane | null): RepairLane {
  if (step.step_type === 'review') return 'review';
  return step.step_type === 'repair' && repairLane !== null ? repairLane : 'check';
}

/** Whether `lane` has a repair left: each lane gets 1 + the repair step's `max_retries`, check and review counted apart. */
export function repairsLeft(repair: WorkflowStep, lane: RepairLane, spent: { readonly checkRepairs: number; readonly reviewRepairs: number }): boolean {
  return (lane === 'review' ? spent.reviewRepairs : spent.checkRepairs) < repair.max_retries + 1;
}

/** One failed dispatch and what the slice has already spent on recovering. */
export interface Failure {
  readonly workflow: Workflow;
  readonly step: WorkflowStep;
  readonly dispatchId: DispatchId;
  readonly attempt: number;
  /** A reviewer's blocking verdict (`approve` and `approve_with_fixes` pass, so never fail a step); it fails the step without a retry. */
  readonly verdict: Exclude<ReviewVerdict, 'approve' | 'approve_with_fixes'> | null;
  readonly error: string;
  readonly failureKind?: FailureKind | undefined;
  readonly findings: readonly string[];
  /** The paths a merge conflicted on, if any. */
  readonly files?: readonly string[] | undefined;
  readonly retriesUsed: number;
  /** Repairs of failed checks already run since the owner last retried; independent of `reviewRepairs`. */
  readonly checkRepairs: number;
  /** Repairs of review findings already run since the owner last retried. */
  readonly reviewRepairs: number;
  /** The lane the repair in flight was scheduled for, so a failing repair draws on its own lane's budget; null before any repair. */
  readonly repairLane: RepairLane | null;
  /** A check has passed in this run: its worktree holds working code that a replan would wipe. */
  readonly hasPassingCheck: boolean;
  readonly replanUsed: boolean;
  /** Merge-conflict resolutions already run since the owner last retried (`pipeline_runtime.conflict_resolutions`). */
  readonly conflictResolutionsUsed?: number;
  /** Post-rebase repairs already run since the owner last retried (`pipeline_runtime.rebase_repairs`). */
  readonly rebaseRepairsUsed?: number;
  /** What the failed merge's check ran on (`$.mergeCheck.basis`); absent reads as `as_built`: a rebase is never claimed without evidence. */
  readonly mergeBasis?: 'as_built' | 'rebased' | undefined;
  /** The failed check ran on a build a merge recovery (a conflict resolution or a rebase repair) just changed. */
  readonly inMergeRecovery?: boolean;
}

/** Only a failed check or a review asking for changes is something a repair can fix. */
const REPAIRABLE = new Set(['command', 'review', 'repair']);

/** The workflow's enabled repair step, if it has one. */
export function repairStep(workflow: Workflow): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.enabled && step.step_type === 'repair');
}

/**
 * The step a merge conflict is resolved on: the workflow's repair step (else its first build step) as a `repair` named
 * `resolve_conflict`, so the Coder's models and limits run it; undefined when the workflow has neither.
 */
export function conflictStep(workflow: Workflow): WorkflowStep | undefined {
  const coder = repairStep(workflow) ?? workflow.steps.find((step) => step.enabled && step.step_type === 'agent');
  return coder ? { ...coder, step_name: RESOLVE_CONFLICT, step_type: 'repair' } : undefined;
}

/** Where checks start again after a repair: the first check or review. */
export function recheckStep(workflow: Workflow): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.enabled && (step.step_type === 'command' || step.step_type === 'review'));
}

/** The step a failed merge check is repaired on: the workflow's repair step under a recovery name. */
function mergeRepairStep(workflow: Workflow, name: string): WorkflowStep | undefined {
  const repair = repairStep(workflow);
  return repair ? { ...repair, step_name: name } : undefined;
}

/**
 * The action for `failure`, in order: a `needs_decision` verdict always goes straight to the owner; a review that ended
 * with no verdict at all never repairs or replans: a runner abort switches to the next reviewer at once, anything else
 * retries while it may and then holds; a check that did not run or timed out goes straight to the owner, with no retry
 * and no paid repair; a merge conflict is resolved up to three times (sibling merges can outrace a resolution) and then
 * holds; an empty build holds at once, as does a repair that changed nothing; a merge whose checks fail on a build
 * that never moved gets a check repair in place (1 + the repair step's retries), one that fails once rebased (or on the
 * check after a conflict resolution) a post-rebase repair, up to twice; a repair that failed runs again within its
 * budget; once spent the owner decides, never a replan of reviewed code, and never a blind retry; tests that
 * failed rerun once at once, and no more; any other failed dispatch (not a verdict) retries while its step has retries
 * left; `pause_owner` stops there, as does a merge (its failure holds); a repairable failure runs the repair step while
 * it has attempts left (1 + its `max_retries` per lane, check and review counted apart); `repair_then_replan` then
 * replans once, but only a failed check or build whose tests never passed; anything left goes to the owner with its
 * worktree intact.
 */
export function onFailure(failure: Failure): FailureAction {
  const { workflow, step, verdict } = failure;
  if (verdict === 'needs_decision') {
    const detail = { code: 'needs_decision' as const, dispatchId: failure.dispatchId, summary: failure.error, findings: [...failure.findings] };
    return owner(detail);
  }
  const again = unrun(failure) ?? faultHold(failure) ?? retry(failure);
  if (again) return again;
  if (workflow.onFailure === 'pause_owner' || !REPAIRABLE.has(step.step_type)) return exhausted(failure);
  return repairOrReplan(failure);
}

/** A repairable failure: repair while its lane has attempts left, else the one replan if the work may be wiped, else hold. */
function repairOrReplan(failure: Failure): FailureAction {
  const { workflow, step } = failure;
  const repair = repairStep(workflow);
  const lane = laneOf(step, failure.repairLane);
  if (repair && repairsLeft(repair, lane, failure)) return { kind: 'repair', step: repair };
  // Replan wipes the worktree, so only work whose tests never passed is replanned; anything else holds with it intact.
  const wipeable = !failure.hasPassingCheck && step.step_type !== 'review' && lane === 'check';
  if (workflow.onFailure === 'repair_then_replan' && !failure.replanUsed && wipeable) return { kind: 'replan' };
  return exhausted(failure);
}

/** A review that gave no verdict: a runner abort switches reviewer, anything else retries while it may, then holds. Never a repair. */
function unrun(failure: Failure): FailureAction | null {
  if (failure.step.step_type !== 'review' || failure.verdict !== null) return null;
  return isRunnerAbort(failure.failureKind) ? { kind: 'switch' } : retry(failure) ?? exhausted(failure);
}

/**
 * A check that never ran or timed out, or a merge that cannot land: no retry or repair can fix it. A conflict gets a
 * resolution while any are left; an empty build, a failed resolution, spent resolutions or a workflow with no Coder to
 * resolve it holds.
 */
function faultHold(failure: Failure): FailureAction | null {
  const { failureKind, step, error, workflow } = failure;
  if (failureKind === 'did_not_run' || failureKind === 'timed_out') return owner({ code: 'check_did_not_run', stepName: step.step_name, lastError: error });
  // A resolution that failed has already rolled back: what is left is the owner's.
  if (step.step_name === RESOLVE_CONFLICT) return mergeFailed({ ...failure, failureKind: 'merge_conflict' });
  if (failureKind === 'empty_build') return emptyBuild(failure);
  const repaired = mergeRepair(failure);
  if (repaired) return repaired;
  if (failureKind !== 'merge_conflict') return null;
  const resolver = conflictStep(workflow);
  const spent = (failure.conflictResolutionsUsed ?? 0) >= CONFLICT_RESOLUTIONS;
  return resolver && !spent && step.step_type === 'merge' ? { kind: 'resolve_conflict', step: resolver } : mergeFailed(failure);
}

/** An empty build holds as a failed merge. A repair that changed nothing would only repeat itself, so it holds at once too, and the owner's retry re-checks at no AI cost. */
function emptyBuild(failure: Failure): FailureAction {
  return failure.step.step_type === 'repair' ? idleRepair(failure) : mergeFailed(failure);
}

/** An idle merge repair holds at the merge; an idle check-lane repair holds at the check that failed it; any other holds at the repair. */
function idleRepair(failure: Failure): FailureAction {
  const { step, error, workflow } = failure;
  if (isMergeRepair(step.step_name)) return mergeFailed(failure, IDLE_MERGE_REPAIR_HOLD);
  const recheck = recheckStep(workflow);
  const hold = holdOf({ code: 'escalation_exhausted', stepName: step.step_name, attempts: failure.attempt, lastError: error });
  // Only a repair a failed check started stands on the check: an owner-feedback repair (no lane) holds at the repair, so a retry still asks for the change.
  return failure.repairLane === 'check' && recheck?.step_type === 'command' ? { kind: 'owner', hold, heldAt: recheck.step_name } : { kind: 'owner', hold };
}

/** Which repair a merge check failure needs: `check` for a build that never moved, `rebased` for one brought up to date with newer work. */
function repairRoute(failure: Failure): 'check' | 'rebased' | null {
  const { step, failureKind } = failure;
  if (step.step_name === CHECK_REPAIR) return 'check';
  if (replaysBuild(step.step_name)) return 'rebased';
  if (failureKind !== 'tests_failed') return null;
  if (step.step_type === 'merge') return failure.mergeBasis === 'rebased' ? 'rebased' : 'check';
  // A check on a build a conflict resolution just rebased.
  return step.step_type === 'command' && failure.inMergeRecovery === true ? 'rebased' : null;
}

/** How a merge check failure is told when no repair (more) is coming: what it ran on, and how many automatic repairs were spent. */
function stillFailing(route: 'check' | 'rebased', spent: number): string {
  const what = route === 'rebased'
    ? 'The build fails the project’s checks once it’s brought up to date with the main branch.'
    : 'The build fails the project’s checks.';
  const after = spent === 0 ? what : what.replace('fails', 'still fails').replace(/\.$/, ` after ${spent} automatic ${spent === 1 ? 'repair' : 'repairs'}.`);
  return `${after} Fix it on the slice’s branch, then retry the merge.`;
}

/**
 * A merge check that failed: repaired where the build stands (it never moved) or on the rebased build (newer work
 * broke it), or a failed such repair, repaired again within its budget (check repairs: 1 + the repair step's retries;
 * post-rebase repairs: two). With no repair left, or a workflow that never repairs, the owner decides: reviewed code is
 * never wiped for a replan. Null for any other failure.
 */
function mergeRepair(failure: Failure): FailureAction | null {
  const route = repairRoute(failure);
  if (route === null) return null;
  const { workflow } = failure;
  const repairer = workflow.onFailure === 'pause_owner' ? undefined : repairStep(workflow);
  const spent = route === 'check' ? failure.checkRepairs : failure.rebaseRepairsUsed ?? 0;
  if (!repairer) return mergeFailed(failure, stillFailing(route, 0));
  const budget = route === 'check' ? repairer.max_retries + 1 : MAX_REBASE_REPAIRS;
  // The raw test output rides in the hold's detail (`lastError`), never in the sentence.
  if (spent >= budget) return mergeFailed(failure, stillFailing(route, spent));
  return route === 'check'
    ? { kind: 'check_repair', step: mergeRepairStep(workflow, CHECK_REPAIR) ?? repairer }
    : { kind: 'post_rebase_repair', step: mergeRepairStep(workflow, POST_REBASE_REPAIR) ?? repairer };
}

/**
 * The step a slice stands on: one of its workflow's own, or the three the runner adds to it, the one replan (on
 * `replanStep`, as an `agent`), the one conflict resolution and the two merge repairs; undefined when it is none of them.
 */
export function stepNamed(workflow: Workflow, name: string | null, replanStep: WorkflowStep | null): WorkflowStep | undefined {
  const own = workflow.steps.find((candidate) => candidate.step_name === name);
  if (own) return own;
  if (name === REPLAN && replanStep) return { ...replanStep, step_name: REPLAN, step_type: 'agent' };
  if (name === RESOLVE_CONFLICT) return conflictStep(workflow);
  return name !== null && isMergeRepair(name) ? mergeRepairStep(workflow, name) : undefined;
}

/**
 * A failed dispatch retries while its step has `max_retries` left. Failed tests rerun at once (a flaky test passes on its
 * own); any other failed dispatch (not a verdict) backs off. A step with `max_retries` 0 goes straight on to repair.
 */
function retry({ step, verdict, failureKind, retriesUsed }: Failure): FailureAction | null {
  if (retriesUsed >= step.max_retries) return null;
  if (failureKind === 'tests_failed') return { kind: 'retry', immediate: true };
  return verdict === null && step.step_type !== 'repair' ? { kind: 'retry' } : null;
}

/** Recovery is spent: a merge step's failure is a failed merge, any other step's an exhausted escalation. */
function exhausted(failure: Failure): FailureAction {
  const { step, attempt, error } = failure;
  if (step.step_type === 'merge') return mergeFailed(failure);
  return owner({ code: 'escalation_exhausted', stepName: step.step_name, attempts: attempt, lastError: error });
}

/**
 * Holds on a failed merge, told in `reason` (else a sentence chosen by how it failed; a clash is the hold's own) with the
 * conflicted paths. The merge's raw error (branch names, commit hashes, git output) stays in the detail's `lastError`.
 */
function mergeFailed({ error, files = [], failureKind }: Failure, reason?: string): FailureAction {
  const hold = holdOf({ code: 'merge_failed', files: [...files], lastError: error });
  const told = failureKind === 'merge_conflict' ? hold.reason : failureKind === 'empty_build' ? EMPTY_BUILD_HOLD : MERGE_FAILED_HOLD;
  return { kind: 'owner', hold: { ...hold, reason: reason ?? told } };
}

/** Holds for the owner on `detail`. */
function owner(detail: HoldDetail): FailureAction {
  return { kind: 'owner', hold: holdOf(detail) };
}
