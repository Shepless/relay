// `slice` `save_batch`: the batch's validation (unique keys, valid plans, deps that name a slice of the batch or the project,
// no cycle) before `RoadmapStore`'s one atomic write.
import { computeSliceWaves, isId, SLICE_BATCH_MAX, SLICE_KINDS, validatePlan } from '@relay-v3/contract';
import { RoadmapStore, type NewMilestone, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { workflowSlugOf, type Args } from './pipeline-tools';

const MISSING_SLICES = 'SELECT value AS id FROM json_each(?) WHERE value NOT IN (SELECT id FROM slices)';
const MILESTONE_EXISTS = 'SELECT 1 AS yes FROM milestones WHERE id = ?';

/** The slices among `ids` that do not exist in the project. */
export const missingSlices = (conn: SqlConnection, ids: readonly string[]): string[] =>
  (conn.prepare(MISSING_SLICES).all(JSON.stringify(ids)) as { id: string }[]).map((row) => row.id);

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

/** How a batch is written when it is more than the plain save: ids fixed by the caller, a milestone made with it, work written with it. */
interface BatchOptions {
  /** One id per slice, in order; absent, each is random. A start derives them from its request so a retry finds them. */
  readonly ids?: readonly string[];
  /** Made in the same transaction, as `milestoneId`'s milestone, which then need not exist. */
  readonly milestone?: NewMilestone;
  /** Runs in the same transaction before the slices are written; throwing refuses the whole batch. */
  readonly inTx?: () => void;
}

/** The batch's slice ids: the caller's, checked, or random ones. */
function idsOf({ ids, milestone }: BatchOptions, count: number, milestoneId: string): readonly string[] {
  if (ids && ids.length !== count) throw new Error('A batch needs one id per slice');
  if (milestone && milestone.id !== milestoneId) throw new Error('The milestone made with a batch is the one it is saved in');
  return ids ?? Array.from({ length: count }, () => randomUUID());
}

/**
 * Plans 1 to SLICE_BATCH_MAX slices in milestone `milestoneId` in one `BEGIN IMMEDIATE` write: a slice's `deps` name a slice of the batch by its `key`
 * (before or after it) or an existing slice by id. Everything is checked first and the slices are written before their deps, so one fault writes nothing.
 */
export function saveSliceBatch(conn: SqlConnection, args: Args, sent: Parameters<typeof workflowSlugOf>[1], now: number, options: BatchOptions = {}): BatchSaved {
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

  const ids = idsOf(options, items.length, milestoneId);
  const planned = items.map((item, at) => ({
    id: ids[at] as string, title: item.title, plan: item.plan, kind: item.kind, workflow: item.workflow ?? null,
    deps: item.deps.map((dep) => (index.has(dep) ? ids[index.get(dep) as number] as string : dep)),
  }));
  const roadmap = new RoadmapStore(conn, () => now);
  const guard = (): void => {
    if (!options.milestone && !conn.prepare(MILESTONE_EXISTS).get(milestoneId)) throw new Error(`No milestone ${milestoneId}`);
    const missing = missingSlices(conn, external);
    if (missing.length > 0) throw new Error(`The batch is not saved: deps name no slice of this project: ${missing.join(', ')}`);
    options.inTx?.();
  };
  const slugs = options.milestone ? roadmap.addMilestonePlan(options.milestone, planned, guard) : roadmap.addPlannedSlices(milestoneId, planned, guard);
  const saved = items.map((item, at) => ({
    ...(item.key === undefined ? {} : { key: item.key }), sliceId: ids[at] as string, title: item.title, slug: slugs[at] as string,
    checks: item.checks, tasks: item.tasks, wave: found.wavesById.get(at) as number,
  }));
  return { milestoneId, slices: saved, parallelism: parallelismOf(found) };
}
