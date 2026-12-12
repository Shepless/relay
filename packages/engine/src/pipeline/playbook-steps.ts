// How a Playbook run's steps read from its `step_dispatches`, for every view that tells them without the run's chat card
// (the work rail and a trigger's run history), so two projections never drift apart on what counts as unfinished.

export type PlaybookStepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopped';

/** The part of a dispatch row a step's status is told from. */
interface StepAttempt {
  readonly stepName: string;
  readonly outcome: string | null;
  readonly endedAt: number | null;
}

/** The part of a run row the steps' statuses are told from. */
interface PlaybookRunState {
  readonly state: string;
  readonly endedAt: number | null;
}

/**
 * The name of the step a parked run waits at: the first one whose latest attempt has not succeeded (a `revised` or `interrupted`
 * attempt has not), since a parked run has no dispatch open at its gate. None unless the run is open and parked.
 */
export function parkedStepName(run: PlaybookRunState, stepNames: readonly string[], attempts: readonly StepAttempt[]): string | undefined {
  if (run.endedAt !== null || run.state !== 'awaiting_gate') return undefined;
  return stepNames.find((name) => attempts.findLast((each) => each.stepName === name)?.outcome !== 'succeeded');
}

/**
 * A step's status from its latest attempt. A `revised` attempt (sent back by the owner) is unfinished even once the run ended,
 * and so is an `interrupted` one (the engine drained) of an open run: the step runs again, or, when parked, waits for the owner.
 */
export function stepStatusOf(latest: StepAttempt | undefined, run: PlaybookRunState, parked: boolean): PlaybookStepStatus {
  const open = run.endedAt === null;
  const unfinished = parked ? 'waiting' : 'pending';
  if (!latest) return unfinished;
  if (latest.outcome === 'succeeded') return 'succeeded';
  if (latest.outcome === 'revised' || (open && latest.outcome === 'interrupted')) return unfinished;
  if (open && latest.endedAt === null) return 'running';
  return run.state === 'stopped' ? 'stopped' : 'failed';
}
