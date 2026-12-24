// The slice writes `slice` `save` and `save_batch` share: one set of statements, the parts of a slice written from them, and the batch's
// validation (unique keys, valid plans, deps that name a slice of the batch or the project, no cycle) before one atomic write.
import { computeSliceWaves, isId, readPlan, SLICE_BATCH_MAX, SLICE_KINDS, validatePlan } from '@relay-v3/contract';
import { bumpMilestones, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { workflowSlugOf, type Args } from './pipeline-tools';

/** A slice's plan with its workflow (`?7`: null keeps it, '' clears it), acceptance checks (kept by `check_key`, so their runs stay theirs), tasks (one whose
 * text changed starts undone) and dependencies, written in one transaction: `?1` the slice, `?2` its parts as JSON. Each part statement returns the rows it wrote. */
export const SLICE_WRITE_SQL = {
  add: `INSERT INTO slices (id, milestone_id, title, position, slice_kind, spec_markdown, workflow_slug, created_at, updated_at)
    VALUES (?1, ?2, ?3, (SELECT coalesce(max(position), 0) + 1 FROM slices WHERE milestone_id = ?2), coalesce(?4, 'feature'), ?5, nullif(?7, ''), ?6, ?6)
    RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  edit: `UPDATE slices SET title = ?3, slice_kind = coalesce(?4, slice_kind), spec_markdown = ?5, workflow_slug = iif(?7 IS NULL, workflow_slug, nullif(?7, '')),
    revision = revision + 1, updated_at = ?6 WHERE id = ?1 RETURNING coalesce(workflow_slug, slice_kind) AS slug`,
  dropChecks: "DELETE FROM acceptance_checks WHERE slice_id = ?1 AND check_key NOT IN (SELECT value ->> 'id' FROM json_each(?2)) RETURNING id",
  keepChecks: `INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof)
    SELECT ?1, value ->> 'id', key + 1, value ->> 'text', value ->> 'proof' FROM json_each(?2) WHERE true
    ON CONFLICT (slice_id, check_key) DO UPDATE SET position = excluded.position, text = excluded.text, proof = excluded.proof RETURNING id`,
  dropTasks: "DELETE FROM slice_checklist WHERE slice_id = ?1 AND text IS NOT (?2 ->> ('$[' || (position - 1) || ']')) RETURNING id",
  addTasks: `INSERT INTO slice_checklist (slice_id, position, text) SELECT ?1, key + 1, value FROM json_each(?2)
    WHERE key + 1 NOT IN (SELECT position FROM slice_checklist WHERE slice_id = ?1) RETURNING id`,
  dropDeps: 'DELETE FROM slice_dependencies WHERE slice_id = ?1 AND depends_on_id NOT IN (SELECT value FROM json_each(?2))',
  addDeps: 'INSERT OR IGNORE INTO slice_dependencies (slice_id, depends_on_id) SELECT ?1, value FROM json_each(?2)',
} as const;

const MISSING_SLICES = 'SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM slices)';
const MILESTONE_EXISTS = 'SELECT 1 AS yes FROM milestones WHERE id = ?';

/** The slices among `ids` that do not exist in the project. */
export const missingSlices = (conn: SqlConnection, ids: readonly string[]): string[] =>
  (conn.prepare(MISSING_SLICES).all(JSON.stringify(ids)) as { id: string }[]).map((row) => row.id);

/** Runs a slice save's part statements on `sliceId` with `parts`, announcing each `table` row they wrote. */
export function saveSliceParts(conn: SqlConnection, table: string, sliceId: string, parts: unknown, ...statements: string[]): void {
  for (const sql of statements) for (const { id } of conn.prepare(sql).all(sliceId, JSON.stringify(parts)) as { id: number }[]) conn.changed(table, id);
}

interface BatchItem {
  readonly key: string | undefined;
  readonly title: string;
  readonly plan: string;
  readonly kind: string | null;
  readonly workflow: string | undefined;
  readonly deps: readonly string[];
  readonly checks: number;
  readonly tasks: number;
}

/** What a saved batch wrote: each slice in the order given. */
interface BatchSaved {
  readonly milestoneId: string;
  readonly slices: readonly { readonly key?: string; readonly sliceId: string; readonly title: string; readonly slug: string; readonly checks: number; readonly tasks: number; readonly wave: number }[];
  readonly parallelism: {
    readonly scope: 'batch'; readonly sliceCount: number; readonly waves: number; readonly maxParallel: number; readonly isSerialChain: boolean; readonly warning?: string;
  };
}

/** A batch entry's `kind`: absent (null) or one of SLICE_KINDS. */
function kindOf(kind: string | undefined, where: string): string | null {
  if (kind === undefined) return null;
  if (!(SLICE_KINDS as readonly string[]).includes(kind)) throw new Error(`${where}.kind must be one of ${SLICE_KINDS.join(', ')}`);
  return kind;
}

/** A batch entry's `deps`, deduplicated: absent (none) or a list of non-empty strings. */
function depsOf(deps: unknown, where: string): string[] {
  if (deps === undefined) return [];
  if (!Array.isArray(deps) || !deps.every((dep) => typeof dep === 'string' && dep !== '')) throw new Error(`${where}.deps must be a list of keys or slice ids`);
  return [...new Set(deps as string[])];
}

/** One batch entry, checked: a title, a valid plan, a known kind, a workflow the host has, and deps as a list of strings. */
function itemOf(raw: unknown, at: number, sent: Parameters<typeof workflowSlugOf>[1]): BatchItem {
  const where = `slices[${at}]`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${where} must be an object`);
  const args = raw as Args;
  const field = (name: string): string => {
    const value = args[name];
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`${where}.${name} must be a non-empty string`);
    return value;
  };
  const [title, plan] = [field('title'), field('plan')];
  const key = args.key === undefined ? undefined : field('key');
  const kind = kindOf(args.kind === undefined ? undefined : field('kind'), where);
  const deps = depsOf(args.deps, where);
  const valid = validatePlan(plan);
  if (!valid.ok) throw new Error(`The batch is not saved: ${where}: ${valid.errors.join(' ')}`);
  return { key, title, plan, kind, workflow: workflowSlugOf(args, sent), deps, checks: valid.checks, tasks: valid.tasks };
}

/** Shorter batch chains are ordinary planning and are not warned about. */
const SERIAL_WARNING_MIN = 5;
const SERIAL_WARNING = 'Every slice of this batch waits on the one before it, so none can be built side by side. Keep only the deps that need merged code '
  + 'or touch the same files; a shared contract first lets the rest run in parallel.';

/** The waves of the batch's local deps (`edges`: slice index to the indexes it waits on); throws when they hold a cycle. */
function batchWaves(edges: readonly (readonly number[])[], items: readonly BatchItem[]) {
  const found = computeSliceWaves(edges.map((deps, id) => ({ id, deps })));
  if (found.unresolvedIds.length === 0) return found;
  const stuck = found.unresolvedIds.map((at) => items[at]?.key ?? `#${at + 1}`);
  throw new Error(`The batch is not saved: its deps make a cycle among ${stuck.join(', ')}`);
}

/** How much of the batch can be built side by side: advice only, never a reason to refuse it. Deps on slices outside the batch do not count. */
function parallelismOf({ sliceCount, waves, maxParallel, isSerialChain }: ReturnType<typeof batchWaves>): BatchSaved['parallelism'] {
  const warned = sliceCount >= SERIAL_WARNING_MIN && waves === sliceCount;
  return { scope: 'batch', sliceCount, waves, maxParallel, isSerialChain, ...(warned ? { warning: SERIAL_WARNING } : {}) };
}

/**
 * Plans 1 to SLICE_BATCH_MAX slices in milestone `milestoneId` in one `BEGIN IMMEDIATE` write: a slice's `deps` name a slice of the batch by its `key`
 * (before or after it) or an existing slice by id. Everything is checked first and the slices are written before their deps, so one fault writes nothing.
 */
export function saveSliceBatch(conn: SqlConnection, args: Args, sent: Parameters<typeof workflowSlugOf>[1], now: number): BatchSaved {
  const { milestoneId, slices } = args;
  if (typeof milestoneId !== 'string' || !isId('milestone', milestoneId)) throw new Error('milestoneId must be the milestone the slices belong to');
  if (!Array.isArray(slices) || slices.length < 1 || slices.length > SLICE_BATCH_MAX) throw new Error(`slices must list 1 to ${SLICE_BATCH_MAX} slices`);
  const items = slices.map((raw, at) => itemOf(raw, at, sent));
  const index = new Map<string, number>();
  items.forEach(({ key }, at) => {
    if (key === undefined) return;
    if (index.has(key)) throw new Error(`The batch is not saved: key ${key} is used twice`);
    index.set(key, at);
  });
  // A dep that is a key of the batch is local; any other must be a slice of the project.
  const external = [...new Set(items.flatMap(({ deps }) => deps.filter((dep) => !index.has(dep))))];
  const badId = external.filter((dep) => !isId('slice', dep));
  if (badId.length > 0) throw new Error(`The batch is not saved: deps name no key of the batch and are no slice id: ${badId.join(', ')}`);
  const edges = items.map(({ deps }) => deps.flatMap((dep) => index.get(dep) ?? []));
  const found = batchWaves(edges, items);

  return conn.transaction(() => {
    if (!conn.prepare(MILESTONE_EXISTS).get(milestoneId)) throw new Error(`No milestone ${milestoneId}`);
    const missing = missingSlices(conn, external);
    if (missing.length > 0) throw new Error(`The batch is not saved: deps name no slice of this project: ${missing.join(', ')}`);
    const ids = items.map(() => randomUUID());
    const saved = items.map((item, at) => {
      const sliceId = ids[at] as string;
      const { slug } = conn.prepare(SLICE_WRITE_SQL.add).get(sliceId, milestoneId, item.title, item.kind, item.plan, now, item.workflow ?? null) as { slug: string };
      const { checkItems, tasks } = readPlan(item.plan);
      saveSliceParts(conn, 'acceptance_checks', sliceId, checkItems, SLICE_WRITE_SQL.dropChecks, SLICE_WRITE_SQL.keepChecks);
      saveSliceParts(conn, 'slice_checklist', sliceId, tasks, SLICE_WRITE_SQL.dropTasks, SLICE_WRITE_SQL.addTasks);
      conn.changed('slices', sliceId);
      return { ...(item.key === undefined ? {} : { key: item.key }), sliceId, title: item.title, slug, checks: item.checks, tasks: item.tasks, wave: found.wavesById.get(at) as number };
    });
    // Second pass: every slice of the batch exists, so a dep may point forward or back.
    items.forEach(({ deps }, at) => {
      if (deps.length === 0) return;
      const resolved = deps.map((dep) => (index.has(dep) ? ids[index.get(dep) as number] : dep));
      saveSliceParts(conn, 'slice_dependencies', ids[at] as string, resolved, SLICE_WRITE_SQL.addDeps);
    });
    bumpMilestones(conn, now, milestoneId);
    conn.changed('milestones', milestoneId);
    return { milestoneId, slices: saved, parallelism: parallelismOf(found) };
  });
}
