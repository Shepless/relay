// How a Playbook run's steps read from its `step_dispatches`, for every view that tells them without the run's chat card
// (the work rail and a trigger's run history), so two projections never drift apart on what counts as unfinished.

export type PlaybookStepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'stopped';

/** The part of a dispatch row a step's status is told from. */
interface StepAttempt {
  readonly stepName: string;
  readonly outcome: string | null;
  readonly endedAt: number | null;
  /** The parallel round and lane (from the dispatch's `config_json`) of a side-by-side attempt; null for a single-model one. */
  readonly round?: string | null;
  readonly lane?: number | null;
}

/** The part of a run row the steps' statuses are told from. */
interface PlaybookRunState {
  readonly state: string;
  readonly endedAt: number | null;
}

/**
 * A step's attempts that its status is told from: the latest attempt of each lane of its latest parallel round, in lane order,
 * or just the latest attempt for a single-model step. A fallback reopened on a crashed lane replaces that lane's earlier attempt.
 */
export function roundOf<T extends StepAttempt>(attempts: readonly T[], stepName: string): T[] {
  const latest = attempts.findLast((each) => each.stepName === stepName);
  if (!latest || latest.round == null) return latest ? [latest] : [];
  const byLane = new Map<number, T>();
  for (const each of attempts) if (each.stepName === stepName && each.round === latest.round) byLane.set(each.lane ?? 0, each);
  return [...byLane.entries()].sort(([a], [b]) => a - b).map(([, each]) => each);
}

/**
 * The name of the step a parked run waits at: the first one whose latest attempt has not succeeded (a `revised` or `interrupted`
 * attempt, or every lane of its latest round, has not), since a parked run has no dispatch open at its gate. None unless the run is open and parked.
 */
export function parkedStepName(run: PlaybookRunState, stepNames: readonly string[], attempts: readonly StepAttempt[]): string | undefined {
  if (run.endedAt !== null || run.state !== 'awaiting_gate') return undefined;
  return stepNames.find((name) => !roundOf(attempts, name).some((each) => each.outcome === 'succeeded'));
}

/**
 * A step's status from its latest round (`roundOf`). A round with a `revised` lane (sent back by the owner) is unfinished even
 * once the run ended, and so is a drained one (an `interrupted` lane, nothing succeeded or still going) of an open run: the step
 * runs again, or, when parked, waits for the owner. A round whose lanes are all through succeeded when any lane did, whatever
 * the last lane to end said.
 */
export function stepStatusOf(round: readonly StepAttempt[], run: PlaybookRunState, parked: boolean): PlaybookStepStatus {
  const open = run.endedAt === null;
  const unfinished = parked ? 'waiting' : 'pending';
  if (round.length === 0 || round.some((each) => each.outcome === 'revised')) return unfinished;
  const stillGoing = open && round.some((each) => each.endedAt === null && each.outcome === null);
  if (!stillGoing && round.some((each) => each.outcome === 'succeeded')) return 'succeeded';
  if (stillGoing) return 'running';
  if (open && round.some((each) => each.outcome === 'interrupted')) return unfinished;
  return run.state === 'stopped' ? 'stopped' : 'failed';
}

/**
 * The attempt a step reads its session, summary, runner and model from: the last lane that succeeded, else the latest. None
 * for a round the owner sent back, whose sessions and notes belong to the sent-back attempt, not the step's redo.
 */
export function shownAttemptOf<T extends StepAttempt>(round: readonly T[]): T | undefined {
  if (round.some((each) => each.outcome === 'revised')) return undefined;
  return round.findLast((each) => each.outcome === 'succeeded') ?? round.at(-1);
}

/** Whether a lane's kept records still stand: a sent-back (`revised`) lane's are hidden, as a single sent-back attempt's are. */
export const keepsRecords = (attempt: StepAttempt | undefined): boolean => attempt !== undefined && attempt.outcome !== 'revised';

/** One lane of a parallel round, as a view lists it. */
export interface LaneDetail<S extends string = string> {
  readonly lane: number;
  readonly state: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'revised';
  readonly sessionId: S | null;
  readonly runner?: string;
  readonly model?: string;
  readonly summary?: string;
}

const LANE_STATES: readonly string[] = ['succeeded', 'interrupted', 'revised'];
const laneStateOf = (outcome: string | null): LaneDetail['state'] => (outcome === null ? 'running' : LANE_STATES.includes(outcome) ? outcome as LaneDetail['state'] : 'failed');

/** The lanes of a round of more than one, each with its state; nothing for a single-model step, whose one attempt is the step. */
export function lanesOf<T extends StepAttempt & { readonly sessionId: string | null; readonly runner?: string | null; readonly model?: string | null; readonly summary?: string | null }>(round: readonly T[]): LaneDetail<NonNullable<T['sessionId']>>[] | undefined {
  if (round.length < 2) return undefined;
  return round.map((each, lane) => ({
    lane: each.lane ?? lane, state: laneStateOf(each.outcome), sessionId: each.sessionId as NonNullable<T['sessionId']> | null,
    ...(each.runner ? { runner: each.runner } : {}), ...(each.model ? { model: each.model } : {}), ...(each.summary ? { summary: each.summary } : {}),
  }));
}
