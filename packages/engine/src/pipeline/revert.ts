// Landed provenance and reverts: where each slice landed on `main` is kept on its row, and a revert slice names it.
import { isId, readPlan, validatePlan, type SliceId } from '@relay-v3/contract';
import { bumpMilestones, RoadmapStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

/** Whether milestone row `milestone` has been released (derived from its slices, as a train release may ship it): it then takes no more slices. */
export const RELEASED = (milestone: string): string =>
  `(EXISTS (SELECT 1 FROM slices AS rs WHERE rs.milestone_id = ${milestone}.id)
    AND NOT EXISTS (SELECT 1 FROM slices AS rs WHERE rs.milestone_id = ${milestone}.id AND rs.state <> 'released'))`;
/**
 * The slice, and its revert's home: its own milestone until released or archived, then the first live (unarchived,
 * unreleased) one after it through `milestones_active_position` ('' for none).
 */
const SLICE = `SELECT s.title, s.state, s.landed_from AS landedFrom, s.landed_to AS landedTo, s.landed_paths_json AS paths,
    m.title AS milestoneTitle, CASE WHEN m.archived_at IS NULL AND NOT ${RELEASED('m')} THEN m.id ELSE coalesce((SELECT m2.id
      FROM milestones AS m2 WHERE m2.archived_at IS NULL AND m2.position >= m.position AND m2.id <> m.id AND NOT ${RELEASED('m2')}
      ORDER BY m2.position, m2.id LIMIT 1), '') END AS home
  FROM slices AS s JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?`;
const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
const LANDED = 'UPDATE slices SET landed_from = ?, landed_to = ?, landed_paths_json = ?, updated_at = ? WHERE id = ?';
/** The revert slice, last in its milestone, then its plan's checks and tasks (`?2` as JSON), each returning the rows it wrote. */
const ADD = {
  slice: `INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, lanes_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, (SELECT coalesce(max(position), 0) + 1 FROM slices WHERE milestone_id = ?2), 'revert', ?4, ?5, ?6, ?6)`,
  checks: `INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof)
    SELECT ?1, value ->> 'id', key + 1, value ->> 'text', value ->> 'proof' FROM json_each(?2) WHERE true RETURNING id`,
  tasks: 'INSERT INTO slice_checklist (slice_id, position, text) SELECT ?1, key + 1, value FROM json_each(?2) WHERE true RETURNING id',
} as const;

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

/** Where a slice landed: the commits the target branch moved between and the paths that changed. */
export interface LandedRange {
  readonly sliceId: string;
  readonly from: string;
  readonly to: string;
  readonly paths: readonly string[];
}

/** Writes where a slice landed, inside the caller's transaction (which also announces the slice's change). */
export function writeLanded(conn: SqlConnection, at: number, { sliceId, from, to, paths }: LandedRange): void {
  conn.prepare(LANDED).run(from, to, JSON.stringify(paths), at, sliceId);
}

/** Keeps where a slice landed on main (a landing a restart found already done moved nothing, and keeps the first). */
export function recordLanded(conn: SqlConnection, now: () => number, landed: LandedRange): void {
  if (landed.from === landed.to) return;
  conn.transaction(() => {
    writeLanded(conn, now(), landed);
    conn.changed('slices', landed.sliceId);
  });
}

/**
 * Adds a revert slice for a finished one, naming the commits and paths it landed; returns the new slice's id. It goes
 * in the slice's milestone, or once that is released or archived in the first live one after it, or a new follow-up one.
 * Its plan is valid as any saved plan is, and its checks and tasks are written with it, in one transaction.
 */
export function addRevertSlice(conn: SqlConnection, now: () => number, sliceId: string): SliceId {
  const slice = conn.prepare(SLICE).get(sliceId) as Source | undefined;
  if (!slice) throw new Error(`No slice ${sliceId}`);
  if (slice.state !== 'completed' && slice.state !== 'released') throw new Error(`Slice ${sliceId} is ${slice.state}: only a finished slice can be reverted`);
  const paths = JSON.parse(slice.paths ?? '[]') as string[];
  const plan = revertPlan(sliceId, slice, paths);
  const { checkItems, tasks } = readPlan(plan);
  // The follow-up milestone is written apart: one left empty by a failed add is reused next time.
  let milestoneId = slice.home;
  if (milestoneId === '') {
    milestoneId = newId();
    const { n } = conn.prepare(NEXT_MILESTONE).get() as { n: number };
    new RoadmapStore(conn, now).addMilestone({ id: milestoneId, title: `Follow-up: ${slice.milestoneTitle}`, position: n });
  }
  const id = newId() as SliceId;
  conn.transaction(() => {
    conn.prepare(ADD.slice).run(id, milestoneId, `Revert: ${slice.title}`, plan, JSON.stringify(paths), now());
    bumpMilestones(conn, now(), milestoneId);
    for (const [table, sql, parts] of [['acceptance_checks', ADD.checks, checkItems], ['slice_checklist', ADD.tasks, tasks]] as const) {
      for (const row of conn.prepare(sql).all(id, JSON.stringify(parts)) as { id: number }[]) conn.changed(table, row.id);
    }
    conn.changed('slices', id);
    conn.changed('milestones', milestoneId);
  });
  return id;
}

/** A revert slice's plan: what it undoes, why that is simpler, its checks, the paths it touches and its tasks. */
function revertPlan(sliceId: string, slice: Source, paths: readonly string[]): string {
  const range = slice.landedFrom && slice.landedTo ? `${slice.landedFrom}..${slice.landedTo}` : null;
  const plan = [
    `# Revert: ${slice.title}`, '', '## Outcome', '',
    `What slice ${sliceId} ("${slice.title}") changed is undone on main, leaving everything merged since in place.`, '',
    `Simpler because: removes what "${slice.title}" added, through the one revert path.`, '', '## Acceptance', '',
    `- [ ] What "${slice.title}" changed is undone and everything merged since still stands (proof: tests | id: reverted)`,
    '- [ ] The project check passes after the revert (proof: tests | id: check-passes)', '', '## Lanes', '',
    ...(range ? [`It landed on main as ${range}, changing:`] : []),
    ...(paths.length > 0 ? paths.map((path) => `- ${path}`) : [`- The paths slice ${sliceId} changed`]), '', '## Tasks', '',
    `- [ ] Revert ${range ?? `the commits slice ${sliceId} landed`}, keeping the work merged since`,
    '- [ ] Run the project check', '',
  ].join('\n');
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`The revert plan is not valid: ${valid.errors.join(' ')}`);
  return plan;
}
