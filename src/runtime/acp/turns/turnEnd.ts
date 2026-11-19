import type { TurnEnd } from '../../runners/RunnerAdapter';

/**
 * How the protocol's stop reason ends a turn. A cancel is a stop, never a failure. A turn cut short
 * by a limit or a refusal has still ended; its reason is kept so the chat can say why.
 */
export function turnEndFromStopReason(stopReason: string | undefined, stopRequested: boolean): TurnEnd {
  if (stopReason === 'cancelled' || stopRequested) {
    return { state: 'stopped', stopReason: stopRequested ? 'user' : 'cancelled' };
  }
  return { state: 'ended', stopReason: stopReason ?? 'end_turn' };
}

/** A prompt that threw: a stop the user asked for is still a stop; anything else is a failure. */
export function turnEndFromError(error: unknown, stopRequested: boolean, runnerGone: boolean): TurnEnd {
  if (stopRequested) {
    return { state: 'stopped', stopReason: 'user' };
  }
  if (runnerGone) {
    return { state: 'failed', stopReason: 'runner_exited', error: 'The runner stopped: its process ended.' };
  }
  return { state: 'failed', stopReason: 'runner_error', error: error instanceof Error ? error.message : String(error) };
}
