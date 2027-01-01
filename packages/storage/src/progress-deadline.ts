// The one rule for stopping slow work: silence stops it, progress never does, and a generous ceiling catches what
// would run forever. Used for network and disk work whose healthy duration depends on its size.

interface ProgressDeadline {
  /** Aborts, with the reason in words, once the work is silent too long or passes the ceiling. */
  readonly signal: AbortSignal;
  /** The work showed progress: the silence starts over (also after `pause`). */
  heard(): void;
  /** Stops counting silence while it is not the work's turn; the ceiling still counts. */
  pause(): void;
  end(): void;
}

export function progressDeadline(idleMs: number, ceilingMs: number): ProgressDeadline {
  const controller = new AbortController();
  const expire = (why: string): void => controller.abort(new Error(why));
  const ceiling = setTimeout(() => expire(`still running after ${ceilingMs / 60_000} minutes`), ceilingMs);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const pause = (): void => clearTimeout(idle);
  const heard = (): void => {
    pause();
    idle = setTimeout(() => expire(`no progress for ${idleMs / 1000} seconds`), idleMs);
  };
  const end = (): void => {
    pause();
    clearTimeout(ceiling);
  };
  heard();
  return { signal: controller.signal, heard, pause, end };
}
