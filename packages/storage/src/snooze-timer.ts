/** The longest delay `setTimeout` takes; a later wake time is re-armed when this runs out. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/**
 * One timer for the earliest snooze still ahead, so `onDue` runs when it comes due with nothing written. `arm` after any
 * snooze changes; `close` stops it for good, so what is stored during shutdown arms nothing.
 */
export function snoozeTimer(snoozes: { earliestSnooze(now: number): number | null }, onDue: () => void, now: () => number = Date.now): { arm(): void; close(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const arm = (): void => {
    clearTimeout(timer);
    if (closed) return;
    const at = snoozes.earliestSnooze(now());
    if (at === null) return;
    timer = setTimeout(() => {
      onDue();
      arm();
    }, Math.min(at - now(), MAX_DELAY_MS));
    timer.unref();
  };
  const close = (): void => {
    closed = true;
    clearTimeout(timer);
  };
  return { arm, close };
}
