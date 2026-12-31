// Pure projection of a slice run's display track (step order, surviving outcomes, durations, types, and return arrow),
// shared by `workRail` and `pipeline.slice` so both views always show the same track.
import { enabledSteps, RESERVED_STEP_NAMES, type MergeActivity, type MergePhase, type ReviewVerdict, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { approves } from '../pipeline/dual-review';
import { isMergeRepair, REPLAN, RESOLVE_CONFLICT } from '../pipeline/policy';

interface TrackAttempt {
  readonly outcome: string | null;
  readonly verdict: ReviewVerdict | null;
  readonly elapsedMs: number | null;
}

interface ProjectTrackInput {
  readonly pipeline: string | null;
  readonly attempts: Readonly<Record<string, TrackAttempt>>;
  readonly currentStep: string | null;
  readonly origin: string | null;
  readonly scopeWarned: boolean;
  readonly stopped: boolean;
  /** The merge step stopped only to ask the owner to sign off the remaining checks: its check passed, so it is not a failure. */
  readonly awaitingSignOff?: boolean;
}

interface ProjectedTrack {
  readonly stepNames: string[];
  readonly stepOutcomes: Record<string, 'succeeded' | 'failed'>;
  readonly stepDurationsMs: (number | null)[];
  readonly stepTypes: Record<string, string>;
  readonly stepIndex?: number;
  readonly stepTotal?: number;
  readonly loopBack?: { readonly from: string; readonly to: string };
}

const isMergeRecovery = (name: string): boolean => name === RESOLVE_CONFLICT || isMergeRepair(name);

/** A review dispatch's outcome ruled by its verdict: non-approving verdicts count as `failed` on the track. */
export function ruledTrackStatus(outcome: string, verdict: ReviewVerdict | null): string {
  return outcome === 'succeeded' && verdict !== null && !approves(verdict) ? 'failed' : outcome;
}

/** How a finished attempt ended, for the track; null while it runs or was interrupted. */
function attemptOutcome(attempt: TrackAttempt | undefined): 'succeeded' | 'failed' | null {
  if (attempt === undefined || attempt.outcome === null || attempt.outcome === 'interrupted') return null;
  return ruledTrackStatus(attempt.outcome, attempt.verdict) === 'succeeded' ? 'succeeded' : 'failed';
}

/** The enabled steps of a run's workflow snapshot; none when it holds no step list (a legacy or minimal snapshot). */
function workflowStepsOf(pipeline: string | null): WorkflowStep[] {
  const workflow = pipeline === null ? null : JSON.parse(pipeline) as (Partial<Workflow> & { noProjectCommands?: number }) | null;
  if (!workflow || !Array.isArray(workflow.steps)) return [];
  const steps = enabledSteps({ steps: workflow.steps });
  return workflow.noProjectCommands ? steps.map(step => step.step_type === 'merge' ? { ...step, checkBeforeMerge: false } : step) : steps;
}

/** Keep dispatched repairs in workflow order even after the runner returns to an earlier step. */
function trackSteps(pipeline: string | null, includeRepair: (name: string) => boolean, currentStep: string | null): WorkflowStep[] {
  return workflowStepsOf(pipeline).filter((step) => step.step_type !== 'repair' || step.step_name === currentStep || includeRepair(step.step_name));
}

/** Place merge recoveries before Merge; Replan appends while running and moves before Merge once verification restarts. */
function trackNames(steps: readonly WorkflowStep[], types: ReadonlyMap<string, string>, currentStep: string | null, includeRecovery: (name: string) => boolean): string[] {
  const names = steps.map((step) => step.step_name);
  for (const name of RESERVED_STEP_NAMES) {
    if ((name !== currentStep && !includeRecovery(name)) || names.includes(name)) continue;
    const beforeMerge = isMergeRecovery(name) || (name === REPLAN && name !== currentStep);
    const merge = beforeMerge ? names.findIndex((candidate) => types.get(candidate) === 'merge') : -1;
    names.splice(merge < 0 ? names.length : merge, 0, name);
  }
  return names;
}

interface OutcomeContext {
  readonly names: readonly string[];
  readonly types: ReadonlyMap<string, string>;
  readonly attempts: Readonly<Record<string, TrackAttempt>>;
  readonly currentStep: string | null;
  readonly origin: string | null;
  readonly at: number;
  readonly originIndex: number;
  readonly mergeRecovery: boolean;
  readonly scopeWarned: boolean;
  readonly succeeded: (name: string) => boolean;
}

function stepOutcomesOf(ctx: OutcomeContext): Record<string, 'succeeded' | 'failed'> {
  const { names, types, attempts, currentStep, origin, at, originIndex, mergeRecovery, scopeWarned, succeeded } = ctx;
  const hasAttempt = (name: string): boolean => Object.hasOwn(attempts, name);
  // Gates advance without a dispatch. Only reaching a later normal step proves approval, since recovery can bypass a gate.
  const progress = names.findLastIndex((name) => types.has(name) && types.get(name) !== 'repair' && (name === currentStep || hasAttempt(name)));
  const keepDownstream = (name: string, index: number): boolean => {
    if (!succeeded(name)) return false;
    if (mergeRecovery && index < originIndex) return !(scopeWarned && types.get(name) === 'review');
    return (origin === null || name === origin) && (types.get(name) === 'repair' || !types.has(name));
  };
  return Object.fromEntries(names.flatMap((name, index) => {
    const downstream = at >= 0 && index > at;
    const gate = types.get(name) === 'gate';
    if (gate && (downstream ? name === origin || (mergeRecovery && index < originIndex && index < progress) : index < progress)) {
      return [[name, 'succeeded'] as const];
    }
    if (downstream && !keepDownstream(name, index)) return [];
    const outcome = hasAttempt(name) ? attemptOutcome(attempts[name]) : null;
    return outcome ? [[name, outcome] as const] : [];
  }));
}

function loopBackOf(currentStep: string | null, origin: string | null, at: number, originIndex: number, stopped: boolean) {
  if (stopped || currentStep === null || at < 0 || isMergeRecovery(currentStep) || origin === null || originIndex <= at) return undefined;
  return { from: origin, to: currentStep };
}

/** A merge step stopped for the owner's sign-off reads as the step now running, not as a failure. */
function dropMergeOutcome(outcomes: Record<string, unknown>, types: ReadonlyMap<string, string>, currentStep: string | null): void {
  if (currentStep !== null && types.get(currentStep) === 'merge') delete outcomes[currentStep];
}

/** Project a slice run's display track from its workflow snapshot, latest attempts, current step, and return origin. */
export function projectTrack({ pipeline, attempts, currentStep, origin, scopeWarned, stopped, awaitingSignOff = false }: ProjectTrackInput): ProjectedTrack {
  const succeeded = (name: string): boolean => Object.hasOwn(attempts, name) && attemptOutcome(attempts[name]) === 'succeeded';
  const steps = trackSteps(pipeline, succeeded, currentStep);
  const types = new Map(steps.map((step) => [step.step_name, step.step_type]));
  const names = trackNames(steps, types, currentStep, succeeded);
  if (names.length === 0) return { stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} };
  const at = currentStep === null ? -1 : names.indexOf(currentStep);
  const originIndex = origin === null ? -1 : names.indexOf(origin);
  const mergeRecovery = origin !== null && isMergeRecovery(origin) && originIndex >= 0 && succeeded(origin);
  const stepOutcomes = stepOutcomesOf({ names, types, attempts, currentStep, origin, at, originIndex, mergeRecovery, scopeWarned, succeeded });
  if (awaitingSignOff) dropMergeOutcome(stepOutcomes, types, currentStep);
  const stepDurationsMs = names.map((name) => (Object.hasOwn(stepOutcomes, name) ? attempts[name]?.elapsedMs ?? null : null));
  const loopBack = loopBackOf(currentStep, origin, at, originIndex, stopped);
  return {
    stepNames: names,
    stepOutcomes,
    stepDurationsMs,
    stepTypes: Object.fromEntries(types),
    ...(at < 0 ? {} : { stepIndex: at + 1, stepTotal: names.length }),
    ...(loopBack === undefined ? {} : { loopBack }),
  };
}

/** The run's enabled merge step, when it has one. */
export const mergeStepOf = (pipeline: string | null): WorkflowStep | undefined => workflowStepsOf(pipeline).find((step) => step.step_type === 'merge');

interface MergeProgressInput {
  readonly pipeline: string | null;
  readonly currentStep: string | null;
  readonly held: boolean;
  readonly waitingForTestSlot: boolean;
  /** Slices ahead in the merge queue; null when the slice holds no queue position. */
  readonly ahead: number | null;
  /** The open merge dispatch's phase and the slices its batch check covers. */
  readonly phase: string | null;
  readonly batch: readonly string[] | null;
  /** The size of the batch of an active head this slice waits in, when it is a follower. */
  readonly followerOf: number | null;
}

/** An open merge dispatch's phase; only a batch check counts its batch, which a head keeps recorded while it lands and pushes. */
const openPhaseOf = (phase: MergePhase, batch: readonly string[] | null): MergeActivity =>
  (phase === 'batch_checking' && batch !== null ? { phase, count: batch.length } : { phase });

/** Live merge progress and whether checks are off, from what the views already read: the same for the rail and the slice. */
export function mergeProgressOf(input: MergeProgressInput): { mergeActivity?: MergeActivity; checksOff?: true } {
  const merge = mergeStepOf(input.pipeline);
  const checksOff = merge?.checkBeforeMerge === false ? { checksOff: true as const } : {};
  if (input.waitingForTestSlot || merge === undefined || input.currentStep !== merge.step_name) return checksOff;
  if (input.phase !== null) return { ...checksOff, mergeActivity: openPhaseOf(input.phase as MergePhase, input.batch) };
  if (input.followerOf !== null) return { ...checksOff, mergeActivity: { phase: 'batch_checking', count: input.followerOf } };
  if (!input.held && input.ahead !== null) return { ...checksOff, mergeActivity: { phase: 'queued', count: input.ahead } };
  return checksOff;
}
