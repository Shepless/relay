import type { SliceState } from '../../shared/contracts/slices';
import { approvedOf, goOf, heldOf, isWait, last, of, planOf, stateOf } from './sliceLogFacts';
import type { CoreState, LogEvent } from './sliceLogTypes';

/** A slice's times and steps, read from its event list (`sliceLog.ts`): moved here whole, unchanged. */

/**
 * A slice's times: when it began, when it was merged, and how long it has been in each state and held (milliseconds).
 * Merging is counted on its own, from when its merge began (`merge` `started`) until it is merged: its state stays
 * Checking all that time, and that is not counted as checking.
 */
export interface Times {
  startedAt: number | null;
  mergedAt: number | null;
  building: number;
  testing: number;
  checking: number;
  merging: number;
  held: number;
  /** Of those, how long it waited for the merge lock, and for a test slot (`wait`). */
  waitingMerge: number;
  waitingTests: number;
}
export function timesOf(events: readonly LogEvent[], now: number): Times {
  const times: Times = { startedAt: last(events, 'begun') ? of(events, 'begun')[0].at : null, mergedAt: null, building: 0, testing: 0, checking: 0, merging: 0, held: 0, waitingMerge: 0, waitingTests: 0 };
  let waitSince: { on: 'merge' | 'tests'; at: number } | null = null;
  let state: CoreState = 'planned';
  let since = 0;
  let merging = false;
  let heldSince: number | null = null;
  const close = (at: number) => {
    if (state === 'building' || state === 'testing' || state === 'checking') {
      times[merging && state === 'checking' ? 'merging' : state] += Math.max(0, at - since);
    }
  };
  const lift = (at: number) => {
    if (heldSince !== null) {
      times.held += Math.max(0, at - heldSince);
      heldSince = null;
    }
  };
  for (const event of events) {
    // (a wait never ended, cut short by a quit, is over once anything else happens to the slice)
    if (waitSince && !isWait(event) && event.kind !== 'note') {
      times[waitSince.on === 'merge' ? 'waitingMerge' : 'waitingTests'] += Math.max(0, event.at - waitSince.at);
      waitSince = null;
    }
    if (event.kind === 'state') {
      close(event.at);
      lift(event.at);
      state = event.data.to;
      since = event.at;
      merging = false;
      if (state === 'merged') {
        times.mergedAt = event.at;
      }
    } else if (event.kind === 'merge' && event.data.step === 'started' && state === 'checking') {
      close(event.at);
      since = event.at;
      merging = true;
    } else if (event.kind === 'held') {
      heldSince ??= event.at;
    } else if (event.kind === 'released' || event.kind === 'retried' || event.kind === 'begun') {
      lift(event.at);
    } else if (isWait(event)) {
      const on = event.data.step === 'waiting_lock' ? 'merge' : 'tests';
      if (event.data.ms !== undefined) {
        // (its length as measured; a wait begun and ended with no start on record is counted all the same)
        times[on === 'merge' ? 'waitingMerge' : 'waitingTests'] += event.data.ms;
        waitSince = null;
      } else {
        waitSince ??= { on, at: event.at };
      }
    }
  }
  close(now);
  lift(now);
  if (waitSince) {
    times[waitSince.on === 'merge' ? 'waitingMerge' : 'waitingTests'] += Math.max(0, now - waitSince.at);
  }
  return times;
}

/**
 * The slice's state as the screens there are today read it (the `state` column of its record): one rule for the
 * map. Building → building; Testing → checking; Checking → reviewing, and merging once its check is passed; Merged →
 * done. A slice held with nothing left for Relay to try shows as failed, with what holds it as the reason; one the
 * owner stopped shows as stopped. Held for any other reason it stays where it is, and its line says what holds it.
 */
export function shownAs(events: readonly LogEvent[]): { state: SliceState; reason: string | null } | undefined {
  const state = stateOf(events);
  if (state === 'planned') {
    return undefined;
  }
  if (state === 'merged' || state === 'released') {
    return { state: 'done', reason: null };
  }
  const held = heldOf(events);
  if (held?.kind === 'owner') {
    return { state: 'failed', reason: held.text };
  }
  if (held?.kind === 'stopped') {
    return { state: 'stopped', reason: null };
  }
  return { state: state === 'building' ? 'building' : state === 'testing' ? 'checking' : approvedOf(events) ? 'merging' : 'reviewing', reason: null };
}

/** Whether every slice of a milestone is merged: the milestone may then be released (rule 7; the release itself is built elsewhere). */
export function milestoneAllMerged(states: readonly CoreState[]): boolean {
  return states.length > 0 && states.every((state) => state === 'merged' || state === 'released');
}

// ---- Where it is now, and its steps ---------------------------------------------------------------

/** A slice's steps, as its strip and its timeline name them, in order. */
export type StepKey = 'plan' | 'build' | 'test' | 'check' | 'merge';
export const STEP_KEYS: StepKey[] = ['plan', 'build', 'test', 'check', 'merge'];
/** Each step's word: the strip's and the "Now:" line's. */
export const STEP_WORD: Record<StepKey, string> = { plan: 'Plan', build: 'Build', test: 'Test', check: 'Check', merge: 'Merging' };

/** The step a slice is in: Build, Test, Check, or Merging once its check is passed (and once merged). */
export function stepOf(events: readonly LogEvent[]): StepKey {
  const state = stateOf(events);
  return state === 'planned' ? 'plan' : state === 'building' || last(goOf(events), 'replan')?.data.step === 'asked' ? 'build' : state === 'testing' ? 'test' : state === 'checking' && !approvedOf(events) ? 'check' : 'merge';
}

/** The events of its merge as it stands: from when its check was last passed, in the plan it is on. Empty before. */
export function mergeGoOf(events: readonly LogEvent[]): LogEvent[] {
  const plan = planOf(events);
  let from = -1;
  plan.forEach((event, at) => {
    if (event.kind === 'approved') {
      from = at;
    }
  });
  return from < 0 ? [] : plan.slice(from);
}

/** A run of the tests that failed (one that could not start is the recipe's, and one of a project with none passed nothing). */
export const failedRun = (event: LogEvent): event is LogEvent<'test'> => event.kind === 'test' && event.data.exit !== 0 && !event.data.cannotStart && !event.data.none;

/**
 * How many times a step has gone round, in the go it is on: its builds (Build), its runs of the tests (Test, the one
 * under way counted), its rounds (Check), its rounds of merging (Merging: a round starts again after the tests failed
 * on the merged result). THE count of the strip's "·2" and the timeline's.
 */
export function stepCountOf(events: readonly LogEvent[], step: StepKey = stepOf(events)): number {
  const plan = planOf(events);
  if (step === 'build') {
    return Math.max(1, of(plan, 'agent_started').filter((event) => event.data.role === 'build').length);
  }
  if (step === 'test') {
    const runs = of(plan, 'test').filter((event) => !event.data.merged);
    const entered = of(plan, 'state').filter((event) => event.data.to === 'testing').at(-1);
    const running = stateOf(events) === 'testing' && !!entered && !runs.some((event) => event.seq > entered.seq);
    return Math.max(1, runs.length + (running ? 1 : 0));
  }
  if (step === 'check') {
    return Math.max(1, ...of(plan, 'check').map((event) => event.data.round));
  }
  if (step === 'merge') {
    return 1 + mergeGoOf(events).filter((event) => failedRun(event) && event.data.merged).length;
  }
  return 1;
}
