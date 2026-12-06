import { tickSliceChecklistItem } from '../roadmap/Roadmap';
import { planFiles } from '../roadmap/PlanFiles';
import { hadLastWord } from '../roadmap/Finished';
import { recordPath } from '../runtime/records';
import { contextOnly } from './views';
import type { PlanHost } from './planTypes';

/**
 * Settling what has finished (a merged slice ticked in its milestone's list, a failure handed to the agent in charge
 * tried again): the plan service's helpers for it. Starts settling once, soon, when it is made.
 */
export function planSettle(host: PlanHost) {
  const { env, runtime } = host;
  const UNTICKED = 'relay.plan.unticked';
  let unticked: Record<string, string | undefined> = env.state.get<Record<string, string | undefined>>(UNTICKED) ?? {};
  const settle = (): void => {
    const root = host.rootOf();
    if (!root) {
      return;
    }
    // A slice that is merged (its record says done: the one rule) is ticked in its milestone's list, so the plan's
    // pages say what the screens say; on the new core too, where nothing writes a job report (the setting can leave
    // the ticks to the user). One the owner unticked is not ticked again until a newer build of it is merged
    if (env.settings.tickWhenDone()) {
      const { roadmap } = host.load(root);
      let ticked = false;
      for (const milestone of roadmap.milestones) {
        for (const slice of milestone.slices) {
          const record = runtime.sliceRecords.get(root, slice.specPath);
          if (!milestone.roadmapPath || slice.checked || record?.state !== 'done' || (slice.specPath in unticked && unticked[slice.specPath] !== undefined && unticked[slice.specPath] === (record.runId ?? ''))) {
            continue;
          }
          ticked = tickSliceChecklistItem(recordPath(root, milestone.roadmapPath), slice.specFile, true, planFiles(root)).changed || ticked;
        }
      }
      if (ticked) {
        host.changed();
      }
    }
    // A failure the owner handed to the agent in charge: once that chat has finished with it, it is tried again, once
    for (const [key, fix] of [...handed]) {
      if (!runtime.chatBusy(fix.sessionId) && hadLastWord(runtime.journal.listTurns(fix.sessionId).at(-1), fix.at)) {
        handed.delete(key);
        void fix.again();
      }
    }
    // (approved work is merged by the engine itself, the moment it is approved: see SliceRecords. Nothing here starts it.)
  };
  /** Failures handed to the agent in charge ("Fix it with Lead"): the chat that has each, since when, and how it is tried again. */
  const handed = new Map<string, { sessionId: string; at: number; again(): Promise<unknown> }>();
  let settling: NodeJS.Timeout | undefined;
  const settleSoon = () => (settling ??= setTimeout(() => ((settling = undefined), settle()), 1500));
  // (not for how full an agent's memory is: nothing settled here reads it, and it comes many times a turn)
  env.onDispose(runtime.onChange((event) => (event.table === 'runs' || event.table === 'loops' || event.table === 'turns' || event.table === 'sessions') && !contextOnly(event) && settleSoon()));
  // (stopped with the plan: nothing it scheduled runs after the store has closed)
  env.onDispose(() => clearTimeout(settling));
  settleSoon();
  return {
    handed,
    settleSoon,
    get unticked() {
      return unticked;
    },
    setUnticked(next: Record<string, string | undefined>): void {
      unticked = next;
      env.state.set(UNTICKED, unticked);
    },
  };
}
