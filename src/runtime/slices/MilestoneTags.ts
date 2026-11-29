import { SIDE_REQUESTS } from '../../shared/contracts/slices';
import type { StoreCore } from '../store/StoreCore';

/** A milestone whose id is already a short tag ("M1", "m12"): it is shown by its id. */
const SHORT = /^M(\d+)$/i;

/**
 * A milestone's short tag, as every screen shows it: "M1", "M2"…, and "Side" for Side Requests, which is never
 * numbered. Real projects have long ids ("a-pose-character-pipeline-rest-angle-rigging-migration"); the tag is what
 * is read instead. The one rule:
 *
 * - A tag is given once and kept. The first time a milestone is seen it takes the next number after every number
 *   ever given in the project; a project seen for the first time is numbered in its roadmap's order.
 * - It never changes and is never given again: not when milestones are put in another order, one is added before
 *   others, or one is removed (its row stays, so its number stays taken).
 * - A milestone whose id is itself a short tag keeps its id as its tag, and its number is taken.
 */
export class MilestoneTags {
  constructor(private readonly core: StoreCore) {}

  /** The tag of each of a project's milestones, given here in the roadmap's order; those not seen before are given theirs now. */
  of(project: string, ids: string[]): Map<string, string> {
    const read = () => new Map(this.core.all<{ id: string; n: number }>('SELECT milestone_id AS id, n FROM milestone_tags WHERE project = ?', project).map((row) => [row.id, row.n]));
    let known = read();
    const numbered = ids.filter((id) => id !== SIDE_REQUESTS.id);
    if (numbered.some((id) => !known.has(id))) {
      this.core.transaction(() => {
        known = read();
        const fresh = numbered.filter((id) => !known.has(id));
        const put = (id: string, n: number) => {
          this.core.run('INSERT INTO milestone_tags (project, milestone_id, n, created_at) VALUES (?, ?, ?, ?)', project, id, n, this.core.clock.now());
          known.set(id, n);
        };
        // (ids that are tags already take their own numbers first, so no number given here meets one of them)
        for (const id of fresh.filter((candidate) => SHORT.test(candidate))) {
          put(id, Number(SHORT.exec(id)?.[1]));
        }
        for (const id of fresh.filter((candidate) => !SHORT.test(candidate))) {
          put(id, Math.max(0, ...known.values()) + 1);
        }
      });
    }
    return new Map(ids.map((id) => [id, id === SIDE_REQUESTS.id ? SIDE_REQUESTS.tag : SHORT.test(id) ? id : `M${known.get(id)}`]));
  }
}
