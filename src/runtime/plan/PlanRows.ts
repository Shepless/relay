import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PlanData, PlanList, PlanSpec } from '../../shared/planData';
import type { StoreCore } from '../store/StoreCore';

/**
 * A project's plan as rows of the store (docs/plans/relay-core.md, rule 2; the tables of migration 60). This is the
 * only code that reads or writes them. It knows nothing of markdown: what the rows mean, how a change is made and how
 * the pages are written from them is `src/plan/PlanStore.ts`.
 *
 * - `moved` is the durable flag: a project whose plan is in the store. Its plan is read from here, never from files.
 * - `write` puts a whole plan in, in one transaction, and says so (a change of the table `plan`, the id the project).
 *   A slice keeps its id and a plan keeps when it was made; its revision is raised when its words changed.
 * - A plan written with `staged` is not yet the project's plan: a move writes it, reads it back and compares it with
 *   the files before `markMoved` switches the project over (`unstage` when it does not match).
 */
export class PlanRows {
  /** What was last read or written, by project: the store has one writer, so it is what the rows hold. */
  private readonly cache = new Map<string, { moved: boolean; data: PlanData }>();
  /** Whether each project asked about is moved, as last read: asked on every reading of a plan, so not read from the rows each time. */
  private readonly flags = new Map<string, boolean>();

  constructor(private readonly core: StoreCore) {}

  /** A project's folder as its rows are kept under: its real path, however it was spelled. */
  keyOf(project: string): string {
    try {
      return fs.realpathSync(project);
    } catch {
      return path.resolve(project);
    }
  }

  /** Whether the project's plan is in the store. THE flag: everything that reads or writes a plan asks this. */
  moved(project: string): boolean {
    const key = this.keyOf(project);
    const known = this.flags.get(key);
    if (known !== undefined) {
      return known;
    }
    const row = this.core.get<{ at: number | null }>('SELECT moved_at AS at FROM plan_projects WHERE project = ?', key);
    this.flags.set(key, !!row && row.at !== null);
    return !!row && row.at !== null;
  }

  /** When the project's plan was moved into the store. */
  movedAt(project: string): number | null {
    return this.core.get<{ at: number | null }>('SELECT moved_at AS at FROM plan_projects WHERE project = ?', this.keyOf(project))?.at ?? null;
  }

  /** Every project whose plan is in this store. */
  projects(): string[] {
    return this.core.all<{ project: string }>('SELECT project FROM plan_projects WHERE moved_at IS NOT NULL ORDER BY project').map((row) => row.project);
  }

  /** The project's plan as the rows hold it: undefined when it has none here (or only a staged one, unless asked for). Never changed by its reader. */
  read(project: string, options: { staged?: boolean; /** Read from the rows themselves, not from what was last handed over. */ fresh?: boolean } = {}): PlanData | undefined {
    const key = this.keyOf(project);
    if (options.fresh) {
      this.cache.delete(key);
    }
    const known = this.cache.get(key);
    if (known) {
      return known.moved || options.staged ? known.data : undefined;
    }
    const { core } = this;
    const head = core.get<{ at: number | null; has: number; problem: string | null; title: string; updated: string | null; head: string; errors: string }>('SELECT moved_at AS at, has_roadmap AS has, problem, title, updated, head, errors_json AS errors FROM plan_projects WHERE project = ?', key);
    if (!head) {
      return undefined;
    }
    const list = <T>(text: string): T[] => JSON.parse(text) as T[];
    const slices = core.all<{ listPath: string; sliceId: string; specFile: string; title: string; checked: number; depends: string; lanes: string; line: number; lead: string; lineText: string }>(
      'SELECT list_path AS listPath, slice_id AS sliceId, spec_file AS specFile, title, checked, depends_json AS depends, lanes_json AS lanes, line, lead, line_text AS lineText FROM plan_slices WHERE project = ? ORDER BY list_path, position',
      key,
    );
    const checks = core.all<{ specPath: string; id: string; text: string; kind: 'product' | 'tests' | 'hand' | null; checked: number }>('SELECT spec_path AS specPath, check_id AS id, text, kind, checked FROM plan_checks WHERE project = ? ORDER BY spec_path, position', key);
    const tasks = core.all<{ specPath: string; text: string; checked: number }>('SELECT spec_path AS specPath, text, checked FROM plan_tasks WHERE project = ? ORDER BY spec_path, position', key);
    const data: PlanData = {
      project: { hasRoadmap: !!head.has, problem: head.problem, title: head.title, updated: head.updated, head: head.head, errors: list<string>(head.errors) },
      milestones: core
        .all<{ id: string; title: string; status: string | null; subRoadmap: string | null; meta: string; summary: string; line: number; section: string }>('SELECT id, title, status, sub_roadmap AS subRoadmap, meta_json AS meta, summary_json AS summary, line, section FROM plan_milestones WHERE project = ? ORDER BY position', key)
        .map((row) => ({ ...row, meta: JSON.parse(row.meta) as Record<string, string>, summary: list<string>(row.summary) })),
      lists: core
        .all<{ path: string; problem: string | null; present: number; title: string; milestone: string | null; ownTitle: string | null; plannedSlices: number | null; errors: string; tail: string }>('SELECT path, problem, present, title, milestone, own_title AS ownTitle, planned_slices AS plannedSlices, errors_json AS errors, tail FROM plan_lists WHERE project = ? ORDER BY path', key)
        .map((row): PlanList => ({ ...row, present: !!row.present, errors: list<string>(row.errors), slices: slices.filter((slice) => slice.listPath === row.path).map((slice) => ({ sliceId: slice.sliceId, specFile: slice.specFile, title: slice.title, checked: !!slice.checked, depends: list<string>(slice.depends), lanes: list<string>(slice.lanes), line: slice.line, lead: slice.lead, lineText: slice.lineText })) })),
      specs: core
        .all<{ path: string; problem: string | null; title: string; milestone: string | null; slice: string | null; issue: string | null; agreedHash: string | null; lanes: string; reviewers: string; follows: string | null; reverts: string | null; restoreData: string | null; outcome: string | null; bodyHash: string; errors: string; front: string; body: string; revision: number; createdAt: number; updatedAt: number }>(
          'SELECT path, problem, title, milestone, slice, issue, agreed_hash AS agreedHash, lanes_json AS lanes, reviewers_json AS reviewers, follows, reverts, restore_data AS restoreData, outcome, body_hash AS bodyHash, errors_json AS errors, front, body, revision, created_at AS createdAt, updated_at AS updatedAt FROM plan_specs WHERE project = ? ORDER BY path',
          key,
        )
        .map((row): PlanSpec => ({ ...row, lanes: list<string>(row.lanes), reviewers: list<string>(row.reviewers), errors: list<string>(row.errors), checks: checks.filter((check) => check.specPath === row.path).map((check) => ({ id: check.id, text: check.text, kind: check.kind, checked: !!check.checked })), tasks: tasks.filter((task) => task.specPath === row.path).map((task) => ({ text: task.text, checked: !!task.checked })) })),
    };
    this.cache.set(key, { moved: head.at !== null, data });
    return head.at !== null || options.staged ? data : undefined;
  }

  /**
   * Puts a whole plan in for a project, in one transaction: what was there is replaced. `specPathOf` says the path of
   * the plan a line of a list names. A slice whose plan was there before keeps its id; a plan keeps when it was made,
   * and its revision is raised when its words changed. With `staged` on a project that has no plan here yet, it is
   * written but not switched to.
   */
  write(project: string, data: PlanData, specPathOf: (listPath: string, specFile: string) => string, options: { staged?: boolean } = {}): void {
    const key = this.keyOf(project);
    const { core } = this;
    const now = core.clock.now();
    const json = (value: unknown) => JSON.stringify(value);
    core.transaction(() => {
      const before = core.get<{ at: number | null; revision: number }>('SELECT moved_at AS at, revision FROM plan_projects WHERE project = ?', key);
      const ids = new Map(core.all<{ specPath: string; sliceId: string }>('SELECT spec_path AS specPath, slice_id AS sliceId FROM plan_slices WHERE project = ? ORDER BY list_path, position', key).map((row) => [row.specPath, row.sliceId]));
      const had = new Map(core.all<{ path: string; front: string; body: string; revision: number; createdAt: number; updatedAt: number }>('SELECT path, front, body, revision, created_at AS createdAt, updated_at AS updatedAt FROM plan_specs WHERE project = ?', key).map((row) => [row.path, row]));
      for (const table of ['plan_milestones', 'plan_lists', 'plan_slices', 'plan_specs', 'plan_checks', 'plan_tasks']) {
        core.run(`DELETE FROM ${table} WHERE project = ?`, key);
      }
      const movedAt = before ? before.at : options.staged ? null : now;
      core.run(
        `INSERT INTO plan_projects (project, moved_at, has_roadmap, problem, title, updated, head, errors_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET has_roadmap = excluded.has_roadmap, problem = excluded.problem, title = excluded.title, updated = excluded.updated, head = excluded.head, errors_json = excluded.errors_json, revision = excluded.revision, updated_at = excluded.updated_at`,
        key,
        movedAt,
        data.project.hasRoadmap ? 1 : 0,
        data.project.problem,
        data.project.title,
        data.project.updated,
        data.project.head,
        json(data.project.errors),
        (before?.revision ?? 0) + 1,
        now,
      );
      data.milestones.forEach((milestone, position) => {
        core.run('INSERT INTO plan_milestones (project, position, id, title, status, sub_roadmap, meta_json, summary_json, line, section) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', key, position, milestone.id, milestone.title, milestone.status, milestone.subRoadmap, json(milestone.meta), json(milestone.summary), milestone.line, milestone.section);
      });
      for (const list of data.lists) {
        core.run('INSERT INTO plan_lists (project, path, problem, present, title, milestone, own_title, planned_slices, errors_json, tail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', key, list.path, list.problem, list.present ? 1 : 0, list.title, list.milestone, list.ownTitle, list.plannedSlices, json(list.errors), list.tail);
        list.slices.forEach((slice, position) => {
          const specPath = specPathOf(list.path, slice.specFile);
          // (a slice is known by its plan's path: it keeps the id it was first given)
          slice.sliceId = ids.get(specPath) ?? (slice.sliceId || randomBytes(8).toString('hex'));
          ids.set(specPath, slice.sliceId);
          core.run('INSERT INTO plan_slices (project, list_path, position, slice_id, spec_file, spec_path, title, checked, depends_json, lanes_json, line, lead, line_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', key, list.path, position, slice.sliceId, slice.specFile, specPath, slice.title, slice.checked ? 1 : 0, json(slice.depends), json(slice.lanes), slice.line, slice.lead, slice.lineText);
        });
      }
      for (const spec of data.specs) {
        const old = had.get(spec.path);
        const same = !!old && old.front === spec.front && old.body === spec.body;
        spec.revision = old ? old.revision + (same ? 0 : 1) : 1;
        spec.createdAt = old?.createdAt ?? now;
        spec.updatedAt = same && old ? old.updatedAt : now;
        core.run(
          'INSERT INTO plan_specs (project, path, problem, title, milestone, slice, issue, agreed_hash, lanes_json, reviewers_json, follows, reverts, restore_data, outcome, body_hash, errors_json, front, body, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          key,
          spec.path,
          spec.problem,
          spec.title,
          spec.milestone,
          spec.slice,
          spec.issue,
          spec.agreedHash,
          json(spec.lanes),
          json(spec.reviewers),
          spec.follows,
          spec.reverts,
          spec.restoreData,
          spec.outcome,
          spec.bodyHash,
          json(spec.errors),
          spec.front,
          spec.body,
          spec.revision,
          spec.createdAt,
          spec.updatedAt,
        );
        spec.checks.forEach((check, position) => core.run('INSERT INTO plan_checks (project, spec_path, position, check_id, text, kind, checked) VALUES (?, ?, ?, ?, ?, ?, ?)', key, spec.path, position, check.id, check.text, check.kind, check.checked ? 1 : 0));
        spec.tasks.forEach((task, position) => core.run('INSERT INTO plan_tasks (project, spec_path, position, text, checked) VALUES (?, ?, ?, ?, ?)', key, spec.path, position, task.text, task.checked ? 1 : 0));
      }
      this.cache.set(key, { moved: movedAt !== null, data });
      this.flags.set(key, movedAt !== null);
      if (movedAt !== null) {
        core.emit({ table: 'plan', op: 'update', id: key });
      }
    });
  }

  /** A staged plan was read back and is the same as the files: the project's plan is in the store from now on. */
  markMoved(project: string): void {
    const key = this.keyOf(project);
    this.core.transaction(() => {
      this.core.run('UPDATE plan_projects SET moved_at = ? WHERE project = ? AND moved_at IS NULL', this.core.clock.now(), key);
      this.cache.delete(key);
      this.flags.delete(key);
      this.core.emit({ table: 'plan', op: 'update', id: key });
    });
  }

  /** Takes a project's plan out of the store, whole: a staged one that did not match, or a project switched back to its files. */
  forget(project: string): void {
    const key = this.keyOf(project);
    this.core.transaction(() => {
      for (const table of ['plan_projects', 'plan_milestones', 'plan_lists', 'plan_slices', 'plan_specs', 'plan_checks', 'plan_tasks', 'plan_exports']) {
        this.core.run(`DELETE FROM ${table} WHERE project = ?`, key);
      }
      this.cache.delete(key);
      this.flags.delete(key);
      this.core.emit({ table: 'plan', op: 'update', id: key });
    });
  }

  /** The fingerprint of each page as Relay last wrote it, by its path. */
  exported(project: string): Map<string, string> {
    return new Map(this.core.all<{ path: string; hash: string }>('SELECT path, hash FROM plan_exports WHERE project = ?', this.keyOf(project)).map((row) => [row.path, row.hash]));
  }

  /** Remembers the pages as they were just written. */
  setExported(project: string, pages: Map<string, string>): void {
    const key = this.keyOf(project);
    this.core.transaction(() => {
      this.core.run('DELETE FROM plan_exports WHERE project = ?', key);
      for (const [page, hash] of pages) {
        this.core.run('INSERT INTO plan_exports (project, path, hash) VALUES (?, ?, ?)', key, page, hash);
      }
    });
  }
}
