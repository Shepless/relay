// The rows of a planned slice written from its plan: the slice, its acceptance checks and tasks, and its dependencies.
// Each runs inside the caller's transaction (`RoadmapStore`'s), which announces the slice and its milestone.
import { readPlan } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';

/** A slice as its plan is saved. `workflow`: null keeps the stored one (none for a new slice), '' clears it. */
export interface PlannedSlice {
  readonly id: string;
  readonly title: string;
  readonly plan: string;
  /** Null keeps the stored kind (`feature` for a new slice). */
  readonly kind: string | null;
  readonly workflow: string | null;
  /** The slices it waits on; absent leaves them as they are. */
  readonly deps?: readonly string[] | undefined;
}

/** Acceptance checks are kept by `check_key`, so their runs stay theirs; a task whose text changed starts undone. */
const SQL = {
  add: `INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, workflow_slug, lanes_json, created_at, updated_at)
    VALUES (?1, ?2, ?3, (SELECT coalesce(max(position), 0) + 1 FROM slices WHERE milestone_id = ?2), coalesce(?4, 'feature'), ?5, nullif(?7, ''), ?8, ?6, ?6)
    RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  edit: `UPDATE slices SET title = ?2, slice_kind = coalesce(?3, slice_kind), spec_markdown = ?4, workflow_slug = iif(?6 IS NULL, workflow_slug, nullif(?6, '')),
    revision = revision + 1, updated_at = ?5 WHERE id = ?1 AND revision = ?7 RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  dropChecks: "DELETE FROM acceptance_checks WHERE slice_id = ?1 AND check_key NOT IN (SELECT value ->> 'id' FROM json_each(?2)) RETURNING id",
  keepChecks: `INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof)
    SELECT ?1, value ->> 'id', key + 1, value ->> 'text', value ->> 'proof' FROM json_each(?2) WHERE true
    ON CONFLICT (slice_id, check_key) DO UPDATE SET position = excluded.position, text = excluded.text, proof = excluded.proof RETURNING id`,
  dropTasks: "DELETE FROM slice_checklist WHERE slice_id = ?1 AND text IS NOT (?2 ->> ('$[' || (position - 1) || ']')) RETURNING id",
  addTasks: `INSERT INTO slice_checklist (slice_id, position, text) SELECT ?1, key + 1, value FROM json_each(?2)
    WHERE key + 1 NOT IN (SELECT position FROM slice_checklist WHERE slice_id = ?1) RETURNING id`,
  dropDeps: 'DELETE FROM slice_dependencies WHERE slice_id = ?1 AND depends_on_id NOT IN (SELECT value FROM json_each(?2))',
  addDeps: 'INSERT OR IGNORE INTO slice_dependencies (slice_id, depends_on_id) SELECT ?1, value FROM json_each(?2)',
  // `+` keeps the read on the primary key, never a walk of every standalone task.
  quick: 'SELECT id FROM slices WHERE id IN (SELECT value FROM json_each(?)) AND +milestone_id IS NULL LIMIT 1',
} as const;

/** Runs `statements` on `sliceId` with `parts`, announcing each `table` row they return. */
function writeParts(conn: SqlConnection, table: string, sliceId: string, parts: unknown, ...statements: string[]): void {
  for (const sql of statements) for (const { id } of conn.prepare(sql).all(sliceId, JSON.stringify(parts)) as { id: number }[]) conn.changed(table, id);
}

function writePlanParts(conn: SqlConnection, sliceId: string, plan: string): void {
  const { checkItems, tasks } = readPlan(plan);
  writeParts(conn, 'acceptance_checks', sliceId, checkItems, SQL.dropChecks, SQL.keepChecks);
  writeParts(conn, 'slice_checklist', sliceId, tasks, SQL.dropTasks, SQL.addTasks);
}

/** Inserts `slice` last in milestone `milestoneId`, with its plan's parts but not its deps; returns its workflow slug. */
export function insertPlanned(conn: SqlConnection, at: number, milestoneId: string, slice: PlannedSlice & { readonly lanes?: readonly string[] }): string {
  const { id, title, plan, kind, workflow, lanes } = slice;
  const { slug } = conn.prepare(SQL.add).get(id, milestoneId, title, kind, plan, at, workflow, JSON.stringify(lanes ?? [])) as { slug: string };
  writePlanParts(conn, id, plan);
  return slug;
}

/**
 * Rewrites stored slice `slice.id` and its plan's parts, advancing its revision; returns its workflow slug. Writes
 * nothing and returns undefined when the stored slice is no longer at `revision`.
 */
export function rewritePlanned(conn: SqlConnection, at: number, slice: PlannedSlice, revision: number): string | undefined {
  const { id, title, plan, kind, workflow } = slice;
  const row = conn.prepare(SQL.edit).get(id, title, kind, plan, at, workflow, revision) as { slug: string } | undefined;
  if (row) writePlanParts(conn, id, plan);
  return row?.slug;
}

/** Throws when any of `ids` is a standalone quick task: those are in no milestone's dependency graph, on either end. */
export function refuseQuickDeps(conn: Pick<SqlConnection, 'prepare'>, ids: readonly string[]): void {
  const quick = conn.prepare(SQL.quick).get(JSON.stringify(ids)) as { id: string } | undefined;
  if (quick) throw new Error(`Slice ${quick.id} is a standalone quick task: it cannot have dependencies or be depended on`);
}

/** Makes a slice's dependencies exactly `deps` (absent: untouched). Run once every slice `deps` names exists. */
export function writeDeps(conn: SqlConnection, { id, deps }: PlannedSlice): void {
  if (deps === undefined) return;
  if (deps.length > 0) refuseQuickDeps(conn, [id, ...deps]);
  writeParts(conn, 'slice_dependencies', id, deps, SQL.dropDeps, SQL.addDeps);
}
