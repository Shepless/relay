/** How often the AI tools' usage is read without being asked. */
export const USAGE_EVERY_MS = 5 * 60_000;
/**
 * Coming back to the window, a usage reading older than this is made again at once; opening a place that shows the
 * models, a models reading older than this is made again.
 */
export const STALE_MS = 15 * 60_000;

/**
 * When the AI tools' usage and models are read without being asked (docs/plans/performance.md, item 2). The one
 * rule: usage on its timer, by the project that reads for all (A.12), and only while someone is there to see it or
 * something is at work; when the owner comes back to the window, usage older than fifteen minutes is read at once.
 * Models are never read on a timer: reading them starts each AI tool (two agents every fifteen minutes, all night,
 * before the owner's morning, 2026-11-30). They are read when a place that shows them is opened (Subscriptions, the
 * Agents page, a chat's picker: `modelsWanted`, which the window asks for by name, never by watching a view the
 * project page always watches) and the last reading is over fifteen minutes old, and when a tool is added or moved to
 * another version (`subscriptions.ts`). How old the last reading is is one fact for the app: the newest reading of
 * what the tools offer, this project's own or one another project shared (`modelsReadAt`, `Runtime.offeredAt`), so a
 * project switch or a start does not start every tool again in each project.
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
  /** When the newest reading of what the tools offer was made, here or in another project (`Runtime.offeredAt`). */
  modelsReadAt?(): number;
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
  const timers = [setInterval(usageTick, USAGE_EVERY_MS)];
  let first: ReturnType<typeof setTimeout> | undefined;
  return {
    usageTick,
    /** A place that shows the models was opened: read again when the last reading is over fifteen minutes old. */
    modelsWanted(): void {
      // (asked for by the owner, in this project: read here, whichever project reads usage for all. A reading tried
      // here counts too, so one that fails is not tried again at every opening)
      if (now() - Math.max(modelsAt, deps.modelsReadAt?.() ?? -Infinity) >= STALE_MS) {
        models();
      }
    },
    /** The main process says whether the window is showing or any project is at work. */
    attend(on: boolean): void {
      const was = attended;
      attended = on;
      if (on && !was && deps.reader()) {
        if (now() - usageAt >= STALE_MS) {
          usage();
        }
      }
    },
    /** This project was just made the one that reads for all: the usage a moment later (the models when asked for). */
    madeReader(): void {
      clearTimeout(first);
      first = setTimeout(usage, 10_000);
    },
    stop(): void {
      timers.forEach((timer) => clearInterval(timer));
      clearTimeout(first);
    },
  };
}
