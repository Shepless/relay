/** How often the AI tools' usage is read without being asked. */
export const USAGE_EVERY_MS = 5 * 60_000;
/** How often what each AI tool offers (its models) is read without being asked. */
export const MODELS_EVERY_MS = 15 * 60_000;
/** Coming back to the window, a reading older than this is made again at once. */
export const STALE_MS = 15 * 60_000;

/**
 * When the AI tools' usage and models are read without being asked (docs/plans/performance.md, item 2). The one
 * rule: on the timers, by the project that reads for all (A.12), and only while someone is there to see it or
 * something is at work. A reading can mean starting an AI tool, so an idle Relay with its window hidden starts none.
 * When the owner comes back to the window, what is older than fifteen minutes is read at once.
 *
 * Not decided here: the reading after a reply and the one forced when a reply is cut off by a limit (`Runtime`), and
 * the owner's own "read again" (always done).
 */
export function watchReadings(deps: {
  /** This project reads for all. */
  reader(): boolean;
  /** How many of this project's agents are at work. */
  working(): number;
  readUsage(): void;
  readModels(): void;
  now?(): number;
}) {
  const now = deps.now ?? Date.now;
  // (until the main process says: the window is taken to be showing, as it is when the engine starts)
  let attended = true;
  let usageAt = -Infinity;
  let modelsAt = -Infinity;
  const wanted = () => deps.reader() && (attended || deps.working() > 0);
  const usage = () => {
    usageAt = now();
    deps.readUsage();
  };
  const models = () => {
    modelsAt = now();
    deps.readModels();
  };
  const usageTick = () => void (wanted() && usage());
  const modelsTick = () => void (wanted() && models());
  const timers = [setInterval(usageTick, USAGE_EVERY_MS), setInterval(modelsTick, MODELS_EVERY_MS)];
  let first: ReturnType<typeof setTimeout> | undefined;
  return {
    usageTick,
    modelsTick,
    /** The main process says whether the window is showing or any project is at work. */
    attend(on: boolean): void {
      const was = attended;
      attended = on;
      if (on && !was && deps.reader()) {
        if (now() - modelsAt >= STALE_MS) {
          models();
        }
        if (now() - usageAt >= STALE_MS) {
          usage();
        }
      }
    },
    /** This project was just made the one that reads for all: the models at once, the usage a moment later. */
    madeReader(): void {
      models();
      clearTimeout(first);
      first = setTimeout(usage, 10_000);
    },
    stop(): void {
      timers.forEach((timer) => clearInterval(timer));
      clearTimeout(first);
    },
  };
}
