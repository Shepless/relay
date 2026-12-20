// Pure projection of a slice run's display track (step order, surviving outcomes, durations, types, and return arrow),
// shared by `workRail` and `pipeline.slice` so both views always show the same track.
import { enabledSteps, RESERVED_STEP_NAMES, type ReviewVerdict, type Workflow, type WorkflowStep } from '@relay-v3/contract';
import { approves } from '../pipeline/dual-review';
import { REBASE_REPAIR, REPLAN, RESOLVE_CONFLICT } from '../pipeline/policy';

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

const isMergeRecovery = (name: string): boolean => name === RESOLVE_CONFLICT || name === REBASE_REPAIR;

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
  const workflow = pipeline === null ? null : JSON.parse(pipeline) as Partial<Workflow> | null;
  return workflow && Array.isArray(workflow.steps) ? enabledSteps({ steps: workflow.steps }) : [];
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

/** First `command` or `review` step at or before `currentStep`, else `currentStep` itself. */
function loopTarget(names: readonly string[], types: ReadonlyMap<string, string>, at: number, currentStep: string): string {
  const recheck = names.findIndex((name, index) => index <= at && (types.get(name) === 'command' || types.get(name) === 'review'));
  return recheck >= 0 ? names[recheck] ?? currentStep : currentStep;
}

function loopBackOf(names: readonly string[], types: ReadonlyMap<string, string>, currentStep: string | null, origin: string | null, at: number, originIndex: number, stopped: boolean) {
  if (stopped || currentStep === null || at < 0 || isMergeRecovery(currentStep) || origin === null || originIndex <= at) return undefined;
  return { from: origin, to: loopTarget(names, types, at, currentStep) };
}

/** Project a slice run's display track from its workflow snapshot, latest attempts, current step, and return origin. */
export function projectTrack({ pipeline, attempts, currentStep, origin, scopeWarned, stopped }: ProjectTrackInput): ProjectedTrack {
  const succeeded = (name: string): boolean => Object.hasOwn(attempts, name) && attemptOutcome(attempts[name]) === 'succeeded';
  const steps = trackSteps(pipeline, succeeded, currentStep);
  const types = new Map(steps.map((step) => [step.step_name, step.step_type]));
  const names = trackNames(steps, types, currentStep, succeeded);
  if (names.length === 0) return { stepNames: [], stepOutcomes: {}, stepDurationsMs: [], stepTypes: {} };
  const at = currentStep === null ? -1 : names.indexOf(currentStep);
  const originIndex = origin === null ? -1 : names.indexOf(origin);
  const mergeRecovery = origin !== null && isMergeRecovery(origin) && originIndex >= 0 && succeeded(origin);
  const stepOutcomes = stepOutcomesOf({ names, types, attempts, currentStep, origin, at, originIndex, mergeRecovery, scopeWarned, succeeded });
  const stepDurationsMs = names.map((name) => (Object.hasOwn(stepOutcomes, name) ? attempts[name]?.elapsedMs ?? null : null));
  const loopBack = loopBackOf(names, types, currentStep, origin, at, originIndex, stopped);
  return {
    stepNames: names,
    stepOutcomes,
    stepDurationsMs,
    stepTypes: Object.fromEntries(types),
    ...(at < 0 ? {} : { stepIndex: at + 1, stepTotal: names.length }),
    ...(loopBack === undefined ? {} : { loopBack }),
  };
}
