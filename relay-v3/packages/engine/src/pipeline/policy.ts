// What happens after a step fails: the workflow's `onFailure` policy as one pure decision, so every runner path and
// every test reads the same rule.
import type { DispatchId, ReviewVerdict, Workflow, WorkflowStep } from '@relay-v3/contract';
import { holdOf, type HoldDetail, type UnifiedHold } from './fsm';

/** What the runner does next about a failed step. */
export type FailureAction =
  /** Runs the step again: after a backoff, or at once (`immediate`) as the one rerun a failed test run gets. */
  | { readonly kind: 'retry'; readonly immediate?: true }
  | { readonly kind: 'repair'; readonly step: WorkflowStep }
  | { readonly kind: 'replan' }
  | { readonly kind: 'owner'; readonly hold: UnifiedHold };

/**
 * Why a step failed, when its adapter knows: tests that ran and failed, a check that never ran or ran out of time (an
 * environment or setup fault a repair cannot fix), or a merge that cannot land as it is (it conflicted with main, or
 * there is nothing committed to merge).
 */
export type FailureKind = 'tests_failed' | 'did_not_run' | 'timed_out' | 'merge_conflict';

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
 * The action for `failure`, in order: a `needs_decision` verdict always goes straight to the owner; a check that did
 * not run or timed out, and a merge conflict, go straight to the owner too, with no retry and no paid repair; tests that
 * failed rerun once at once, and no more; any other failed dispatch (not a verdict) retries while its step has retries
 * left; `pause_owner` stops there, as does a merge (its failure holds); a repairable failure runs the repair step
 * while it has attempts left (1 + its `max_retries` per run); `repair_then_replan` then replans once; anything left
 * goes to the owner.
 */
export function onFailure(failure: Failure): FailureAction {
  const { workflow, step, verdict } = failure;
  if (verdict === 'needs_decision') {
    const detail = { code: 'needs_decision' as const, dispatchId: failure.dispatchId, summary: failure.error, findings: [...failure.findings] };
    return owner(detail);
  }
  const again = faultHold(failure) ?? retry(failure);
  if (again) return again;
  if (workflow.onFailure === 'pause_owner' || !REPAIRABLE.has(step.step_type)) return exhausted(failure);
  const repair = repairStep(workflow);
  if (repair && failure.repairsUsed < repair.max_retries + 1) return { kind: 'repair', step: repair };
  if (workflow.onFailure === 'repair_then_replan' && !failure.replanUsed) return { kind: 'replan' };
  return exhausted(failure);
}

/** A check that never ran or timed out, or a merge that cannot land: no retry or repair can fix it, so the owner decides. */
function faultHold(failure: Failure): FailureAction | null {
  const { failureKind, step, error } = failure;
  if (failureKind === 'did_not_run' || failureKind === 'timed_out') return owner({ code: 'check_did_not_run', stepName: step.step_name, lastError: error });
  return failureKind === 'merge_conflict' ? mergeFailed(failure) : null;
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
