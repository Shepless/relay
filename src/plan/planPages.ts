import * as path from 'node:path';
import { planStatusText } from '../shared/planStatus';
import type { MoveResult } from './PlanStore';
import { findSlice, slicePlanFormat, tickSliceChecklistItem } from '../roadmap/Roadmap';
import { planFiles } from '../roadmap/PlanFiles';
import { recordPath, recordsRoot } from '../runtime/records';
import type { PlanHost } from './planTypes';

/** The plan's pages (ticking a slice, opening and reading a page, the plan in Relay's store, the roadmap as agents read it): the plan service's methods for them. */
export function pagesActs(host: PlanHost) {
  const { env, runtime } = host;
  return {
    /** Ticks a slice off (or back on) in its milestone's list, from the user's click. (Relay ticks a slice whose work is in the project by itself, `tickWhenDone`.) */
    tick(specPath: string, checked: boolean): string | null {
      const root = host.rootOf();
      const found = root ? findSlice(host.load(root).roadmap, specPath) : undefined;
      if (!root || !found?.milestone.roadmapPath) {
        return 'That slice is not in a milestone\'s list.';
      }
      // (on the new core a tick says a slice is merged, and only Relay's merge writes it: one is never ticked by hand)
      if (checked && runtime.newCore.on(root)) {
        return 'A slice is done when Relay merges it. Build it instead.';
      }
      // (unticked by the user: not ticked again by itself until a newer build of it is merged)
      host.setUnticked({ ...host.unticked, [found.slice.specPath]: checked ? undefined : (runtime.sliceRecords.get(root, found.slice.specPath)?.runId ?? '') });
      const result = tickSliceChecklistItem(recordPath(root, found.milestone.roadmapPath), found.slice.specFile, checked, planFiles(root));
      host.changed();
      return result.ok ? null : (result.error ?? 'It could not be ticked.');
    },
    /** Opens a roadmap file, a spec or a job report: only ever one inside the project's `.relay/`. */
    async open(relative: string): Promise<void> {
      const root = host.rootOf();
      const file = root ? recordPath(root, relative) : undefined;
      if (root && file && file.startsWith(path.resolve(recordsRoot(root)) + path.sep)) {
        await env.openToRead(file);
      }
    },
    /** A spec's text, to be read where it is agreed (only a file inside the project's .relay folder). */
    spec(relative: string): string | null {
      const root = host.rootOf();
      const file = root ? recordPath(root, relative) : undefined;
      if (!root || !file || !file.startsWith(path.resolve(recordsRoot(root)) + path.sep)) {
        return null;
      }
      try {
        // (the front matter Relay keeps, such as its agreed-hash, is not part of what is read; a plan in Relay's store is read from there)
        return planFiles(root as string).read(file).replace(/^---\n[\s\S]*?\n---\n/, '');
      } catch {
        return null;
      }
    },
    /**
     * The plan in Relay's store (docs/plans/relay-core.md, rule 2). `movePlan`: brought over by itself when the new
     * core is on for the project (asked at start, and when the new core is turned on), once; a project on the old
     * core keeps its files. `checkPlanPages`: the pages
     * written again from the store where somebody changed one by hand.
     */
    movePlan(): MoveResult | undefined {
      const root = host.rootOf();
      const moved = root && runtime.newCore.on(root) ? host.store.moveByItself(root) : undefined;
      if (moved) {
        host.changed();
      }
      return moved;
    },
    checkPlanPages(): void {
      const root = host.rootOf();
      if (root && host.store.moved(root)) {
        host.store.writePages(root);
      }
    },
    /** Whether this project's plan is in Relay's store. */
    /**
     * The roadmap as agents are told it (`roadmap_status`, and a fresh start's project state): written from the plan
     * the screens are drawn from, so it says of every slice what the Board and `roadmap_item` say.
     */
    statusText(): string {
      const root = host.rootOf();
      if (!root) {
        return 'This project has no roadmap.';
      }
      return `${planStatusText(host.calls.get(), host.store.moved(root))}\n\n${slicePlanFormat(root)}`;
    },
    planInStore(): boolean {
      const root = host.rootOf();
      return !!root && host.store.moved(root);
    },
  };
}
