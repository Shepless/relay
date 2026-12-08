// Landed provenance and reverts: where each slice landed on `main` is kept on its row, and a revert slice names it.
import { isId, type SliceId } from '@relay-v3/contract';
import { RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import type { Landed } from '../git/merge-queue';

const RELEASED = (milestone: string): string =>
  `EXISTS (SELECT 1 FROM releases AS r WHERE r.milestone_id = ${milestone}.id AND r.released_at IS NOT NULL)`;
/** The slice, and its revert's home: its own milestone until released, then the first unreleased one after it ('' for none). */
const SLICE = `SELECT s.title, s.state, s.landed_from AS landedFrom, s.landed_to AS landedTo, s.landed_paths_json AS paths,
    m.title AS milestoneTitle, CASE WHEN NOT ${RELEASED('m')} THEN m.id ELSE coalesce((SELECT m2.id FROM milestones AS m2
      WHERE m2.position >= m.position AND m2.id <> m.id AND NOT ${RELEASED('m2')} ORDER BY m2.position, m2.id LIMIT 1), '') END AS home
  FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?`;
const NEXT_POSITION = 'SELECT coalesce(max(position), 0) + 1 AS n FROM slices WHERE milestone_id = ?';
const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
const LANDED = 'UPDATE slices SET landed_from = ?, landed_to = ?, landed_paths_json = ?, updated_at = ? WHERE id = ?';

interface Source {
  readonly title: string;
  readonly state: string;
  readonly landedFrom: string | null;
  readonly landedTo: string | null;
  readonly paths: string | null;
  readonly milestoneTitle: string;
  readonly home: string;
}

const newId = (): string => {
  const id = randomUUID();
  if (!isId('slice', id)) throw new Error(`randomUUID gave a non-canonical id ${id}`);
  return id;
};

/** Keeps where a slice landed on main (a landing a restart found already done moved nothing, and keeps the first). */
export function recordLanded(conn: SqlConnection, now: () => number, { sliceId, from, to, paths }: Landed): void {
  if (from === to) return;
  conn.transaction(() => {
    conn.prepare(LANDED).run(from, to, JSON.stringify(paths), now(), sliceId);
    conn.changed('slices', sliceId);
  });
}

/**
 * Adds a revert slice for a finished one, naming the commits and paths it landed; returns the new slice's id. It goes
 * in the slice's milestone, or once that is released in the first unreleased one after it, or a new follow-up one.
 */
export function addRevertSlice(conn: SqlConnection, now: () => number, sliceId: string): SliceId {
  const slice = conn.prepare(SLICE).get(sliceId) as Source | undefined;
  if (!slice) throw new Error(`No slice ${sliceId}`);
  if (slice.state !== 'completed' && slice.state !== 'released') throw new Error(`Slice ${sliceId} is ${slice.state}: only a finished slice can be reverted`);
  const roadmap = new RoadmapStore(conn, now);
  const landed = slice.landedFrom && slice.landedTo
    ? `\n\nIt landed on main as ${slice.landedFrom}..${slice.landedTo}, changing:\n${(JSON.parse(slice.paths ?? '[]') as string[]).map((path) => `- ${path}`).join('\n')}`
    : '';
  // The store writes each in its own transaction: a follow-up milestone left empty by a failed add is reused next time.
  let milestoneId = slice.home;
  if (milestoneId === '') {
    milestoneId = newId();
    const { n } = conn.prepare(NEXT_MILESTONE).get() as { n: number };
    roadmap.addMilestone({ id: milestoneId, title: `Follow-up: ${slice.milestoneTitle}`, position: n });
  }
  const id = newId() as SliceId;
  const { n: position } = conn.prepare(NEXT_POSITION).get(milestoneId) as { n: number };
  roadmap.addSlice({
    id, milestoneId, title: `Revert: ${slice.title}`, position, kind: 'revert',
    specMarkdown: `Revert what slice ${sliceId} ("${slice.title}") changed, leaving everything merged since in place.${landed}`,
  });
  return id;
}
