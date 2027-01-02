// The flat step-table workflow runner: one workflow row after another, each step type handled by an injected
// adapter, every move committed with its runtime in one `BEGIN IMMEDIATE` so a restart resumes where it stopped.
import { describeProblem, problem, type RpcInput, type DispatchId, type MergePhase, type ReviewVerdict, type StepSlotConfig, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DECISION_COLUMNS, projectHold, RUNTIME_JOIN, type ProjectedHoldColumns } from '../views/plan';
import { prepareTargets } from '../git/milestone-branch';
import { checksSignOffHold, isChecksSignOff, unruledChecks } from './acceptance-gate';
import { settleDefectRound } from './defect-rounds';
import { approves, hasFallbackSlot, mergeCheckRulings, mergeLookClosely, mergeRulings, reviewerCount, reviewRound } from './dual-review';
import { holdOf, settleMove, snapshotSignOff, stepLabel, writeMove, type HoldDetail, type Move, type UnifiedHold } from './fsm';
import { isMergeRepair, isRunnerAbort, laneOf, onFailure, REPLAN, recheckStep, repairStep, RESOLVE_CONFLICT, reviewFindings, stepNamed, type Failure, type FailureAction, type FailureKind, type RepairLane } from './policy';
import { attachPaired } from './paired';
import { RemoteJobError } from './remote-jobs';
import { RuntimeStore, WORKER_LOST, type Counters, type Decision, type DispatchEnd, type DispatchState, type LaneTag, type SliceRuntime, type TriedRoute } from './runtime';

/** What a step adapter is given for one dispatch. */
export interface StepContext {
  readonly sliceId: string;
  readonly runId: string;
  readonly dispatchId: DispatchId;
  readonly step: WorkflowStep;
  readonly attempt: number;
  /** Routes this step already ran on in this run, oldest first: pick the next one in the step's fallback list. */
  readonly triedRoutes: readonly StepSlotConfig[];
  /** Those of `triedRoutes` its runner could not run the step on at all: never routed to again in this run. */
  readonly failedRoutes: readonly StepSlotConfig[];
  /** Routes a dual review's other reviewers hold (running now, or approved already): this one picks another. */
  readonly reserved?: readonly StepSlotConfig[];
  readonly mergeQueueSeq: number | null;
  /** The step's last attempt lost its worker, so this one runs on this computer where the project allows it. */
  readonly lostWorker?: boolean;
  /** The milestone's decisions, for a review step; empty for every other step. */
  readonly decisions: readonly Decision[];
  /** Aborted when the watchdog reaps the dispatch. */
  readonly signal: AbortSignal;
  /** A sign of life: call it on every runner stream delta or tool tick. */
  heartbeat(): void;
  /** Keeps the route a model step was routed to, before its runner starts: a dispatch reaped mid-run still fails over off it. */
  routed(route: StepSlotConfig): void;
}

/** How one dispatch ended. */
export interface StepResult {
  /** `requeue`: nothing is decided. The dispatch ends `interrupted`, at no retry or failure cost, and the step runs again at once. */
  readonly outcome: 'succeeded' | 'failed' | 'requeue';
  /** A `requeue` because the link to the worker was lost: the run's second one holds the slice instead of running again. */
  readonly workerLost?: boolean;
  readonly route?: StepSlotConfig;
  /** A review step's verdict: only `approve` and `approve_with_fixes` pass the step. */
  readonly verdict?: ReviewVerdict;
  /** The error, or a reviewer's summary. */
  readonly summary?: string;
  readonly findings?: readonly string[];
  /** Why a failed step failed, when its adapter knows: a check that never ran or timed out is never repaired. */
  readonly failureKind?: FailureKind;
  /** A typed routing hold (`quota` or `no_model`) when no slot could run the dispatch; settles directly into that hold instead of flattening into a generic failure. */
  readonly hold?: UnifiedHold;
  /** The paths a merge conflicted on, for the owner's hold. */
  readonly files?: readonly string[];
  /** The commit a build or repair left in its worktree, and that worktree. */
  readonly headCommit?: string;
  readonly worktreeId?: string;
  /** A repair's changes to files unrelated to the slice (1–4 source files): kept, but the slice is reviewed again. */
  readonly scopeWarning?: readonly string[];
  readonly usage?: Pick<DispatchEnd, 'inputTokens' | 'outputTokens' | 'costUsd' | 'costSource' | 'cacheReadTokens' | 'cacheWriteTokens' | 'thoughtTokens' | 'activeMs' | 'waitMs' | 'heldMs' | 'telemetryQuality'>;
}

export interface StepAdapter {
  run(context: StepContext): Promise<StepResult>;
}

type DispatchedStepType = Exclude<WorkflowStep['step_type'], 'gate'>;

/** One adapter per dispatched step type; a `gate` waits for the owner and dispatches nothing. */
export type StepAdapters = Readonly<Record<DispatchedStepType, StepAdapter>>;

export interface RunnerOptions {
  readonly conn: SqlConnection;
  readonly adapters: StepAdapters;
  /** The `architecture` workflow's `design` step: the models the one replan runs on. Null: replan holds for the owner. */
  readonly replanStep: WorkflowStep | null;
  readonly now?: () => number;
  readonly blobs?: Pick<BlobStore, 'put'>;
  readonly target?: string;
  /** Asked before the merge at the head of the queue is dispatched: what `advance` answers instead, or null to go ahead. */
  readonly beforeMerge?: (rt: SliceRuntime) => Promise<Advance | null>;
}

/** Where a slice stands after one `advance`. */
export type Advance =
  | { readonly status: 'progressed' }
  | { readonly status: 'waiting'; readonly until: number | null }
  | { readonly status: 'held' }
  | { readonly status: 'done' };

/** The loss of a worker link at which a run stops running again by itself. */
const WORKER_LOSSES_HELD = 2;
const WORKER_LOST_HOLD = 'Relay lost contact with the computer doing this work twice. Check that it’s online, then retry.';
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 15 * 60_000;

const RULE_OWNER_CHECKS = "UPDATE acceptance_checks SET met = 1, ruled_by = 'owner', ruled_at = ?, ruled_reason = NULL WHERE slice_id = ? AND met = 0 RETURNING id";
const MERGE_LANDED = "SELECT EXISTS (SELECT 1 FROM step_dispatches WHERE run_id = ? AND step_type = 'merge' AND outcome = 'succeeded') AS landed";

/** Whether `name` is a merge recovery step (a conflict resolution or a merge repair), which only a landed merge settles. */
const isMergeRecovery = (name: string | null): boolean => name === RESOLVE_CONFLICT || (name !== null && isMergeRepair(name));

export type ExpectedHold = Extract<RpcInput<'pipeline.resolve'>, { of: 'failure' }>['expectedHold'];

const DECISION = `SELECT ${DECISION_COLUMNS}, s.hold_detail_json AS holdDetailJson FROM slices AS s ${RUNTIME_JOIN} WHERE s.id = ?`;

export function currentDecision(conn: SqlConnection, sliceId: string) {
  const row = conn.prepare(DECISION).get(sliceId) as ProjectedHoldColumns | undefined;
  const decision = row ? projectHold(row) : { hold: null, holdDetail: null, awaitingSignOff: false };
  return { ...decision, runId: row?.holdRunId ?? null };
}

export class StaleHold extends Error {
  constructor(readonly current: ReturnType<typeof currentDecision>) {
    super('This approval is out of date. Open the slice to review the current checks.');
  }
}

// Return a stale result inside the transaction so a refreshed snapshot commits before the caller throws.
export function verifyHold(conn: SqlConnection, sliceId: string, expected: ExpectedHold, at: number): StaleHold | null {
  const current = currentDecision(conn, sliceId);
  if (!current.hold || !current.awaitingSignOff) return expected ? new StaleHold(current) : null;

  if (!current.runId) return new StaleHold(current);
  const detail = current.holdDetail;
  const live = snapshotSignOff(conn, sliceId);
  if (detail?.code !== 'owner_requested' || !isDeepStrictEqual(live.checks, detail.checks)
    || !isDeepStrictEqual(live.destination, detail.destination)) {
    // A replacement can have identical evidence within the same clock tick.
    const since = Math.max(at, current.hold.since + 1);
    writeMove(conn, { sliceId, event: 'hold', at: since, hold: holdOf(live), runId: current.runId });
    return new StaleHold(currentDecision(conn, sliceId));
  }
  return isDeepStrictEqual(expected, detail.expectedHold) ? null : new StaleHold(current);
}

/** Check eligibility both when offering approval and again inside the transaction that applies it. */
export function acceptancePlan(store: RuntimeStore, sliceId: string, replanStep: WorkflowStep | null = null) {
  const rt = store.load(sliceId);
  if (!rt || rt.hold === null || rt.hold.code === 'waiting_owner') {
    throw problem('slice_not_paused', undefined, `Slice ${sliceId} is not held at a step: retry it or put the slice back`);
  }
  const current = stepNamed(rt.workflow, rt.currentStep, replanStep);
  const signOff = rt.hold.code === 'owner_requested' && (rt.holdDetail?.code === 'owner_requested' || isChecksSignOff(rt.hold.reason));
  if (!signOff) assertSkippable(rt.currentStep, current);
  return { rt, current, signOff };
}

function assertSkippable(step: string | null, current: WorkflowStep | undefined): void {
  if (current?.step_type === 'merge' || isMergeRecovery(step)) {
    throw new Error('A merge cannot be accepted without landing: retry it or put the slice back');
  }
  if (step === REPLAN) throw new Error('A replan cannot be accepted: retry it or put the slice back');
}

/** Whether a check ran out of time: a Checks step reaped, or a merge reaped while it was checking. */
const ranOutOfTime = (step: WorkflowStep, { outcome, mergePhase }: DispatchState): boolean =>
  outcome === 'timed_out' && (step.step_type === 'command' || (step.step_type === 'merge' && mergePhase !== null && CHECKING_PHASES.has(mergePhase)));

/** Merge phases that run the project check: a merge reaped by its time limit in one of them is a check that ran out of time. */
const CHECKING_PHASES: ReadonlySet<string> = new Set<MergePhase>(['checking', 'batch_checking', 'rechecking']);

const backoff = (retry: number): number => Math.min(BACKOFF_BASE_MS * 2 ** retry, BACKOFF_MAX_MS);

/** The first enabled happy-path step after `after` (from the start when null). */
export function nextStep(workflow: Workflow, after: string | null): WorkflowStep | undefined {
  const from = after === null ? 0 : workflow.steps.findIndex((step) => step.step_name === after) + 1;
  return workflow.steps.slice(from).find((step) => step.enabled && step.step_type !== 'repair');
}

/** The first enabled step of `type` in `workflow`. */
function enabledStep(workflow: Workflow, type: WorkflowStep['step_type']): WorkflowStep | undefined {
  return workflow.steps.find((step) => step.enabled && step.step_type === type);
}

/** What a failed dispatch says about itself, before the failure policy adds what the slice has spent. */
type FailureNote = Pick<Failure, 'dispatchId' | 'attempt' | 'error' | 'verdict' | 'failureKind' | 'findings' | 'files' | 'mergeBasis'>;
/** A review passes on `approve` or `approve_with_fixes`: small findings stay recorded on its dispatch, with no polish pass. */
const passed = (step: WorkflowStep, result: StepResult): boolean =>
  result.outcome === 'succeeded' && (step.step_type !== 'review' || approves(result.verdict));

/** A verdict that fails a step: an approval never does. */
const blocking = (verdict: ReviewVerdict | null): Failure['verdict'] => (approves(verdict) ? null : verdict);

/** A confirmed retest stands even if sign-off or publication stops the merge. */
function passedLane(step: WorkflowStep, result: StepResult, checked: boolean): RepairLane | null {
  if (step.step_type === 'review' && passed(step, result)) return 'review';
  if (step.step_type === 'command') return passed(step, result) ? 'check' : null;
  if (step.step_type !== 'merge') return null;
  const signOff = result.hold?.code === 'owner_requested' && isChecksSignOff(result.hold.reason);
  return passed(step, result) || checked || signOff ? 'check' : null;
}

function blockedLane(step: WorkflowStep, result: StepResult): RepairLane | null {
  if (step.step_type === 'review' && result.outcome === 'succeeded' && result.verdict === 'changes_needed') return 'review';
  if ((step.step_type === 'merge' || step.step_type === 'command') && result.failureKind === 'tests_failed') return 'check';
  return null;
}

/** The repair counters after one more repair in `lane`. */
const spendRepair = (rt: SliceRuntime, lane: RepairLane): Pick<Counters, 'checkRepairs' | 'reviewRepairs' | 'repairLane'> => ({
  checkRepairs: rt.checkRepairs + (lane === 'check' ? 1 : 0), reviewRepairs: rt.reviewRepairs + (lane === 'review' ? 1 : 0), repairLane: lane,
});

const NO_USAGE: NonNullable<StepResult['usage']> = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
/** How a dispatch that ended with `result` is recorded. */
export function toEnd(result: StepResult): DispatchEnd {
  return {
    // A `requeue` never gets here: its dispatch is ended as interrupted, unsettled.
    outcome: result.outcome as DispatchEnd['outcome'], route: result.route ?? null, verdict: result.verdict ?? null,
    error: result.outcome === 'failed' ? result.summary ?? 'Step failed' : null, summary: result.summary ?? null,
    failureKind: result.outcome === 'failed' ? result.failureKind ?? null : null,
    findings: result.findings ?? null, headCommit: result.headCommit ?? null, worktreeId: result.worktreeId ?? null,
    ...(result.usage ?? NO_USAGE),
  };
}

/**
 * The route a dispatch ran on, as `tried_routes_json` keeps it. A review that ruled is not recorded (the same healthy
 * reviewer judges the repair); one its runner could not run is marked never to be tried again.
 */
function triedOf(step: WorkflowStep, result: StepResult, end: DispatchEnd): TriedRoute | null {
  if (!end.route || (step.step_type === 'review' && end.verdict !== null)) return null;
  const executionFailed = step.step_type === 'review' && end.verdict === null && isRunnerAbort(result.failureKind);
  return { step: step.step_name, route: end.route, ...(executionFailed ? { executionFailed: true as const } : {}) };
}

function settlementCounters(rt: SliceRuntime, step: WorkflowStep, dispatchId: DispatchId, result: StepResult,
  end: DispatchEnd, recorded: boolean, failedMerge: DispatchState | undefined): Counters {
  const tried = triedOf(step, result, end);
  const triedRoutes = tried ? [...rt.triedRoutes, tried] : rt.triedRoutes;
  const replanDispatchId = step.step_name === REPLAN ? dispatchId : rt.replanDispatchId;
  const counters = { ...rt, triedRoutes, replanDispatchId };
  const cleared = recorded ? passedLane(step, result, failedMerge?.checked === 1) : null;
  if (!cleared) return counters;
  const { settledIds } = settleDefectRound(cleared, [], { outcome: 'passed' });
  return { ...counters, settled: { ...rt.settled, [cleared]: settledIds } };
}

interface Opened { readonly id: DispatchId; readonly attempt: number }
/** One dual-review round in flight: `round` tags every lane's dispatches, a crashed lane's fallback included, so a restart interrupts the round whole. */
interface DualLanes { readonly round: string; readonly kept: readonly StepSlotConfig[]; readonly current: DispatchId[]; readonly crashed: StepSlotConfig[]; running: number }
/** `deferred`: the round's last lane to end, left open so it finishes in the same transaction that settles the round. */
interface LaneEnd { readonly id: DispatchId; readonly attempt: number; readonly result: StepResult; readonly recorded: boolean; readonly deferred?: true }

/** Runs workflows over slices. Holds nothing a restart needs: only the abort handles of dispatches in flight. */
export class WorkflowRunner {
  private readonly conn: SqlConnection;
  private readonly store: RuntimeStore;
  private readonly now: () => number;
  private readonly inflight = new Map<string, AbortController>();
  /** Slices with a dispatch awaiting its adapter: a second `advance` waits rather than dispatching the step twice. */
  private readonly busy = new Set<string>();
  /** Dispatches being interrupted (the engine drains, the owner stops), with why: they end `interrupted`, never failed. */
  private readonly interrupting = new Map<string, string>();
  constructor(private readonly options: RunnerOptions) {
    this.conn = options.conn;
    this.store = new RuntimeStore(options.conn);
    this.now = options.now ?? Date.now;
  }

  private write(move: Move): void {
    settleMove(this.conn, move, this.options, prepareTargets);
  }

  /** Starts a queued slice on `workflow`: opens its run on a snapshot of the workflow and makes it active; a handed-off pairing workspace (`pairedWorktreeId`) is attached to the run in the same transaction. */
  start(sliceId: string, workflow: Workflow, pairedWorktreeId?: string): void {
    const first = nextStep(workflow, null);
    if (!first) throw problem('workflow_has_no_steps', { workflow: workflow.title }, `Workflow ${workflow.slug} has no enabled step to run`);
    const at = this.now();
    this.conn.transaction(() => {
      const runId = this.store.openRun(sliceId, workflow, at);
      if (pairedWorktreeId !== undefined && !attachPaired(this.conn, pairedWorktreeId, runId)) {
        throw problem('slice_changed', undefined, `The pairing workspace of ${sliceId} is no longer free to deliver from`);
      }
      this.write({ sliceId, event: 'start', from: 'queued', to: 'active', step: first.step_name, runId, at, data: { workflow: workflow.slug } });
    });
  }

  /** Advances the slice until it waits, is held or is done. */
  async run(sliceId: string): Promise<Advance> {
    for (;;) {
      const result = await this.advance(sliceId);
      if (result.status !== 'progressed') return result;
    }
  }

  /** Runs at most one dispatch of the slice's current step and settles what follows from it. */
  async advance(sliceId: string): Promise<Advance> {
    if (this.busy.has(sliceId)) return { status: 'waiting', until: null };
    const loaded = this.load(sliceId);
    const blocked = this.blocked(loaded);
    if (blocked) return blocked;
    const step = this.currentStep(loaded);
    if (step.step_type === 'gate') return this.enterGate(loaded, step);
    const rt = step.step_type === 'merge' ? this.mergeTurn(loaded) : loaded;
    if (!rt) return { status: 'waiting', until: null };
    const breach = this.budgetBreach(rt, step);
    if (breach) return this.conn.transaction(() => this.hold(rt, rt, holdOf(breach), this.now()));
    const wait = step.step_type === 'merge' ? await this.beforeMerge(rt) : null;
    if (wait) return wait;
    return (await this.dispatch(rt, step)) ? { status: 'progressed' } : { status: 'waiting', until: null };
  }

  /** The slice counts as busy while it is asked, so a second `advance` cannot dispatch the merge meanwhile. */
  private async beforeMerge(rt: SliceRuntime): Promise<Advance | null> {
    if (!this.options.beforeMerge) return null;
    this.busy.add(rt.sliceId);
    try {
      return await this.options.beforeMerge(rt);
    } finally {
      this.busy.delete(rt.sliceId);
    }
  }

  /**
   * The owner's answer at a gate: approve lifts the hold and moves on (or completes); refuse holds it for the owner;
   * `revise` (approve false, a note) sends the slice to its repair step (else its first build step) with the note as feedback.
   */
  resolveGate(sliceId: string, approve: boolean, note?: string, revise = false): void {
    const rt = this.load(sliceId);
    if (rt.hold?.code !== 'waiting_owner') throw problem('slice_changed', undefined, `Slice ${sliceId} is not waiting at a gate`);
    const at = this.now();
    if (revise) return this.requestChanges(rt, approve, note, at);
    this.conn.transaction(() => {
      if (approve) {
        // The owner's approval is the sign-off on manual checks: ruling them here keeps the next move from holding on them again.
        const next = nextStep(rt.workflow, rt.currentStep);
        if (!next) this.ruleOwnerChecks(sliceId, at);
        this.moveOn(rt, { ...rt, retryCount: 0 }, rt.currentStep, at);
      }
      else this.write({ sliceId, event: 'gate_refused', runId: rt.runId, at, hold: { code: 'owner_requested', reason: note ?? describeProblem('approval_declined').title } });
    });
  }

  private requestChanges(rt: SliceRuntime, approve: boolean, note: string | undefined, at: number): void {
    if (approve) throw new Error('Requesting changes sends the slice back: give approve false');
    if (!note?.trim()) throw new Error('Requesting changes needs a note saying what to change');
    const target = repairStep(rt.workflow) ?? rt.workflow.steps.find((step) => step.enabled && step.step_type === 'agent');
    if (!target) throw problem('workflow_cannot_take_changes', { workflow: rt.workflow.title }, `Workflow "${rt.workflow.slug}" has no repair or build step to send the changes to`);
    this.conn.transaction(() => {
      // A fresh window on the target: the owner's request is not a failure, so no retry, route or repair already spent counts against it.
      const triedRoutes = rt.triedRoutes.filter((tried) => tried.step !== target.step_name);
      this.store.saveCounters(rt.sliceId, { ...rt, retryCount: 0, nextRetryAt: null, triedRoutes, checkRepairs: 0, reviewRepairs: 0, repairLane: null, settled: { check: [], review: [] }, mergeQueueSeq: null }, at);
      this.write({ sliceId: rt.sliceId, event: 'gate_changes_requested', step: target.step_name, runId: rt.runId, at, hold: null, data: { note, from: rt.currentStep } });
    });
  }

  /** An ordinary failure follows its normal next step. A check sign-off resumes the unlanded merge only after verifying the owner's snapshot. */
  accept(sliceId: string, expected?: ExpectedHold): 'completed' | 'active' | 'held' {
    const result = this.conn.transaction(() => {
      const at = this.now();
      const stale = verifyHold(this.conn, sliceId, expected, at);
      if (stale) return stale;
      const { rt, current, signOff } = acceptancePlan(this.store, sliceId, this.options.replanStep);
      if (signOff) return this.signOffChecks(rt, current, at);
      return this.acceptInto(rt, this.nextAfter(rt, current) ?? null, at);
    });
    if (result instanceof StaleHold) throw result;
    return result;
  }

  private acceptInto(rt: SliceRuntime, next: WorkflowStep | null, at: number): 'completed' | 'active' | 'held' {
    const settled: Counters = { ...rt, retryCount: 0, nextRetryAt: null, mergeQueueSeq: null };
    const outcome = this.moveTo(rt, settled, next, at, 'accepted');
    if (outcome === 'active') this.store.reopenRun(rt.runId, at);
    return outcome;
  }

  /** Rules the unruled checks and moves on: a merge that has not landed still runs, so the slice never completes without it. */
  private signOffChecks(rt: SliceRuntime, current: WorkflowStep | undefined, at: number): 'completed' | 'active' | 'held' {
    this.ruleOwnerChecks(rt.sliceId, at);
    const landed = (this.conn.prepare(MERGE_LANDED).get(rt.runId) as { landed: number }).landed === 1;
    const resume = current?.step_type === 'merge' && !landed;
    return this.acceptInto(rt, resume ? current : this.nextAfter(rt, current) ?? null, at);
  }

  /** The owner's sign-off: every check still unruled is met, ruled by the owner. */
  private ruleOwnerChecks(sliceId: string, at: number): void {
    const ruled = this.conn.prepare(RULE_OWNER_CHECKS).all(at, sliceId) as { id: number }[];
    for (const { id } of ruled) this.conn.changed('acceptance_checks', id);
    if (ruled.length > 0) this.conn.changed('slices', sliceId);
  }

  /** Aborts a dispatch in flight (the watchdog reaped it); its step settles as a failure. */
  abort(dispatchId: string, reason: string): void {
    this.inflight.get(dispatchId)?.abort(new Error(reason));
  }

  /**
   * Ends a dispatch in flight as `interrupted`, as a restart does: no failure is counted and no failure policy runs, so
   * the step runs again as a new attempt once the slice is driven again. Its `advance` then waits.
   */
  interrupt(dispatchId: string, reason: string): void {
    const controller = this.inflight.get(dispatchId);
    if (!controller) return;
    this.interrupting.set(dispatchId, reason);
    controller.abort(new Error(reason));
  }

  private load(sliceId: string): SliceRuntime {
    const rt = this.store.load(sliceId);
    if (!rt) throw problem('slice_changed', undefined, `Slice ${sliceId} has not been started`);
    return rt;
  }

  private blocked(rt: SliceRuntime): Advance | null {
    if (rt.state === 'completed' || rt.state === 'released') return { status: 'done' };
    if (rt.hold !== null) return { status: 'held' };
    if (rt.state !== 'active') return { status: 'waiting', until: null };
    if (rt.nextRetryAt !== null && this.now() < rt.nextRetryAt) return { status: 'waiting', until: rt.nextRetryAt };
    return null;
  }

  private currentStep(rt: SliceRuntime): WorkflowStep {
    const step = stepNamed(rt.workflow, rt.currentStep, this.options.replanStep);
    if (step) return step;
    throw problem('something_went_wrong', undefined, `Slice ${rt.sliceId} is on step ${String(rt.currentStep)}, which its workflow does not have`);
  }

  /** Holds the slice, still active, until the owner answers at the gate. */
  private enterGate(rt: SliceRuntime, step: WorkflowStep): Advance {
    const at = this.now();
    const hold: UnifiedHold = { code: 'waiting_owner', reason: describeProblem('waiting_for_approval', { step: stepLabel(step.step_name) }).body };
    this.conn.transaction(() => this.write({ sliceId: rt.sliceId, event: 'gate', runId: rt.runId, at, hold, data: { step: step.step_name } }));
    return { status: 'held' };
  }

  /** Takes a merge queue position on first reaching the merge step; the slice holding it when it is its turn, else null. */
  private mergeTurn(rt: SliceRuntime): SliceRuntime | null {
    return this.conn.transaction(() => {
      let queued = rt;
      if (rt.mergeQueueSeq === null) {
        queued = { ...rt, mergeQueueSeq: this.store.nextMergeSeq() };
        this.store.saveCounters(rt.sliceId, queued, this.now());
        this.conn.changed('slices', rt.sliceId); // live queue counts follow a position taken
      }
      return this.store.mergeHead() === queued.mergeQueueSeq ? queued : null;
    });
  }

  /** The hold detail for a step whose spend has reached its cap, or null while it is under (or has no cap). */
  private budgetBreach(rt: SliceRuntime, step: WorkflowStep): HoldDetail | null {
    const cap = step.token_or_cost_cap;
    if (cap === undefined) return null;
    const spend = this.store.spent(rt.runId, step.step_name);
    // A runner that reports cost is capped in dollars; one that reports only tokens, in tokens.
    const used = spend.costUsd > 0 ? spend.costUsd : spend.tokens;
    if (used < cap) return null;
    return {
      code: 'escalation_exhausted', stepName: step.step_name, attempts: spend.dispatches,
      budgetCapReached: true, lastError: `Budget cap ${cap} reached: spent ${used}`,
    };
  }

  /** Holds the slice for the owner, out of the merge queue with no retry due (inside a transaction); `on` names the step or dispatch it holds at. */
  private hold(rt: SliceRuntime, counters: Counters, hold: UnifiedHold, at: number, on: { step?: string; dispatchId?: DispatchId } = {}): Advance {
    this.store.saveCounters(rt.sliceId, { ...counters, mergeQueueSeq: null, nextRetryAt: null }, at);
    this.write({ sliceId: rt.sliceId, event: 'hold', runId: rt.runId, at, hold, ...on });
    return { status: 'held' };
  }

  /** Runs one dispatch and settles it (or ends it unsettled, to run again); false when it was interrupted from outside. */
  private async dispatch(rt: SliceRuntime, step: WorkflowStep): Promise<boolean> {
    if (reviewerCount(step) > 1) return this.dispatchDual(rt, step);
    const at = this.now();
    const { id, attempt } = this.conn.transaction(() => {
      const opened = this.openStep(rt, step, at);
      this.clearRetry(rt, at);
      return opened;
    });
    this.busy.add(rt.sliceId);
    try {
      const result = await this.execute(rt, step, id, attempt);
      const interrupted = this.interrupting.get(id);
      if (interrupted !== undefined || result.outcome === 'requeue') {
        const lost = interrupted === undefined && result.workerLost === true;
        this.conn.transaction(() => {
          this.store.endDispatches([id], 'interrupted', interrupted ?? (lost ? WORKER_LOST : result.summary ?? 'Run again'), this.now());
          this.conn.changed('step_dispatches', id);
          if (lost) this.holdRepeatedLoss(rt.sliceId, id);
        });
        return interrupted === undefined;
      }
      // Settles on the runtime as stored now, not as it was before the await.
      this.conn.transaction(() => this.settle(this.load(rt.sliceId), step, id, attempt, result));
      return true;
    } finally {
      this.interrupting.delete(id);
      this.busy.delete(rt.sliceId);
    }
  }

  /** Holds a slice whose run keeps losing its worker link (inside a transaction, the lost dispatch already ended). */
  private holdRepeatedLoss(sliceId: string, dispatchId: DispatchId): void {
    const rt = this.load(sliceId);
    if (rt.state !== 'active' || rt.hold !== null || this.store.workerLosses(rt.runId) < WORKER_LOSSES_HELD) return;
    this.hold(rt, rt, { code: 'owner_requested', reason: WORKER_LOST_HOLD }, this.now(), { dispatchId });
  }

  /**
   * Opens a dispatch of `step` and records the move, inside the caller's transaction. A parallel lane's event tells its round
   * as the attempt (side-by-side lanes are no retries) and, where `width` lanes run, its 1-based lane.
   */
  private openStep(rt: SliceRuntime, step: WorkflowStep, at: number, lane?: LaneTag, width = 1): Opened {
    const opened = this.store.openDispatch(rt.runId, step, at, lane);
    const data = {
      step: step.step_name,
      attempt: lane ? this.store.roundCount(rt.runId, step.step_name) : opened.attempt,
      ...(lane && width > 1 ? { lane: lane.lane + 1 } : {}),
    };
    this.write({ sliceId: rt.sliceId, event: 'dispatch', runId: rt.runId, dispatchId: opened.id, at, data });
    return opened;
  }

  /** A retry that came due is spent once its dispatch opens. */
  private clearRetry(rt: SliceRuntime, at: number): void {
    if (rt.nextRetryAt !== null) this.store.saveCounters(rt.sliceId, { ...rt, nextRetryAt: null }, at);
  }

  /** Routes currently stamped on sibling lanes in a dual review. */
  private peerRoutes(lane: number, current: readonly DispatchId[]): StepSlotConfig[] {
    return current.flatMap((id, each) => (each === lane ? [] : this.store.stampedRoute(id) ?? []));
  }

  /**
   * A dual review: the top reviewer slots (up to three) rule at once, in owner order, and their verdicts settle as one on the first
   * dispatch that carries the merged ruling. A reviewer whose runner crashes is replaced by the next slot inside its own
   * lane, so its peer is never cancelled. From round 2 only the reviewers that did not approve run again.
   */
  private async dispatchDual(rt: SliceRuntime, step: WorkflowStep): Promise<boolean> {
    const { kept, lanes: laneCount } = reviewRound(this.store.standingApprovers(rt.runId, step.step_name), step.models, reviewerCount(step));
    const at = this.now();
    const round = randomUUID();
    const opened = this.conn.transaction(() => {
      const lanes = Array.from({ length: laneCount }, (_, lane) => this.openStep(rt, step, at, { round, lane, firstTry: true }, laneCount));
      this.clearRetry(rt, at);
      return lanes;
    });
    const shared: DualLanes = { round, kept, current: opened.map(({ id }) => id), crashed: [], running: opened.length };
    this.busy.add(rt.sliceId);
    try {
      // Each lane runs to its first await before the next starts, so a lane sees the route its peer was just given.
      const ends = await Promise.all(opened.map((first, lane) => this.runLane(rt, step, lane, first, shared)));
      const interrupted = ends.find((end) => this.interrupting.has(end.id));
      const requeued = ends.find((end) => end.result.outcome === 'requeue');
      if (interrupted || requeued) {
        const lost = interrupted ? undefined : ends.find((end) => end.result.workerLost);
        const why = interrupted ? this.interrupting.get(interrupted.id) ?? 'interrupted' : lost ? WORKER_LOST : requeued?.result.summary ?? 'Run again';
        this.conn.transaction(() => {
          this.store.interruptDispatches(ends.map(({ id }) => id), why, this.now());
          for (const { id } of ends) this.conn.changed('step_dispatches', id);
          if (lost) this.holdRepeatedLoss(rt.sliceId, lost.id);
        });
        return !interrupted;
      }
      // The last lane finishes with the settle: a restart never finds a round whose lanes all ended but that never ruled.
      this.conn.transaction(() => {
        const finished = ends.map((end) => (end.deferred ? { ...end, recorded: this.store.finishDispatch(end.id, toEnd(end.result), this.now()) } : end));
        this.settleDual(rt.sliceId, step, finished, shared.crashed);
      });
      return true;
    } finally {
      for (const id of shared.current) this.interrupting.delete(id);
      this.busy.delete(rt.sliceId);
    }
  }

  /** One reviewer's lane: its dispatch, then the next slot's whenever its runner crashes without a verdict. Finishes each dispatch immediately so the watchdog cannot reap an early finisher while waiting on its peer. */
  private async runLane(rt: SliceRuntime, step: WorkflowStep, lane: number, first: Opened, shared: DualLanes): Promise<LaneEnd> {
    const priorFailed = rt.triedRoutes.filter((t) => t.step === step.step_name && t.executionFailed).map((t) => t.route);
    let open = first;
    for (;;) {
      shared.current[lane] = open.id;
      const peers = this.peerRoutes(lane, shared.current);
      const result = await this.execute(rt, step, open.id, open.attempt, { reserved: [...shared.kept, ...peers], failed: shared.crashed });
      if (result.outcome === 'requeue' || shared.current.some((id) => this.interrupting.has(id))) return { id: open.id, attempt: open.attempt, result, recorded: false };
      const crashed = result.outcome === 'failed' && result.verdict === undefined && result.route !== undefined && isRunnerAbort(result.failureKind);
      const taken = [...priorFailed, ...shared.crashed, ...shared.kept, ...this.peerRoutes(lane, shared.current), ...(result.route ? [result.route] : [])];
      if (!crashed || !hasFallbackSlot(step.models, taken)) {
        shared.running -= 1;
        if (shared.running === 0) return { id: open.id, attempt: open.attempt, result, recorded: false, deferred: true };
        const recorded = this.conn.transaction(() => this.store.finishDispatch(open.id, toEnd(result), this.now()));
        return { id: open.id, attempt: open.attempt, result, recorded };
      }
      shared.crashed.push(result.route);
      const ended = open;
      open = this.conn.transaction(() => {
        this.store.finishDispatch(ended.id, toEnd(result), this.now());
        return this.openStep(rt, step, this.now(), { round: shared.round, lane, firstTry: false }, shared.current.length);
      });
    }
  }

  /** Writes a dual review's merged ruling and check rulings onto `primary`, returning the settled `StepResult`. */
  private commitMerged(sliceId: string, stepName: string, primary: LaneEnd, ruled: readonly LaneEnd[], merged: ReturnType<typeof mergeRulings>, at: number): StepResult {
    const result: StepResult = { ...primary.result, verdict: merged.verdict, findings: merged.findings, ...(merged.summary === undefined ? {} : { summary: merged.summary }) };
    const { rulings, keys } = this.store.reviewEvidence(ruled.map(({ id }) => id));
    this.store.writeMergedRuling(primary.id, merged.verdict, merged.findings, result.summary ?? null, keys, at);
    const checks = mergeCheckRulings(rulings);
    if (checks.length > 0) this.store.applyCheckRulings(sliceId, stepName, checks, at);
    const looks = mergeLookClosely(this.store.laneLookClosely(ruled.map(({ id }) => id)));
    if (looks.length > 0) this.store.writeLookClosely(primary.id, looks);
    return result;
  }

  /** Writes the merged ruling and check rulings onto primary, then settles it without re-finishing its already-ended dispatch (inside a transaction). */
  private settleDual(sliceId: string, step: WorkflowStep, ends: readonly LaneEnd[], crashed: readonly StepSlotConfig[]): void {
    const rt = this.load(sliceId);
    const ruled = ends.filter(({ recorded, result }) => recorded && result.outcome === 'succeeded' && result.verdict !== undefined);
    const candidate = ruled.length > 0 ? mergeRulings(ruled.map(({ result }) => ({ verdict: result.verdict as ReviewVerdict, findings: result.findings ?? [], summary: result.summary }))) : null;
    // An approval stands only when every dispatched lane ruled; otherwise settle on the unruled lane while standingApprovers keeps the peer's approval.
    const merged = candidate && (!approves(candidate.verdict) || ruled.length === ends.length) ? candidate : null;
    const unruled = ends.filter((end) => !ruled.includes(end));
    const primary = (merged ? ruled[merged.primary] : unruled.find((end) => end.result.hold) ?? unruled[0]) ?? ends[0];
    if (!primary) throw new Error(`Dual review of ${step.step_name} ran no reviewer`);
    const result = merged ? this.commitMerged(rt.sliceId, step.step_name, primary, ruled, merged, this.now()) : primary.result;
    const crashedRoutes = crashed.map((route): TriedRoute => ({ step: step.step_name, route, executionFailed: true }));
    const peerTried = ends.filter((end) => end !== primary).flatMap((end) => triedOf(step, end.result, toEnd(end.result)) ?? []);
    this.settle({ ...rt, triedRoutes: [...rt.triedRoutes, ...crashedRoutes, ...peerTried] }, step, primary.id, primary.attempt, result, primary.recorded);
  }

  private async execute(rt: SliceRuntime, step: WorkflowStep, dispatchId: DispatchId, attempt: number, lane?: { reserved: readonly StepSlotConfig[]; failed: readonly StepSlotConfig[] }): Promise<StepResult> {
    const controller = new AbortController();
    this.inflight.set(dispatchId, controller);
    const adapter = this.options.adapters[step.step_type as DispatchedStepType];
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason as Error), { once: true });
    });
    const tried = rt.triedRoutes.filter((each) => each.step === step.step_name);
    try {
      return await Promise.race([adapter.run({
        sliceId: rt.sliceId, runId: rt.runId, dispatchId, step, attempt,
        triedRoutes: tried.map((each) => each.route),
        failedRoutes: [...tried.filter((each) => each.executionFailed).map((each) => each.route), ...(lane?.failed ?? [])],
        ...(lane ? { reserved: lane.reserved } : {}),
        mergeQueueSeq: rt.mergeQueueSeq,
        lostWorker: this.store.lostWorker(rt.runId, step.step_name),
        decisions: step.step_type === 'review' ? this.store.decisions(rt.milestoneId) : [],
        signal: controller.signal,
        heartbeat: () => this.store.heartbeat(dispatchId, this.now()),
        routed: (route) => this.store.stampRoute(dispatchId, route),
      }), aborted]);
    } catch (error) {
      return this.thrown(step, dispatchId, error, controller.signal.aborted);
    } finally {
      this.inflight.delete(dispatchId);
    }
  }

  /** What a dispatch reaped or thrown mid-run comes to. */
  private thrown(step: WorkflowStep, dispatchId: DispatchId, error: unknown, aborted: boolean): StepResult {
    // It ran on the route it was stamped with, and a review's runner failed to run it (`runner_error`), so the next route runs.
    const route = this.store.stampedRoute(dispatchId);
    // A workers-only check that lost its worker is an interruption too, never a failed check.
    if (error instanceof RemoteJobError && error.lost && !aborted) return { outcome: 'requeue', workerLost: true, ...(route ? { route } : {}) };
    return {
      outcome: 'failed', summary: error instanceof Error ? error.message : String(error),
      ...(route ? { route } : {}), ...(route && step.step_type === 'review' ? { failureKind: 'runner_error' as const } : {}),
    };
  }

  /** Records the dispatch and moves the slice on, retries, repairs, replans or holds it. Inside a transaction. */
  private settle(rt: SliceRuntime, step: WorkflowStep, dispatchId: DispatchId, attempt: number, result: StepResult, alreadyRecorded?: boolean): void {
    const at = this.now();
    const end = toEnd(result);
    const recorded = alreadyRecorded ?? this.store.finishDispatch(dispatchId, end, at);
    const failedMerge = step.step_type === 'merge' && result.outcome !== 'succeeded' ? this.store.dispatchEnd(dispatchId) : undefined;
    const counters = settlementCounters(rt, step, dispatchId, result, end, recorded, failedMerge);
    if (recorded) {
      this.audit(rt, step, dispatchId, result, at);
      if (passed(step, result)) { this.pass(rt, step, counters, at); return; }
      if (result.hold) { this.holdAfter(rt, step, counters, result.hold, dispatchId, at); return; }
    }
    const failure = { dispatchId, attempt, mergeBasis: failedMerge?.basis ?? undefined, ...this.whyFailed(step, dispatchId, recorded ? end : null, result), findings: result.findings ?? [], files: result.files };
    const lane = recorded ? blockedLane(step, result) : null;
    this.fail(rt, step, { ...counters, failureCount: rt.failureCount + 1 }, failure, lane, at);
  }

  /** Why a dispatch failed: as `recorded` here, else as it was ended elsewhere (the watchdog reaped it, say). */
  private whyFailed(step: WorkflowStep, dispatchId: DispatchId, recorded: DispatchEnd | null, result: StepResult): Pick<Failure, 'error' | 'verdict' | 'failureKind'> {
    // A failed dispatch carries its error; a review that ran but did not approve carries the reviewer's summary.
    if (recorded) return { error: recorded.error ?? result.summary ?? `Review: ${String(recorded.verdict)}`, verdict: blocking(recorded.verdict), failureKind: result.failureKind };
    const stored = this.store.dispatchEnd(dispatchId);
    // A check the watchdog reaped ran out of time, as one its own timer stopped did, and so did a merge reaped while it was checking (a merge reaped at any other phase is retried); a reaped model step is retried.
    const reaped = stored && ranOutOfTime(step, stored) ? 'timed_out' : undefined;
    return { error: stored?.error ?? 'Step ended elsewhere', verdict: null, failureKind: result.failureKind ?? reaped };
  }

  /** Records what the dispatch did that the owner should be able to audit: a repair out of scope. */
  private audit(rt: SliceRuntime, step: WorkflowStep, dispatchId: DispatchId, result: StepResult, at: number): void {
    const base = { sliceId: rt.sliceId, runId: rt.runId, dispatchId, at };
    if (result.scopeWarning && result.scopeWarning.length > 0) {
      this.write({ ...base, event: 'repair_scope_warning', data: { step: step.step_name, files: [...result.scopeWarning] } });
    }
  }

  private pass(rt: SliceRuntime, step: WorkflowStep, counters: Counters, at: number): void {
    const settled = { ...counters, retryCount: 0, mergeQueueSeq: step.step_type === 'merge' ? null : counters.mergeQueueSeq };
    if (step.step_name === REPLAN) { this.restartAfterReplan(rt, counters, at); return; }
    this.moveTo(rt, settled, this.nextAfter(rt, step) ?? null, at);
  }

  /** The step that follows `step` once it passes or is accepted (undefined when it was the last). */
  private nextAfter(rt: SliceRuntime, step: WorkflowStep | undefined): WorkflowStep | undefined {
    if (!step) return nextStep(rt.workflow, rt.currentStep);
    if (step.step_name === RESOLVE_CONFLICT) {
      // The recovered build is merged, and the merge checks it: it already passed everything before the merge on its own.
      return enabledStep(rt.workflow, 'merge');
    }
    // A repaired merge check is checked again by the merge itself (reviewed first when the repair strayed out of scope).
    if (isMergeRepair(step.step_name)) {
      const merge = enabledStep(rt.workflow, 'merge');
      if (merge) return this.afterRecovery(rt, merge);
    }
    if (step.step_type === 'repair') return recheckStep(rt.workflow) ?? nextStep(rt.workflow, step.step_name);
    return nextStep(rt.workflow, step.step_name);
  }

  /** Where a recovered build goes once its check passes: the merge, unless a merge repair strayed out of scope, then its review first. */
  private afterRecovery(rt: SliceRuntime, merge: WorkflowStep): WorkflowStep {
    if (!this.store.mergeRecoveryScopeWarned(rt.runId)) return merge;
    return enabledStep(rt.workflow, 'review') ?? merge;
  }

  /** Moves to the step after `after`, or completes the slice when there is none. */
  private moveOn(rt: SliceRuntime, counters: Counters, after: string | null, at: number): void {
    const next = nextStep(rt.workflow, after);
    this.moveTo(rt, counters, next ?? null, at);
  }

  /** Moves to `next`, lifting any hold, or completes the slice when it is null; holds instead before completing a workflow with no merge step while any acceptance check is unruled. */
  private moveTo(rt: SliceRuntime, counters: Counters, next: WorkflowStep | null, at: number, event?: string): 'completed' | 'active' | 'held' {
    // A workflow with a merge has asked already, after its check; only one without a merge asks here.
    const unruled = next === null && !rt.workflow.steps.some((step) => step.enabled && step.step_type === 'merge') ? unruledChecks(this.conn, rt.sliceId) : null;
    if (unruled !== null) {
      this.hold(rt, counters, checksSignOffHold(unruled), at);
      return 'held';
    }
    this.store.saveCounters(rt.sliceId, counters, at);
    if (next === null) {
      this.store.endRun(rt.runId, 'completed', at);
      this.write({ sliceId: rt.sliceId, event: event ?? 'complete', to: 'completed', step: null, runId: rt.runId, at });
      return 'completed';
    }
    this.write({ sliceId: rt.sliceId, event: event ?? 'step', to: 'active', step: next.step_name, runId: rt.runId, at });
    return 'active';
  }

  /** After the one replan: a fresh run on the same workflow snapshot, from its first step; counters carry over. */
  private restartAfterReplan(rt: SliceRuntime, counters: Counters, at: number): void {
    this.store.saveCounters(rt.sliceId, counters, at);
    this.store.endRun(rt.runId, 'replanned', at);
    const runId = this.store.openRun(rt.sliceId, rt.workflow, at);
    const first = nextStep(rt.workflow, null);
    this.write({ sliceId: rt.sliceId, event: 'replanned', step: first?.step_name ?? null, runId, at });
  }

  /** Holds after a failure; a merge that failed past its merge step (in its resolution or the check after it) holds at the merge, to retry there. */
  private holdAfter(rt: SliceRuntime, step: WorkflowStep, counters: Counters, hold: UnifiedHold, dispatchId: DispatchId, at: number): void {
    const merge = hold.code === 'merge_failed' && step.step_type !== 'merge' ? rt.workflow.steps.find((each) => each.enabled && each.step_type === 'merge') : undefined;
    this.hold(rt, counters, hold, at, { dispatchId, ...(merge ? { step: merge.step_name } : {}) });
  }

  private fail(rt: SliceRuntime, step: WorkflowStep, counters: Counters, failure: FailureNote, lane: RepairLane | null, at: number): void {
    let repeated: UnifiedHold | null = null;
    if (lane) {
      const previous = this.store.blockers(lane, [...rt.settled[lane], failure.dispatchId]);
      const current = previous.pop()!;
      const { settledIds, hold } = settleDefectRound(lane, previous, {
        ...current, outcome: 'blocked', stepName: step.step_name, lastError: failure.error,
      });
      counters = { ...counters, settled: { ...rt.settled, [lane]: settledIds } };
      repeated = hold;
    }
    const proposed: FailureAction = repeated ? { kind: 'owner', hold: repeated } : onFailure({
      workflow: rt.workflow, step, ...failure,
      retriesUsed: rt.retryCount,
      conflictResolutionsUsed: rt.conflictResolutions,
      rebaseRepairsUsed: rt.rebaseRepairs,
      checkRepairs: rt.checkRepairs, reviewRepairs: rt.reviewRepairs, repairLane: rt.repairLane,
      // With no replan step configured there is nothing to replan on: the owner decides instead.
      replanUsed: counters.replanDispatchId !== null || this.options.replanStep === null,
    });
    // A final attempt can exhaust both limits. Record the cap so a retry that resets it requires inspection.
    const breach = proposed.kind !== 'owner' || proposed.hold.code === 'escalation_exhausted'
      ? this.budgetBreach(rt, step) : null;
    const override = breach ?? repeated?.detail;
    const action: FailureAction = override?.code === 'escalation_exhausted'
      ? { kind: 'owner', hold: holdOf({
        ...override,
        lastError: breach && failure.verdict === 'changes_needed'
          ? `${override.lastError}\n${failure.error}` : override.lastError,
        ...reviewFindings(failure),
      }) }
      : proposed;
    this.apply(rt, step, counters, failure, action, at);
  }

  /** Writes what the failure policy chose for a failed dispatch: its counters and the move, in the caller's transaction. */
  private apply(rt: SliceRuntime, step: WorkflowStep, counters: Counters, failure: FailureNote, action: FailureAction, at: number): void {
    const base = { sliceId: rt.sliceId, runId: rt.runId, dispatchId: failure.dispatchId, at };
    switch (action.kind) {
      case 'retry': {
        const retrying = { ...counters, retryCount: rt.retryCount + 1, lastRetryAt: at, nextRetryAt: at + backoff(rt.retryCount) };
        this.store.saveCounters(rt.sliceId, retrying, at);
        this.write({ ...base, event: 'retry_scheduled', hold: null, data: { until: retrying.nextRetryAt } });
        return;
      }
      case 'switch':
        // At once and without spending a retry: the next reviewer route runs, or the slice holds before dispatch.
        this.store.saveCounters(rt.sliceId, { ...counters, lastRetryAt: at, nextRetryAt: at }, at);
        this.write({ ...base, event: 'review_switch', hold: null, data: { step: step.step_name, until: at } });
        return;
      case 'resolve_conflict':
        // Out of the merge queue at once, so the slices behind it land while this one is resolved.
        this.store.saveCounters(rt.sliceId, { ...counters, retryCount: 0, mergeQueueSeq: null, nextRetryAt: null, conflictResolutions: rt.conflictResolutions + 1 }, at);
        this.write({ ...base, event: 'resolve_conflict', step: action.step.step_name, data: { files: [...(failure.files ?? [])] } });
        return;
      case 'check_repair':
        // Out of the merge queue at once, as a conflict is: the slices behind it land while this one is repaired in place.
        this.store.saveCounters(rt.sliceId, { ...counters, retryCount: 0, mergeQueueSeq: null, nextRetryAt: null, checkRepairs: rt.checkRepairs + 1 }, at);
        this.write({ ...base, event: 'check_repair', step: action.step.step_name, data: { failedStep: step.step_name, attempt: rt.checkRepairs + 1 } });
        return;
      case 'post_rebase_repair':
        this.store.saveCounters(rt.sliceId, { ...counters, retryCount: 0, mergeQueueSeq: null, nextRetryAt: null, rebaseRepairs: rt.rebaseRepairs + 1 }, at);
        this.write({ ...base, event: 'post_rebase_repair', step: action.step.step_name, data: { failedStep: step.step_name, attempt: rt.rebaseRepairs + 1 } });
        return;
      case 'repair':
        // Counted when scheduled: an interrupted repair reruns without a new decision, so it never spends budget twice.
        this.store.markRequiredRepair(failure.dispatchId);
        this.store.saveCounters(rt.sliceId, { ...counters, retryCount: 0, ...spendRepair(rt, laneOf(step, rt.repairLane)) }, at);
        this.write({ ...base, event: 'repair', step: action.step.step_name });
        return;
      case 'replan':
        this.store.saveCounters(rt.sliceId, { ...counters, retryCount: 0 }, at);
        this.write({ ...base, event: 'replan', step: REPLAN });
        return;
      case 'owner':
        this.holdAfter(rt, step, counters, action.hold, failure.dispatchId, at);
    }
  }
}
