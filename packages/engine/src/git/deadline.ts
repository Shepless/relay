/** Longest a check or scan may go without finishing another piece of work. */
const IDLE_MS = 60_000;
/** A backstop far above any real run, for work that trickles forever. */
export const CEILING_MS = 30 * 60_000;

/**
 * A deadline on standing still rather than on total time. Call `progress` as work completes and `done` at the end.
 * `signal` also follows the caller's; `expired` tells a timeout apart from the caller stopping.
 */
export function progressDeadline(caller?: AbortSignal) {
  const idle = new AbortController();
  const timer = setTimeout(() => idle.abort(new Error('Timed out without progress')), IDLE_MS);
  const expired = AbortSignal.any([idle.signal, AbortSignal.timeout(CEILING_MS)]);
  const progress = () => void timer.refresh();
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
    done: () => clearTimeout(timer),
  };
}
