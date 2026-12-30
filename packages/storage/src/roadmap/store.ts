import type { SQLInputValue } from 'node:sqlite';
import { ATTACHMENT_NOTE_MAX_CHARS, recordKindOf } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { insertPlanned, refuseQuickDeps, rewritePlanned, writeDeps, type PlannedSlice } from './plan-write';

/** The roadmap tables that carry a revision: a milestone, and a slice with every part it owns. */
type Revised = 'milestones' | 'slices';

/** An edit made against a revision that is no longer the stored one; nothing was written. `actual` is null when the row is gone. */
export class RevisionConflict extends Error {
  override readonly name = 'RevisionConflict';

  constructor(
    readonly table: Revised,
    readonly id: string,
    readonly expected: number,
    readonly actual: number | null,
  ) {
    super(actual === null ? `${table} ${id} no longer exists` : `${table} ${id} is at revision ${actual}, not ${expected}`);
  }
}

export interface NewMilestone {
  readonly id: string;
  readonly title: string;
  readonly position: number;
  readonly code?: string;
  readonly goal?: string;
}

interface MilestonePatch {
  readonly title?: string;
  readonly goal?: string;
  readonly position?: number;
}

interface NewSlice {
  readonly id: string;
  readonly milestoneId: string;
  readonly title: string;
  readonly position: number;
  readonly kind?: string;
  readonly specMarkdown?: string;
  readonly lanes?: readonly string[];
}

type SlicePatch = Partial<Omit<NewSlice, 'id'>>;

/** A standalone task: a slice in no milestone, keeping its intent as plain text with no plan parts. */
interface NewQuickTask {
  readonly id: string;
  readonly title: string;
  readonly intent: string;
  readonly kind?: string;
  readonly workflow?: string;
  readonly lanes?: readonly string[];
}

interface ChecklistPatch {
  readonly text?: string;
  readonly position?: number;
  readonly done?: boolean;
}

interface NewCheck {
  readonly key: string;
  readonly text: string;
  readonly position: number;
  readonly proof?: string;
}

interface CheckPatch {
  readonly text?: string;
  readonly position?: number;
  readonly proof?: string;
  readonly met?: boolean;
}

/** Where a slice landed: the commits the target branch moved between and the paths that changed. */
export interface LandedRange {
  readonly sliceId: string;
  readonly from: string;
  readonly to: string;
  readonly paths: readonly string[];
}

type Assignment = readonly [column: string, value: SQLInputValue];

const MILESTONE_COLUMNS: Record<keyof MilestonePatch, string> = { title: 'title', goal: 'goal', position: 'position' };
const SLICE_COLUMNS: Record<keyof SlicePatch, string> = {
  milestoneId: 'milestone_id',
  title: 'title',
  position: 'position',
  kind: 'slice_kind',
  specMarkdown: 'spec_markdown',
  lanes: 'lanes_json',
};
const CHECKLIST_COLUMNS: Record<keyof ChecklistPatch, string> = { text: 'text', position: 'position', done: 'done' };
const CHECK_COLUMNS: Record<keyof CheckPatch, string> = { text: 'text', position: 'position', proof: 'proof', met: 'met' };

/** Slice fields a milestone's index shows: changing one re-announces the milestone, so its index is exported again. */
const INDEXED_SLICE_FIELDS: readonly (keyof SlicePatch)[] = ['milestoneId', 'title', 'position'];

const toSql = (value: string | number | boolean | readonly string[]): SQLInputValue =>
  typeof value === 'boolean' ? Number(value) : typeof value === 'object' ? JSON.stringify(value) : value;

/** The column assignments of the fields `patch` sets, in `columns`' order. */
function assignments<P extends object>(patch: P, columns: Record<keyof P, string>): Assignment[] {
  const set: Assignment[] = [];
  for (const key of Object.keys(columns) as (keyof P)[]) {
    const value = patch[key] as string | number | boolean | readonly string[] | undefined;
    if (value !== undefined) set.push([columns[key], toSql(value)]);
  }
  return set;
}

const setSql = (set: readonly Assignment[]): string => set.map(([column]) => `${column} = ?, `).join('');

const MILESTONE_RELEASES = 'SELECT title, (SELECT count(*) FROM releases WHERE milestone_id = ?1) AS releases FROM milestones WHERE id = ?1';
/** A milestone's slices in roadmap order, each `kept` when it is past planned or has run. */
const MILESTONE_SLICES = `SELECT s.id, s.title, (s.state <> 'planned' OR EXISTS (SELECT 1 FROM runs WHERE slice_id = s.id)) AS kept
  FROM slices AS s WHERE s.milestone_id = ? ORDER BY s.position, s.id`;
/** Advances the revision of each slice a delete is about to take a dependency from (`?1` is the time); run before the delete. */
const bumpDependents = (ids: string): string =>
  `UPDATE slices SET revision = revision + 1, updated_at = ?1 WHERE id IN (${ids}) RETURNING id`;
/** Slices depending on slice `?2`. */
const BUMP_DEPENDENTS = bumpDependents('SELECT slice_id FROM slice_dependencies WHERE depends_on_id = ?2');
/** Slices of other milestones depending on one of milestone `?2`'s. */
const BUMP_OUTSIDE_DEPENDENTS = bumpDependents(`SELECT d.slice_id FROM slices AS s JOIN slice_dependencies AS d ON d.depends_on_id = s.id
  JOIN slices AS dependent ON dependent.id = d.slice_id WHERE s.milestone_id = ?2 AND dependent.milestone_id <> ?2`);
/** Advances the revision of milestones `?2` and `?3` (the same id twice for one). */
const BUMP_MEMBERSHIP = 'UPDATE milestones SET revision = revision + 1, updated_at = ?1 WHERE id IN (?2, ?3)';

const NEXT_MILESTONE = 'SELECT coalesce(max(position), 0) + 1 AS n FROM milestones';
/** Read through the code's unique index. */
const NEXT_CODE = "SELECT coalesce(max(CAST(substr(code, 2) AS INTEGER)), 0) + 1 AS n FROM milestones WHERE code GLOB 'M[0-9]*'";
const SET_LANDED = 'UPDATE slices SET landed_from = ?, landed_to = ?, landed_paths_json = ?, updated_at = ? WHERE id = ?';
const SLICE_PLACE = 'SELECT milestone_id AS milestoneId, position FROM slices WHERE id = ?';
const LAST_POSITION = 'SELECT coalesce(max(position), 0) AS n FROM slices WHERE milestone_id = ?';
/** Makes room after `position` in a milestone: one statement, whatever its size. */
const SHIFT = 'UPDATE slices SET position = position + 1, updated_at = ? WHERE milestone_id = ? AND position > ? AND id <> ? RETURNING id';
// A standalone task is left to `promoteQuickTask`: a move never gives one a milestone.
const MOVE = 'UPDATE slices SET milestone_id = ?, position = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND milestone_id IS NOT NULL';
/** What decides whether a standalone task may join a milestone: no release pins it and no run of it is still open. */
const PROMOTABLE = `SELECT title, state, revision, milestone_id AS milestoneId, release_id AS releaseId,
  EXISTS (SELECT 1 FROM runs WHERE slice_id = slices.id AND ended_at IS NULL) AS running FROM slices WHERE id = ?`;

/** Writes where a slice landed, inside the caller's transaction (which also announces the slice's change). */
export function writeLanded(conn: Pick<SqlConnection, 'prepare'>, at: number, { sliceId, from, to, paths }: LandedRange): void {
  conn.prepare(SET_LANDED).run(from, to, JSON.stringify(paths), at, sliceId);
}

/**
 * Advances the revision of each milestone a slice joined or left, so an edit made against its earlier slices conflicts.
 * Every write of a slice's membership calls it inside its own transaction, and announces the milestone itself.
 */
function bumpMilestones(conn: Pick<SqlConnection, 'prepare'>, at: number, joined: string, left: string = joined): void {
  conn.prepare(BUMP_MEMBERSHIP).run(at, joined, left);
}

/** What makes a release open: it has not shipped, whatever its state (`pending` included). The partial index `releases_open` is on this. */
export const OPEN_RELEASE = 'released_at IS NULL';
/** What keeps milestone `?1` from being archived: its queued or active slices, and its releases not yet shipped (its own, or a train release that pinned its slices). */
const MILESTONE_IN_FLIGHT = `SELECT title,
  (SELECT count(*) FROM slices WHERE milestone_id = ?1 AND state IN ('queued', 'active')) AS slices,
  (SELECT count(*) FROM releases WHERE ${OPEN_RELEASE} AND id IN
    (SELECT id FROM releases WHERE milestone_id = ?1 UNION SELECT release_id FROM slices WHERE milestone_id = ?1 AND release_id IS NOT NULL)) AS releases
  FROM milestones WHERE id = ?1`;
/** Whether slice `?1` is archived, and what keeps it from being archived: it is queued or running, or pinned to a release not yet shipped. */
const SLICE_IN_FLIGHT = `SELECT s.title, s.state, s.revision, (s.archived_at IS NOT NULL) AS archived, (r.id IS NOT NULL) AS open_release FROM slices AS s
  LEFT JOIN releases AS r ON r.id = s.release_id AND r.${OPEN_RELEASE} WHERE s.id = ?1`;
type SliceInFlight = { title: string; state: string; revision: number; archived: number; open_release: number };
/** Throws, saying why, when the slice is queued or active or pinned to a release not yet shipped. */
function assertArchivable({ title, state, open_release }: SliceInFlight): void {
  if (state !== 'queued' && state !== 'active' && open_release !== 1) return;
  throw new Error(`Slice "${title}" is ${open_release === 1 ? 'in an open release' : state}: only a planned, completed or released slice outside an open release can be archived`);
}
/** The slices that depend on slice `?1` or that it depends on, so archiving it leaves none waiting on it. */
const SLICE_NEIGHBOURS = 'SELECT slice_id AS id FROM slice_dependencies WHERE depends_on_id = ?1 UNION SELECT depends_on_id FROM slice_dependencies WHERE slice_id = ?1';
/** The attachments column naming each owner. */
const OWNER_COLUMN: Record<Revised, string> = { milestones: 'milestone_id', slices: 'slice_id' };
/** The decisions and investigations a milestone's removal takes by cascade. */
const MILESTONE_RECORDS = `SELECT 'decisions' AS tableName, id FROM decisions WHERE milestone_id = ?1
  UNION ALL SELECT 'investigations', id FROM investigations WHERE milestone_id = ?1`;

/**
 * Row-level writes to the roadmap tables: each edit touches only its own rows, in one `BEGIN IMMEDIATE` transaction,
 * and never deletes and rewrites a table. Milestones and slices carry a revision: every edit names the revision it
 * was made against and fails with {@link RevisionConflict} if it is stale. A slice owns its dependencies, task list
 * and acceptance checks, and a milestone or slice its record attachments, so editing one of them advances its owner's
 * revision too. A slice joining or leaving a milestone advances that milestone's revision ({@link bumpMilestones}).
 *
 * Each commit announces `('slices', id)` for a slice it changed and `('milestones', id)` for a milestone whose row
 * or index (slice membership, titles, order) changed; part tables announce their own integer ids beside the slice.
 */
export class RoadmapStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number = Date.now,
  ) {}

  /** Where a new milestone goes: after the last one, with the next `M<n>` code (one past the highest in use). */
  nextMilestone(): { code: string; position: number } {
    const { n } = this.conn.prepare(NEXT_CODE).get() as { n: number };
    return { code: `M${n}`, position: (this.conn.prepare(NEXT_MILESTONE).get() as { n: number }).n };
  }

  addMilestone(milestone: NewMilestone): void {
    this.conn.transaction(() => {
      this.insertMilestone(milestone);
      this.conn.changed('milestones', milestone.id);
    });
  }

  /** Returns the milestone's new revision. */
  updateMilestone(id: string, revision: number, patch: MilestonePatch): number {
    return this.conn.transaction(() => {
      const next = this.bump('milestones', id, revision, assignments(patch, MILESTONE_COLUMNS)).revision;
      this.conn.changed('milestones', id);
      return next;
    });
  }

  /**
   * Archives milestone `id` (sets `archived_at`), or brings it back when `archived` is false; returns its new revision.
   * Archiving is refused, saying why, while work of the milestone is in flight: a queued or active slice, or a release
   * still open. Bringing a milestone back is never refused.
   */
  archiveMilestone(id: string, revision: number, archived: boolean): number {
    return this.conn.transaction(() => {
      if (archived) {
        const busy = this.conn.prepare(MILESTONE_IN_FLIGHT).get(id) as { title: string; slices: number; releases: number } | undefined;
        if (busy && (busy.slices > 0 || busy.releases > 0)) {
          throw new Error(`Milestone "${busy.title}" has ${busy.slices} queued or active slices and ${busy.releases} open releases: only a milestone with no work in flight can be archived`);
        }
      }
      const next = this.bump('milestones', id, revision, [['archived_at', archived ? this.now() : null]]).revision;
      this.conn.changed('milestones', id);
      return next;
    });
  }

  /**
   * Archives slice `id` (a milestone's, or a standalone quick task: sets `archived_at`), or brings it back when `archived`
   * is false; returns its new revision (the same one, changing nothing, when it already is as asked). Its runs and costs stay. Archiving is refused, saying why, while the slice is queued
   * or active or pinned to a release not yet shipped. It also drops the dependencies on and of it, so no sibling waits on
   * an archived slice (bringing it back does not restore them), and re-announces the slices and milestone that changed.
   */
  archiveSlice(id: string, revision: number, archived: boolean): number {
    return this.conn.transaction(() => {
      const at = this.now();
      let neighbours: { id: string }[] = [];
      const busy = this.conn.prepare(SLICE_IN_FLIGHT).get(id) as SliceInFlight | undefined;
      // Already as asked: nothing changes, so its archive time and place in the archived list stay.
      if (busy && busy.revision === revision && (busy.archived === 1) === archived) return revision;
      if (archived) {
        if (busy) assertArchivable(busy);
        neighbours = this.conn.prepare(SLICE_NEIGHBOURS).all(id) as { id: string }[];
      }
      const { revision: next, milestoneId } = this.bump('slices', id, revision, [['archived_at', archived ? at : null]]);
      if (neighbours.length > 0) {
        this.conn.prepare('DELETE FROM slice_dependencies WHERE slice_id = ?1 OR depends_on_id = ?1').run(id);
        this.conn.prepare(bumpDependents(`SELECT value FROM json_each(?2)`)).all(at, JSON.stringify(neighbours.map((slice) => slice.id)));
      }
      if (milestoneId !== null) bumpMilestones(this.conn, at, milestoneId);
      this.conn.changed('slices', id);
      for (const slice of neighbours) this.conn.changed('slices', slice.id);
      this.announceMilestone(milestoneId);
      return next;
    });
  }

  /**
   * The slices milestone `id` would take with it when removed: all of them, as each must still be planned and never
   * run (a run restricts its slice's delete). Throws, saying why, when one is not, or when the milestone has a release.
   */
  removableSlices(id: string): { id: string; title: string }[] {
    const milestone = this.conn.prepare(MILESTONE_RELEASES).get(id) as { title: string; releases: number } | undefined;
    if (!milestone) throw new Error(`No milestone ${id}`);
    const slices = this.conn.prepare(MILESTONE_SLICES).all(id) as { id: string; title: string; kept: number }[];
    const kept = slices.filter((slice) => slice.kept === 1).length;
    if (kept > 0 || milestone.releases > 0) {
      throw new Error(`Milestone "${milestone.title}" has ${kept} slices past planned or run and ${milestone.releases} releases: only a milestone whose slices are all planned and never run can be removed`);
    }
    return slices.map(({ id: sliceId, title }) => ({ id: sliceId, title }));
  }

  /**
   * Removes milestone `id` with its slices, all planned and never run ({@link removableSlices}, checked inside the same
   * transaction); its decisions and investigations go by cascade, as do other milestones' slices' dependencies on its
   * slices. Each row that went or changed is announced. Returns the slices removed.
   */
  removeMilestone(id: string, revision: number): { id: string; title: string }[] {
    return this.conn.transaction(() => {
      const slices = this.removableSlices(id);
      const dependents = this.conn.prepare(BUMP_OUTSIDE_DEPENDENTS).all(this.now(), id) as { id: string }[];
      const records = this.conn.prepare(MILESTONE_RECORDS).all(id) as { tableName: string; id: string }[];
      this.conn.prepare('DELETE FROM slices WHERE milestone_id = ?').run(id);
      this.remove('milestones', id, revision);
      for (const slice of [...slices, ...dependents]) this.conn.changed('slices', slice.id);
      for (const record of records) this.conn.changed(record.tableName, record.id);
      this.conn.changed('milestones', id);
      return slices;
    });
  }

  addSlice(slice: NewSlice): void {
    const { id, milestoneId, title, position, kind, specMarkdown, lanes } = slice;
    this.conn.transaction(() => {
      const now = this.now();
      this.conn
        .prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, lanes_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, milestoneId, title, position, kind ?? 'feature', specMarkdown ?? '', JSON.stringify(lanes ?? []), now, now);
      bumpMilestones(this.conn, now, milestoneId);
      this.conn.changed('slices', id);
      this.conn.changed('milestones', milestoneId);
    });
  }

  /** Adds a planned standalone task, in no milestone and so in no sibling order. `then` runs after it in the same transaction. */
  createQuickTask(task: NewQuickTask, then?: () => void): void {
    const { id, title, intent, kind, workflow, lanes } = task;
    this.conn.transaction(() => {
      const now = this.now();
      this.conn
        .prepare(`INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, workflow_slug, lanes_json, created_at, updated_at)
          VALUES (?, NULL, ?, 0, ?, ?, ?, ?, ?, ?)`)
        .run(id, title, kind ?? 'bugfix', intent, workflow ?? 'quick', JSON.stringify(lanes ?? []), now, now);
      this.conn.changed('slices', id);
      then?.();
    });
  }

  /**
   * Creates `milestone` and moves standalone task `id` into it as its first slice, both or neither; returns the slice's
   * new revision. The slice keeps its id, so its attachments and run history go with it, and drops its quick workflow.
   * Only a planned task that no release pins and no run is working on may be promoted. `then` runs in the same transaction.
   */
  promoteQuickTask(id: string, revision: number, milestone: NewMilestone, then?: () => void): number {
    return this.conn.transaction(() => {
      const task = this.conn.prepare(PROMOTABLE).get(id) as
        | { title: string; state: string; revision: number; milestoneId: string | null; releaseId: string | null; running: number }
        | undefined;
      // A stale or missing row is left to `bump`, which names the conflict.
      if (task?.revision === revision) {
        if (task.milestoneId !== null) throw new Error(`Slice "${task.title}" is already in a milestone`);
        if (task.state !== 'planned' || task.releaseId !== null || task.running === 1) {
          throw new Error(`Quick task "${task.title}" can be promoted only while planned, unreleased and not running`);
        }
      }
      this.insertMilestone(milestone);
      const next = this.bump('slices', id, revision, [['milestone_id', milestone.id], ['position', 1], ['workflow_slug', null]]).revision;
      bumpMilestones(this.conn, this.now(), milestone.id);
      this.conn.changed('slices', id);
      this.conn.changed('milestones', milestone.id);
      then?.();
      return next;
    });
  }

  /**
   * Adds planned slices to milestone `milestoneId`, last and in the order given, all or none; returns each one's workflow
   * slug. `guard` runs first, inside the transaction. Deps are written once every slice exists, so they may point forward.
   */
  addPlannedSlices(milestoneId: string, slices: readonly (PlannedSlice & { readonly lanes?: readonly string[] })[], guard?: () => void): string[] {
    return this.conn.transaction(() => {
      guard?.();
      return this.writePlanned(milestoneId, slices);
    });
  }

  /**
   * Creates `milestone` and plans `slices` in it, all or none. `inTx` runs first in the same transaction, once the milestone
   * exists: it throws to refuse, or writes what must stand or fall with the plan (a work link).
   */
  addMilestonePlan(milestone: NewMilestone, slices: readonly (PlannedSlice & { readonly lanes?: readonly string[] })[], inTx?: () => void): string[] {
    return this.conn.transaction(() => {
      this.insertMilestone(milestone);
      inTx?.();
      return this.writePlanned(milestone.id, slices);
    });
  }

  private writePlanned(milestoneId: string, slices: readonly (PlannedSlice & { readonly lanes?: readonly string[] })[]): string[] {
    const now = this.now();
    const slugs = slices.map((slice) => {
      const slug = insertPlanned(this.conn, now, milestoneId, slice);
      this.conn.changed('slices', slice.id);
      return slug;
    });
    for (const slice of slices) writeDeps(this.conn, slice);
    bumpMilestones(this.conn, now, milestoneId);
    this.conn.changed('milestones', milestoneId);
    return slugs;
  }

  /**
   * Saves a stored slice's plan, with its checks, tasks and deps. `guard` runs first, inside the transaction: it throws
   * when the slice may not change, and returns the milestone it belongs to (null: a standalone task). `revision` is the one the plan was opened
   * at: the save fails with {@link RevisionConflict} if the slice has changed since.
   */
  replan<M extends string | null>(slice: PlannedSlice, guard: () => M, revision: number): { milestoneId: M; slug: string } {
    return this.conn.transaction(() => {
      const milestoneId = guard();
      // Only a stale `revision` matches no row: `guard` has already found the slice.
      const slug = rewritePlanned(this.conn, this.now(), slice, revision) ?? this.conflict('slices', slice.id, revision);
      writeDeps(this.conn, slice);
      this.conn.changed('slices', slice.id);
      this.announceMilestone(milestoneId);
      return { milestoneId, slug };
    });
  }

  /**
   * Moves a slice into milestone `to`, after slice `afterId` or last; returns its new position. `guard` runs first,
   * inside the transaction: it throws when the slice may not move, and returns the milestone it leaves.
   */
  moveSlice(id: string, to: string, afterId: string | undefined, guard: () => string): number {
    return this.conn.transaction(() => {
      const left = guard();
      const anchor = afterId === undefined ? undefined : this.conn.prepare(SLICE_PLACE).get(afterId) as { milestoneId: string; position: number } | undefined;
      if (afterId !== undefined && anchor?.milestoneId !== to) throw new Error(`Slice ${afterId} is not in milestone ${to}`);
      const position = anchor === undefined ? (this.conn.prepare(LAST_POSITION).get(to) as { n: number }).n + 1 : anchor.position + 1;
      const at = this.now();
      if (anchor !== undefined) {
        for (const shifted of this.conn.prepare(SHIFT).all(at, to, anchor.position, id) as { id: string }[]) this.conn.changed('slices', shifted.id);
      }
      if (Number(this.conn.prepare(MOVE).run(to, position, at, id).changes) === 0) {
        throw new Error(`Slice ${id} cannot be moved: it is missing, or a standalone quick task, which is promoted instead`);
      }
      if (left !== to) bumpMilestones(this.conn, at, to, left);
      this.conn.changed('slices', id);
      for (const milestoneId of new Set([left, to])) this.conn.changed('milestones', milestoneId);
      return position;
    });
  }

  /** Keeps where a slice landed on main (a landing a restart found already done moved nothing, and keeps the first). */
  recordLanded(landed: LandedRange): void {
    if (landed.from === landed.to) return;
    this.conn.transaction(() => {
      writeLanded(this.conn, this.now(), landed);
      this.conn.changed('slices', landed.sliceId);
    });
  }

  /** Returns the slice's new revision. Moving a slice re-announces both milestones it left and joined. */
  updateSlice(id: string, revision: number, patch: SlicePatch): number {
    return this.conn.transaction(() => {
      const left = patch.milestoneId === undefined ? undefined : this.milestoneOf(id);
      if (left === null) throw new Error(`Slice ${id} is a standalone quick task: it joins a milestone only by promotion`);
      const { revision: next, milestoneId } = this.bump('slices', id, revision, assignments(patch, SLICE_COLUMNS));
      this.conn.changed('slices', id);
      if (INDEXED_SLICE_FIELDS.some((field) => patch[field] !== undefined)) this.announceMilestone(milestoneId);
      if (left !== undefined && milestoneId !== null && left !== milestoneId) {
        bumpMilestones(this.conn, this.now(), milestoneId, left);
        this.conn.changed('milestones', left);
      }
      return next;
    });
  }

  /**
   * Removes a planned slice with its parts; a slice that has run restricts the delete. Slices that depended on it lose
   * that dependency by cascade, so each advances its revision and is re-announced too.
   */
  removeSlice(id: string, revision: number): void {
    this.conn.transaction(() => {
      const slice = this.conn.prepare('SELECT title, state, revision FROM slices WHERE id = ?').get(id) as
        | { title: string; state: string; revision: number }
        | undefined;
      // A stale or missing row is left to `remove`, which names the conflict.
      if (slice?.revision === revision && slice.state !== 'planned') {
        throw new Error(`Slice "${slice.title}" is ${slice.state}: only a planned slice can be removed`);
      }
      const dependents = this.conn.prepare(BUMP_DEPENDENTS).all(this.now(), id) as { id: string }[];
      const { milestoneId } = this.remove('slices', id, revision);
      if (milestoneId !== null) bumpMilestones(this.conn, this.now(), milestoneId);
      this.conn.changed('slices', id);
      this.announceMilestone(milestoneId);
      for (const dependent of dependents) this.conn.changed('slices', dependent.id);
    });
  }

  /** Returns the slice's new revision. */
  addDependency(sliceId: string, revision: number, dependsOnId: string): number {
    return this.editRow('slices', sliceId, revision, () => {
      refuseQuickDeps(this.conn, [sliceId, dependsOnId]);
      this.conn.prepare('INSERT INTO slice_dependencies (slice_id, depends_on_id) VALUES (?, ?)').run(sliceId, dependsOnId);
    });
  }

  /** Returns the slice's new revision. */
  removeDependency(sliceId: string, revision: number, dependsOnId: string): number {
    return this.editRow('slices', sliceId, revision, () => {
      this.changedPart('slice_dependencies', null, 'DELETE FROM slice_dependencies WHERE slice_id = ? AND depends_on_id = ?', sliceId, dependsOnId);
    });
  }

  /** Returns the slice's new revision and the new item's id. */
  addChecklistItem(sliceId: string, revision: number, item: { text: string; position: number }): { revision: number; id: number } {
    let id = 0;
    const next = this.editRow('slices', sliceId, revision, () => {
      id = this.insertPart('slice_checklist', 'INSERT INTO slice_checklist (slice_id, position, text) VALUES (?, ?, ?) RETURNING id', sliceId, item.position, item.text);
    });
    return { revision: next, id };
  }

  updateChecklistItem(sliceId: string, revision: number, id: number, patch: ChecklistPatch): number {
    return this.editRow('slices', sliceId, revision, () => this.updatePart('slice_checklist', sliceId, id, assignments(patch, CHECKLIST_COLUMNS)));
  }

  removeChecklistItem(sliceId: string, revision: number, id: number): number {
    return this.editRow('slices', sliceId, revision, () => {
      this.changedPart('slice_checklist', id, 'DELETE FROM slice_checklist WHERE id = ? AND slice_id = ?', id, sliceId);
    });
  }

  /** Returns the slice's new revision and the new check's id. */
  addAcceptanceCheck(sliceId: string, revision: number, check: NewCheck): { revision: number; id: number } {
    let id = 0;
    const next = this.editRow('slices', sliceId, revision, () => {
      id = this.insertPart(
        'acceptance_checks',
        'INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof) VALUES (?, ?, ?, ?, ?) RETURNING id',
        sliceId, check.key, check.position, check.text, check.proof ?? 'tests',
      );
    });
    return { revision: next, id };
  }

  updateAcceptanceCheck(sliceId: string, revision: number, id: number, patch: CheckPatch): number {
    return this.editRow('slices', sliceId, revision, () => this.updatePart('acceptance_checks', sliceId, id, assignments(patch, CHECK_COLUMNS)));
  }

  removeAcceptanceCheck(sliceId: string, revision: number, id: number): number {
    return this.editRow('slices', sliceId, revision, () => {
      this.changedPart('acceptance_checks', id, 'DELETE FROM acceptance_checks WHERE id = ? AND slice_id = ?', id, sliceId);
    });
  }

  /**
   * Attaches record `path` to milestone or slice `id` with `note`, or replaces the note of the one already attached
   * there: one row per owner and path, however often it is attached. Returns the owner's new revision.
   */
  attachRecord(table: Revised, id: string, revision: number, path: string, note = ''): number {
    return this.conn.transaction(() => this.attachRecordInTx(table, id, revision, path, note));
  }

  /** `attachRecord` for a caller already inside a transaction (transactions do not nest). */
  attachRecordInTx(table: Revised, id: string, revision: number, path: string, note = ''): number {
    if (recordKindOf(path) === undefined) throw new RangeError(`${path} is not a project file: docs/<name>.md, designs/<name>.html, reports/<name>.md, qa/<name>.png, qa/<name>.jpg or uploads/<name>`);
    if ([...note].length > ATTACHMENT_NOTE_MAX_CHARS) throw new RangeError(`An attachment note is at most ${ATTACHMENT_NOTE_MAX_CHARS} characters`);
    return this.editRowInTx(table, id, revision, () => {
      const owner = OWNER_COLUMN[table];
      this.insertPart(
        'record_attachments',
        `INSERT INTO record_attachments (${owner}, path, note, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (${owner}, path) DO UPDATE SET note = excluded.note RETURNING id`,
        id, path, note, this.now(),
      );
    });
  }

  /** Detaches record `path` from milestone or slice `id`; throws when it is not attached there. Returns the owner's new revision. */
  detachRecord(table: Revised, id: string, revision: number, path: string): number {
    return this.editRow(table, id, revision, () => {
      const row = this.conn.prepare(`DELETE FROM record_attachments WHERE ${OWNER_COLUMN[table]} = ? AND path = ? RETURNING id`).get(id, path) as
        | { id: number }
        | undefined;
      if (!row) throw new Error(`${path} is not attached to ${table} ${id}`);
      this.conn.changed('record_attachments', row.id);
    });
  }

  /** Advances the row's revision, runs `edit` on one of its parts, and announces the row: all or nothing. */
  private editRow(table: Revised, id: string, revision: number, edit: () => void): number {
    return this.conn.transaction(() => this.editRowInTx(table, id, revision, edit));
  }

  private editRowInTx(table: Revised, id: string, revision: number, edit: () => void): number {
    const next = this.bump(table, id, revision, []).revision;
    edit();
    this.conn.changed(table, id);
    return next;
  }

  /** Writes `set` and advances the revision, only if the row is still at `revision`. */
  private bump(table: Revised, id: string, revision: number, set: readonly Assignment[]): { revision: number; milestoneId: string | null } {
    const row = this.conn
      .prepare(`UPDATE ${table} SET ${setSql(set)}revision = revision + 1, updated_at = ? WHERE id = ? AND revision = ? RETURNING ${returned(table)}`)
      .get(...set.map(([, value]) => value), this.now(), id, revision) as { revision: number; milestoneId: string | null } | undefined;
    return row ?? this.conflict(table, id, revision);
  }

  /** Deletes the row, only if it is still at `revision`. */
  private remove(table: Revised, id: string, revision: number): { milestoneId: string | null } {
    const row = this.conn.prepare(`DELETE FROM ${table} WHERE id = ? AND revision = ? RETURNING ${returned(table)}`).get(id, revision) as
      | { milestoneId: string | null }
      | undefined;
    return row ?? this.conflict(table, id, revision);
  }

  private conflict(table: Revised, id: string, expected: number): never {
    const row = this.conn.prepare(`SELECT revision FROM ${table} WHERE id = ?`).get(id) as { revision: number } | undefined;
    throw new RevisionConflict(table, id, expected, row?.revision ?? null);
  }

  private milestoneOf(sliceId: string): string | null | undefined {
    const row = this.conn.prepare('SELECT milestone_id AS milestoneId FROM slices WHERE id = ?').get(sliceId) as { milestoneId: string | null } | undefined;
    return row?.milestoneId;
  }

  private insertMilestone({ id, code, title, goal, position }: NewMilestone): void {
    const now = this.now();
    this.conn
      .prepare('INSERT INTO milestones (id, code, title, goal, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, code ?? null, title, goal ?? '', position, now, now);
  }

  /** A standalone task has no milestone to announce. */
  private announceMilestone(id: string | null): void {
    if (id !== null) this.conn.changed('milestones', id);
  }

  private insertPart(table: string, sql: string, ...params: SQLInputValue[]): number {
    const { id } = this.conn.prepare(sql).get(...params) as { id: number };
    this.conn.changed(table, id);
    return id;
  }

  private updatePart(table: string, sliceId: string, id: number, set: readonly Assignment[]): void {
    if (set.length === 0) throw new RangeError(`An edit of ${table} ${id} must change something`);
    const sql = `UPDATE ${table} SET ${setSql(set).slice(0, -2)} WHERE id = ? AND slice_id = ?`;
    this.changedPart(table, id, sql, ...set.map(([, value]) => value), id, sliceId);
  }

  /** Runs a write on one part row of a slice, throwing (so the whole edit rolls back) when no such row exists. */
  private changedPart(table: string, id: number | null, sql: string, ...params: SQLInputValue[]): void {
    if (Number(this.conn.prepare(sql).run(...params).changes) === 0) throw new Error(`No such ${table} row on this slice: ${params.join(', ')}`);
    if (id !== null) this.conn.changed(table, id);
  }
}

/** What a revised write returns: the new revision and the milestone the row is (or belongs to; null: a standalone task). */
const returned = (table: Revised): string => `revision, ${table === 'slices' ? 'milestone_id' : 'id'} AS milestoneId`;
