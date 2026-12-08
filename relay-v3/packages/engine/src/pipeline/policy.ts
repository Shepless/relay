// What happens after a step fails: the workflow's `onFailure` policy as one pure decision, so every runner path and
// every test reads the same rule.
import type { DispatchId, ReviewVerdict, Workflow, WorkflowStep } from '@relay-v3/contract';
import { holdOf, type HoldDetail, type HoldReason, type UnifiedHold } from './fsm';

/** What the runner does next about a failed step. */
export type FailureAction =
  | { readonly kind: 'retry' }
  | { readonly kind: 'repair'; readonly step: WorkflowStep }
  | { readonly kind: 'replan' }
  | {
      readonly kind: 'owner';
      readonly hold: UnifiedHold;
      /** Expand phase only: the legacy reason the runner still writes until it moves to `hold`. */
      readonly reason: HoldReason;
    };

/**
 * Why a step failed, when its adapter knows: tests that ran and failed, a check that never ran or ran out of time (an
 * environment or setup fault a repair cannot fix), or a merge that conflicted with main.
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
  readonly retriesUsed: number;
  /** Repairs already run in this run. */
  readonly repairsUsed: number;
  readonly replanUsed: boolean;
}

/** Only a failed check or a review asking for changes is something a repair can fix. */
const REPAIRABLE = new Set(['command', 'review', 'repair']);

/** The workflow's enabled repair step, if it has one. */
export function repairStep(workflow: Workflow): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.enabled && step.step_type === 'repair');
}

/**
 * The action for `failure`, in order: a `needs_decision` verdict always goes straight to the owner; a check that did
 * not run or timed out, and a merge conflict, go straight to the owner too, with no retry and no paid repair; a failed
 * dispatch (not a verdict) retries while its step has retries left; `pause_owner` stops there; a repairable failure
 * runs the repair step while it has attempts left (1 + its `max_retries` per run); `repair_then_replan` then replans
 * once; anything left goes to the owner.
 */
export function onFailure(failure: Failure): FailureAction {
  const { workflow, step, verdict } = failure;
  if (verdict === 'needs_decision') {
    const detail = { code: 'needs_decision' as const, dispatchId: failure.dispatchId, summary: failure.error, findings: [...failure.findings] };
    return { kind: 'owner', hold: holdOf(detail), reason: detail };
  }
  const fault = faultHold(failure);
  if (fault) return fault;
  if (verdict === null && step.step_type !== 'repair' && failure.retriesUsed < step.max_retries) return { kind: 'retry' };
  if (workflow.onFailure === 'pause_owner' || !REPAIRABLE.has(step.step_type)) return exhausted(failure);
  const repair = repairStep(workflow);
  if (repair && failure.repairsUsed < repair.max_retries + 1) return { kind: 'repair', step: repair };
  if (workflow.onFailure === 'repair_then_replan' && !failure.replanUsed) return { kind: 'replan' };
  return exhausted(failure);
}

/** A check that never ran or timed out, or a merge that conflicted: no retry or repair can fix it, so the owner decides. */
function faultHold(failure: Failure): FailureAction | null {
  const { failureKind, step, error } = failure;
  if (failureKind === 'did_not_run' || failureKind === 'timed_out') return owner(failure, { code: 'check_did_not_run', stepName: step.step_name, lastError: error });
  return failureKind === 'merge_conflict' ? owner(failure, { code: 'merge_failed', files: [], lastError: error }) : null;
}

/** Recovery is spent: a merge step's failure is a failed merge, any other step's an exhausted escalation. */
function exhausted(failure: Failure): FailureAction {
  const { step, attempt, error } = failure;
  const reason = { code: 'escalation_exhausted' as const, stepName: step.step_name, attempts: attempt, lastError: error };
  return owner(failure, step.step_type === 'merge' ? { code: 'merge_failed', files: [], lastError: error } : reason);
}

/** Holds for the owner on `detail`; the legacy reason is the escalation the step reached. */
function owner({ step, attempt, error }: Failure, detail: HoldDetail): FailureAction {
  return { kind: 'owner', hold: holdOf(detail), reason: { code: 'escalation_exhausted', stepName: step.step_name, attempts: attempt, lastError: error } };
}
