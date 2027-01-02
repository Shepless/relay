// The one idle limit for AI turns: it measures silence, never how long the whole turn has taken.

/** A watchdog that calls `onIdle` once `ms` pass with no `beat`; `stop` clears it on every way out of a reply. */
export function idleWatch(ms: number, onIdle: () => void): { beat(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const beat = (): void => {
    if (done) return;
    clearTimeout(timer);
    timer = setTimeout(() => { done = true; onIdle(); }, ms);
  };
  beat();
  return { beat, stop: () => { done = true; clearTimeout(timer); } };
}
