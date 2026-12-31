import { holdOf, type Hold } from './fsm';
import type { RepairLane } from './policy';

interface BlockedRound {
  readonly dispatchId: string;
  readonly blockingKeys: ReadonlySet<string>;
}

type Settlement =
  | { readonly outcome: 'passed' }
  | (BlockedRound & { readonly outcome: 'blocked'; readonly stepName: string; readonly lastError: string });

/** One lane, oldest first. Only call after accepting a substantive primary result,
 * with all reviewers merged. The runtime keeps IDs only, never the findings. */
export function settleDefectRound(
  lane: RepairLane,
  previous: readonly BlockedRound[],
  current: Settlement,
): { settledIds: string[]; hold: Hold | null } {
  if (current.outcome === 'passed') return { settledIds: [], hold: null };

  const last = previous.at(-1);
  const first = previous.at(-2);
  if (last?.dispatchId === current.dispatchId || first?.dispatchId === current.dispatchId) {
    return { settledIds: previous.map(round => round.dispatchId), hold: null };
  }

  const settledIds = last ? [last.dispatchId, current.dispatchId] : [current.dispatchId];
  if (first && last) {
    for (const key of current.blockingKeys) {
      if (first.blockingKeys.has(key) && last.blockingKeys.has(key)) {
        return {
          settledIds,
          hold: holdOf({
            code: 'escalation_exhausted', attempts: 3, stepName: current.stepName,
            lastError: current.lastError, repeatedClass: { lane, key },
          }),
        };
      }
    }
  }
  return { settledIds, hold: null };
}
