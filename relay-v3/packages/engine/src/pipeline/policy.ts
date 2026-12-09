// What happens after a step fails: the workflow's `onFailure` policy as one pure decision, so every runner path and
// every test reads the same rule.
import { RUNNER_ABORT_KINDS, type DispatchId, type ReviewVerdict, type StepFailureKind, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { holdOf, type HoldDetail, type UnifiedHold } from './fsm';

/** What the runner does next about a failed step. */
export type FailureAction =
  /** Runs the step again: after a backoff, or at once (`immediate`) as the one rerun a failed test run gets. */
  | { readonly kind: 'retry'; readonly immediate?: true }
  /** A review its runner could not run (no verdict): its route is marked failed and the next reviewer runs at once. */
  | { readonly kind: 'switch' }
  /** A merge that conflicted with main: the slice gives up its queue place and a Coder resolves it, once. */
  | { readonly kind: 'resolve_conflict'; readonly step: WorkflowStep }
  | { readonly kind: 'repair'; readonly step: WorkflowStep }
  | { readonly kind: 'replan' }
  | { readonly kind: 'owner'; readonly hold: UnifiedHold };

/**
 * Why a step failed, when its adapter knows (`step_dispatches.failure_kind`): tests that ran and failed, a check that
 * never ran or ran out of time (an environment or setup fault a repair cannot fix), a merge that conflicted with main or
 * found nothing committed to merge, a repair that strayed out of scope, or a runner that ended with no verdict.
 */
export type FailureKind = StepFailureKind;

/** The current step the one replan runs as, so a restart mid-replan replans again rather than losing it. */
export const REPLAN = 'replan';
/** The step name a merge-conflict resolution runs under: the Coder's repair, on the slice's rebased build. */
export const RESOLVE_CONFLICT = 'resolve_conflict';
/** Conflict resolutions a slice gets per owner retry. */
const CONFLICT_RESOLUTIONS = 1;

const RUNNER_ABORTS: ReadonlySet<string> = new Set(RUNNER_ABORT_KINDS);
/** Whether `kind` is a runner aborting (no verdict, an error, blocked blank) rather than a verdict on the work. */
export const isRunnerAbort = (kind: FailureKind | undefined): boolean => kind !== undefined && RUNNER_ABORTS.has(kind);

/** One failed dispatch and what the slice has already spent on recovering. */
export interface Failure {
  readonly workflow: Workflow;
  readonly step: WorkflowStep;
  readonly dispatchId: DispatchId;
  readonly attempt: number;
  /** A reviewer's verdict; any verdict other than `approve` fails the step without a retry. */
  readonly verdict: ReviewVerdict | null;
  readonly error: string;
  readonly failureKind?: FailureKind | undefined;
  readonly findings: readonly string[];
  /** The paths a merge conflicted on, if any. */
  readonly files?: readonly string[] | undefined;
  readonly retriesUsed: number;
  /** Repairs already run in this run. */
  readonly repairsUsed: number;
  readonly replanUsed: boolean;
  /** Merge-conflict resolutions already run since the owner last retried (`pipeline_runtime.conflict_resolutions`). */
  readonly conflictResolutionsUsed?: number;
}

/** Only a failed check or a review asking for changes is something a repair can fix. */
const REPAIRABLE = new Set(['command', 'review', 'repair']);

/** Reruns a failed test run gets before a repair (a check) or a hold (a merge): a flaky test passes on its own. */
const FLAKY_RERUNS = 1;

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

/**
 * The action for `failure`, in order: a `needs_decision` verdict always goes straight to the owner; a review that ended
 * with no verdict at all never repairs or replans: a runner abort switches to the next reviewer at once, anything else
 * retries while it may and then holds; a check that did not run or timed out goes straight to the owner, with no retry
 * and no paid repair; a merge conflict is resolved once and then holds, as an empty build does at once; tests that
 * failed rerun once at once, and no more; any other failed dispatch (not a verdict) retries while its step has retries
 * left; `pause_owner` stops there, as does a merge (its failure holds); a repairable failure runs the repair step while
 * it has attempts left (1 + its `max_retries` per run); `repair_then_replan` then replans once; anything left goes to
 * the owner.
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
  const repair = repairStep(workflow);
  if (repair && failure.repairsUsed < repair.max_retries + 1) return { kind: 'repair', step: repair };
  if (workflow.onFailure === 'repair_then_replan' && !failure.replanUsed) return { kind: 'replan' };
  return exhausted(failure);
}

/** A review that gave no verdict: a runner abort switches reviewer, anything else retries while it may, then holds. Never a repair. */
function unrun(failure: Failure): FailureAction | null {
  if (failure.step.step_type !== 'review' || failure.verdict !== null) return null;
  return isRunnerAbort(failure.failureKind) ? { kind: 'switch' } : retry(failure) ?? exhausted(failure);
}

/**
 * A check that never ran or timed out, or a merge that cannot land: no retry or repair can fix it. A conflict gets its
 * one resolution first; an empty build, a spent resolution or a workflow with no Coder to resolve it holds.
 */
function faultHold(failure: Failure): FailureAction | null {
  const { failureKind, step, error, workflow } = failure;
  if (failureKind === 'did_not_run' || failureKind === 'timed_out') return owner({ code: 'check_did_not_run', stepName: step.step_name, lastError: error });
  if (failureKind === 'empty_build') return mergeFailed(failure);
  // A resolution that failed has already rolled back: what is left is the owner's.
  if (step.step_name === RESOLVE_CONFLICT) return mergeFailed(failure);
  if (failureKind !== 'merge_conflict') return null;
  const resolver = conflictStep(workflow);
  const spent = (failure.conflictResolutionsUsed ?? 0) >= CONFLICT_RESOLUTIONS;
  return resolver && !spent && step.step_type === 'merge' ? { kind: 'resolve_conflict', step: resolver } : mergeFailed(failure);
}

/**
 * The step a slice stands on: one of its workflow's own, or the two the runner adds to it, the one replan (on
 * `replanStep`, as an `agent`) and the one conflict resolution; undefined when it is none of them.
 */
export function stepNamed(workflow: Workflow, name: string | null, replanStep: WorkflowStep | null): WorkflowStep | undefined {
  const own = workflow.steps.find((candidate) => candidate.step_name === name);
  if (own) return own;
  if (name === REPLAN && replanStep) return { ...replanStep, step_name: REPLAN, step_type: 'agent' };
  return name === RESOLVE_CONFLICT ? conflictStep(workflow) : undefined;
}

/** Tests that failed rerun once at once; any other failed dispatch (not a verdict) retries while its step has retries left. */
function retry({ step, verdict, failureKind, retriesUsed }: Failure): FailureAction | null {
  if (failureKind === 'tests_failed') return retriesUsed < FLAKY_RERUNS ? { kind: 'retry', immediate: true } : null;
  return verdict === null && step.step_type !== 'repair' && retriesUsed < step.max_retries ? { kind: 'retry' } : null;
}

/** Recovery is spent: a merge step's failure is a failed merge, any other step's an exhausted escalation. */
function exhausted(failure: Failure): FailureAction {
  const { step, attempt, error } = failure;
  if (step.step_type === 'merge') return mergeFailed(failure);
  return owner({ code: 'escalation_exhausted', stepName: step.step_name, attempts: attempt, lastError: error });
}

/** Holds on a failed merge, told in the merge's own error and conflicted paths so the owner sees why it did not land. */
function mergeFailed({ error, files = [] }: Failure): FailureAction {
  const hold = holdOf({ code: 'merge_failed', files: [...files], lastError: error });
  return { kind: 'owner', hold: { ...hold, reason: error.trim() || hold.reason } };
}

/** Holds for the owner on `detail`. */
function owner(detail: HoldDetail): FailureAction {
  return { kind: 'owner', hold: holdOf(detail) };
}
