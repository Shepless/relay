// Landed provenance and reverts: where each slice landed on `main` is kept on its row, and a revert slice names it.
import { isId, validatePlan, type SliceId } from '@relay-v3/contract';
import { RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

/** Whether milestone row `milestone` has been released (derived from its slices, as a train release may ship it): it then takes no more slices. */
export const RELEASED = (milestone: string): string =>
  `(EXISTS (SELECT 1 FROM slices AS rs WHERE rs.milestone_id = ${milestone}.id)
    AND NOT EXISTS (SELECT 1 FROM slices AS rs WHERE rs.milestone_id = ${milestone}.id AND rs.state <> 'released'))`;
/**
 * The slice, and its revert's home: its own milestone until released or archived, then the first live (unarchived,
 * unreleased) one after it through `milestones_active_position` ('' for none). A standalone quick task has no home (NULL).
 */
const SLICE = `SELECT s.title, s.state, s.landed_from AS landedFrom, s.landed_to AS landedTo, s.landed_paths_json AS paths,
    m.title AS milestoneTitle, CASE WHEN s.milestone_id IS NULL THEN NULL WHEN m.archived_at IS NULL AND NOT ${RELEASED('m')} THEN m.id ELSE coalesce((SELECT m2.id
      FROM milestones AS m2 WHERE m2.archived_at IS NULL AND m2.position >= m.position AND m2.id <> m.id AND NOT ${RELEASED('m2')}
      ORDER BY m2.position, m2.id LIMIT 1), '') END AS home
  FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?`;
const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
interface Source {
  readonly title: string;
  readonly state: string;
  readonly landedFrom: string | null;
  readonly landedTo: string | null;
  readonly paths: string | null;
  readonly milestoneTitle: string | null;
  readonly home: string | null;
}

const newId = (): string => {
  const id = randomUUID();
  if (!isId('slice', id)) throw new Error(`randomUUID gave a non-canonical id ${id}`);
  return id;
};

/**
 * Adds a revert slice for a finished one, naming the commits and paths it landed; returns the new slice's id. It goes
 * in the slice's milestone, or once that is released or archived in the first live one after it, or a new follow-up one.
 * Its plan is valid as any saved plan is, and its checks and tasks are written with it, in one transaction.
 * A standalone quick task's revert is another quick task: the plan is its intent, with no checks or tasks of its own.
 */
export function addRevertSlice(conn: SqlConnection, now: () => number, sliceId: string): SliceId {
  const slice = conn.prepare(SLICE).get(sliceId) as Source | undefined;
  if (!slice) throw new Error(`No slice ${sliceId}`);
  if (slice.state !== 'completed' && slice.state !== 'released') throw new Error(`Slice ${sliceId} is ${slice.state}: only a finished slice can be reverted`);
  const paths = JSON.parse(slice.paths ?? '[]') as string[];
  const plan = revertPlan(sliceId, slice, paths);
  const roadmap = new RoadmapStore(conn, now);
  const id = newId() as SliceId;
  const title = `Revert: ${slice.title}`;
  if (slice.home === null) {
    roadmap.createQuickTask({ id, title, intent: plan, kind: 'revert', lanes: paths });
    return id;
  }
  // The follow-up milestone is written apart: one left empty by a failed add is reused next time.
  let milestoneId = slice.home;
  if (milestoneId === '') {
    milestoneId = newId();
    const { n } = conn.prepare(NEXT_MILESTONE).get() as { n: number };
    roadmap.addMilestone({ id: milestoneId, title: `Follow-up: ${slice.milestoneTitle}`, position: n });
  }
  roadmap.addPlannedSlices(milestoneId, [{ id, title, plan, kind: 'revert', workflow: null, lanes: paths }]);
  return id;
}

/** A revert slice's plan: what it undoes, why that is simpler, its checks, the paths it touches and its tasks. */
function revertPlan(sliceId: string, slice: Source, paths: readonly string[]): string {
  const range = slice.landedFrom && slice.landedTo ? `${slice.landedFrom}..${slice.landedTo}` : null;
  const plan = [
    `# Revert: ${slice.title}`, '', '## Outcome', '',
    `The changes made by "${slice.title}" are taken back out, and everything added since then stays as it is.`, '',
    `Simpler because: it removes what "${slice.title}" added, using Relay's one way of undoing work.`, '', '## Acceptance', '',
    `- [ ] The changes from "${slice.title}" are gone and everything added since still works (proof: tests | id: reverted)`,
    '- [ ] The project\'s automatic checks still pass afterwards (proof: tests | id: check-passes)', '', '## Lanes', '',
    ...(range ? [`It landed on main as ${range}, changing:`] : []),
    ...(paths.length > 0 ? paths.map((path) => `- ${path}`) : ['- The paths the original slice changed']), '', '## Tasks', '',
    `- [ ] Revert ${range ?? 'the commits it landed'} (slice ${sliceId}), keeping the work merged since`,
    '- [ ] Run the project check', '',
  ].join('\n');
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`The revert plan is not valid: ${valid.errors.join(' ')}`);
  return plan;
}
