import { progressDeadline } from '@relay-v3/storage/progress-deadline';
import { GIT_READ_CEILING_MS } from './git';

/** Longest a check or scan may go without finishing another piece of work. */
const IDLE_MS = 60_000;

/**
 * The shared progress deadline for a check or scan made of many Git reads. Call `progress` as work completes and
 * `done` at the end. `signal` also follows the caller's; `expired` tells a timeout apart from the caller stopping.
 */
export function scanDeadline(caller?: AbortSignal) {
  const { signal: expired, heard: progress, end: done } = progressDeadline(IDLE_MS, GIT_READ_CEILING_MS);
  return {
    expired,
    signal: caller ? AbortSignal.any([caller, expired]) : expired,
    progress,
    /** Count every chunk of a long read as progress. */
    async *track<T>(chunks: AsyncIterable<T>) {
      for await (const chunk of chunks) {
        progress();
        yield chunk;
      }
    },
    done,
  };
}
