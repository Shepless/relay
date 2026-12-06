import { tickSliceChecklistItem } from '../roadmap/Roadmap';
import { planFiles } from '../roadmap/PlanFiles';
import { hadLastWord } from '../roadmap/Finished';
import { recordPath } from '../runtime/records';
import { contextOnly } from './views';
import type { PlanHost } from './planTypes';
import { slowTask, storeTaskDeps } from '../runtime/slowTask';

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
      // (only the slices whose record says done are looked at, read in one query: never every slice's record)
      const done = new Map(runtime.core.all<{ specPath: string; runId: string }>("SELECT spec_path AS specPath, run_id AS runId FROM slices WHERE project = ? AND state = 'done' AND run_id IS NOT NULL", root).map((row) => [row.specPath, row.runId]));
      // (the roadmap is read for its ticks and pages alone: no records are needed for those)
      let ticked = false;
      for (const milestone of done.size ? host.load(root, []).roadmap.milestones : []) {
        for (const slice of milestone.slices) {
          const runId = done.get(slice.specPath.replace(/\\/g, '/'));
          if (!milestone.roadmapPath || slice.checked || runId === undefined || (slice.specPath in unticked && unticked[slice.specPath] !== undefined && unticked[slice.specPath] === runId)) {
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
  const settleSoon = () => (settling ??= setTimeout(() => ((settling = undefined), slowTask('plan.settle', settle, storeTaskDeps(runtime.core))), 1500));
  // A slice's record changing may make it done; a chat's turns and sessions matter only while a failure is handed to
  // one (not for how full an agent's memory is: nothing settled here reads it, and it comes many times a turn)
  env.onDispose(runtime.onChange((event) => (event.table === 'slices' || (handed.size > 0 && (event.table === 'turns' || event.table === 'sessions') && !contextOnly(event))) && settleSoon()));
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
