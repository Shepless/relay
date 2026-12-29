import { isDone, mergeActivityLabel, ownerLabel, RESERVED_STEP_NAMES, sliceStatusOf, type MergeActivity, type MilestoneId, type SliceId, type SliceStatus } from '@relay-v3/contract';
import type { ViewValue } from '../transport/ws';
import type { RoadmapItem } from './chat-exchanges';

/**
 * What a Lead turn's roadmap card shows, worked out from the turn's `roadmap_changes` items and the live
 * `roadmapScope` view of exactly the ids they name: which of the four modes it takes, its rows in roadmap order, and
 * the lines it says. Pure, so every rule here is read once and tested without a screen.
 */

type Scope = ViewValue<'roadmapScope'>;
export type ScopeSlice = Scope['slices'][number];
type ScopeMilestone = Scope['milestones'][number];
type SliceChange = RoadmapItem['slices'][number];
type MilestoneChange = RoadmapItem['milestones'][number];
type Op = SliceChange['op'];

export interface Changes {
  readonly milestones: readonly MilestoneChange[];
  readonly slices: readonly SliceChange[];
}

/** How a later op on the same entity nets with the one kept: created then removed is dropped (null). */
const NET: Readonly<Record<Op, Readonly<Record<Op, Op | null>>>> = {
  created: { created: 'created', edited: 'created', removed: null },
  edited: { created: 'edited', edited: 'edited', removed: 'removed' },
  removed: { created: 'edited', edited: 'edited', removed: 'removed' },
};

function net<C extends { readonly op: Op }>(changes: readonly C[], keyOf: (change: C) => string): C[] {
  const kept = new Map<string, C>();
  for (const change of changes) {
    const key = keyOf(change);
    const before = kept.get(key);
    const op = before === undefined ? change.op : NET[before.op][change.op];
    if (op === null) kept.delete(key);
    else kept.set(key, { ...change, op });
  }
  return [...kept.values()];
}

/** The changes of every roadmap item an exchange holds, netted per entity in the order they came. */
export function netChanges(items: readonly RoadmapItem[]): Changes {
  return {
    milestones: net(items.flatMap((item) => item.milestones), (change) => change.milestoneId),
    slices: net(items.flatMap((item) => item.slices), (change) => change.sliceId),
  };
}

const sortedUnique = <T extends string>(ids: readonly T[]): T[] => [...new Set(ids)].sort();

/** The ids the card's one live view names: sorted and unique, so the same changes always share one subscription. */
export function scopeIds({ milestones, slices }: Changes): { readonly sliceIds: SliceId[]; readonly milestoneIds: MilestoneId[] } {
  return {
    sliceIds: sortedUnique(slices.map((change) => change.sliceId)),
    milestoneIds: sortedUnique([
      ...milestones.map((change) => change.milestoneId),
      ...slices.flatMap((change) => (change.milestoneId === null ? [] : [change.milestoneId])),
    ]),
  };
}

export type CardMode = 'slice' | 'rows' | 'grouped' | 'milestone';

/**
 * One slice, with at most its own milestone changed: its full card; 2–5 slices in at most one changed milestone: compact
 * rows; 6 or more slices, 2 or more milestones, or a milestone changed beside slices of another: grouped; a milestone
 * alone: its card. No mode drops a change.
 */
export function cardMode({ milestones, slices }: Changes): CardMode | null {
  if (slices.length === 0) return milestones.length === 0 ? null : milestones.length === 1 ? 'milestone' : 'grouped';
  const spanned = new Set([...milestones.map((change) => change.milestoneId), ...slices.map((change) => change.milestoneId)]).size;
  if (slices.length >= 6 || milestones.length >= 2 || (milestones.length === 1 && spanned >= 2)) return 'grouped';
  return slices.length === 1 && spanned === 1 ? 'slice' : 'rows';
}

/** What happened to an entity: `−` too for one the live view no longer holds (removed since). */
export type Mark = '+' | '~' | '−';
const MARK: Readonly<Record<Op, Mark>> = { created: '+', edited: '~', removed: '−' };

export interface Row {
  readonly sliceId: SliceId;
  readonly title: string;
  readonly mark: Mark;
  /** Where it sits, as `M6 · 3`; null until the view has said. */
  readonly code: string | null;
  readonly workflowSlug: string | null;
  /** The slice as it stands now; null while loading or once it is gone. */
  readonly live: ScopeSlice | null;
  /** Where it stands, from `sliceStatusOf`; null exactly when `live` is. */
  readonly status: SliceStatus | null;
}

/** A milestone's changed slices, or the standalone quick tasks (`milestoneId` null). */
export interface Group {
  readonly milestoneId: MilestoneId | null;
  readonly code: string | null;
  readonly title: string;
  /** Null for a milestone shown only because its slices changed. */
  readonly mark: Mark | null;
  readonly live: ScopeMilestone | null;
  readonly rows: readonly Row[];
}

const QUICK_TASKS_TITLE = 'Quick tasks';

const markOf = (op: Op, live: unknown, loaded: boolean): Mark => (op !== 'removed' && loaded && live === undefined ? '−' : MARK[op]);

/** Milestone code order: `M2` before `M10`. */
const byCode = (a: string | null, b: string | null): number => (a ?? '').localeCompare(b ?? '', undefined, { numeric: true });
const position = (entity: { readonly position: number } | null | undefined): number => entity?.position ?? Number.POSITIVE_INFINITY;

/**
 * The card's milestones in roadmap order, each with its changed slices in slice order, a slice under the milestone it
 * sits in now. `scope` is the last view read (null before the first); `loaded` says it was read for exactly these
 * changes, so only then does an entity it lacks read as removed.
 */
export function cardGroups(changes: Changes, scope: Scope | null, loaded: boolean): readonly Group[] {
  const liveMilestones = new Map(scope?.milestones.map((milestone) => [milestone.milestoneId, milestone]));
  const liveSlices = new Map(scope?.slices.map((slice) => [slice.sliceId, slice]));
  const milestoneChanges = new Map(changes.milestones.map((change) => [change.milestoneId, change]));
  const sliceChanges = new Map<MilestoneId | null, SliceChange[]>();
  for (const slice of changes.slices) {
    const live = liveSlices.get(slice.sliceId);
    const milestoneId = live === undefined ? slice.milestoneId : live.milestoneId;
    const bucket = sliceChanges.get(milestoneId);
    if (bucket === undefined) sliceChanges.set(milestoneId, [slice]);
    else bucket.push(slice);
  }
  const ids = new Set<MilestoneId | null>([...milestoneChanges.keys(), ...sliceChanges.keys()]);
  const groups = [...ids].map((milestoneId): Group => {
    const head = groupHead(milestoneId, milestoneChanges, liveMilestones, loaded);
    const rows = (sliceChanges.get(milestoneId) ?? []).map((slice) => rowOf(slice, liveSlices.get(slice.sliceId), head.code, loaded));
    rows.sort((a, b) => position(a.live) - position(b.live) || a.title.localeCompare(b.title));
    return { ...head, rows };
  });
  const quickLast = (group: Group): number => (group.milestoneId === null ? 1 : 0);
  return groups.sort((a, b) => quickLast(a) - quickLast(b) || position(a.live) - position(b.live) || byCode(a.code, b.code));
}

/** What a group says of itself, beside its rows: the quick tasks have no milestone to read, so only a title. */
function groupHead(
  milestoneId: MilestoneId | null, changes: ReadonlyMap<MilestoneId, MilestoneChange>, milestones: ReadonlyMap<MilestoneId, ScopeMilestone>, loaded: boolean,
): Omit<Group, 'rows'> {
  if (milestoneId === null) return { milestoneId, code: null, title: QUICK_TASKS_TITLE, mark: null, live: null };
  const live = milestones.get(milestoneId);
  const change = changes.get(milestoneId);
  return {
    milestoneId, code: live?.code ?? change?.code ?? null, title: live?.title ?? change?.title ?? '',
    mark: change === undefined ? null : markOf(change.op, live, loaded), live: live ?? null,
  };
}

function rowOf(change: SliceChange, live: ScopeSlice | undefined, milestoneCode: string | null, loaded: boolean): Row {
  // a quick task sits in no milestone, so it has no code
  const code = live === undefined || live.milestoneId === null ? null : `${milestoneCode ?? '—'} · ${live.position}`;
  return {
    sliceId: change.sliceId, title: live?.title ?? change.title, mark: markOf(change.op, live, loaded), code,
    workflowSlug: live?.workflowSlug ?? change.workflowSlug ?? null, live: live ?? null,
    status: live === undefined ? null : sliceStatusOf(live),
  };
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What the turn did, counted: `+ 5 milestones · + 20 slices · ~ 2 edited · − 1 removed`. */
export function summaryLine({ milestones, slices }: Changes): string {
  const all = [...milestones, ...slices];
  const count = (op: Op) => all.filter((change) => change.op === op).length;
  const createdMilestones = milestones.filter((change) => change.op === 'created').length;
  const createdSlices = slices.filter((change) => change.op === 'created').length;
  return [
    createdMilestones > 0 && `+ ${plural(createdMilestones, 'milestone')}`,
    createdSlices > 0 && `+ ${plural(createdSlices, 'slice')}`,
    count('edited') > 0 && `~ ${count('edited')} edited`,
    count('removed') > 0 && `− ${count('removed')} removed`,
  ].filter((part): part is string => part !== false).join(' · ');
}

/** How many of the card's live slices are merged: `20 of 20 merged`; null when none is live. */
export function mergedLine(rows: readonly Row[]): string | null {
  const statuses = rows.flatMap((row) => (row.status === null ? [] : [row.status]));
  return statuses.length === 0 ? null : `${statuses.filter(isDone).length} of ${statuses.length} merged`;
}

/** A span of time in words: `9 s`, `10 min`, `2 h`, `3 d`. */
function span(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/** How long a slice took or has run: `Plan to merged in 10 min · merging took 9 s`; null before it starts. */
export function timingLine({ timing }: ScopeSlice, status: SliceStatus, now: number): string | null {
  if (isDone(status) && timing.endedAt !== null) {
    const took = `Plan to merged in ${span(timing.endedAt - timing.createdAt)}`;
    return timing.mergeMs === null ? took : `${took} · merging took ${span(timing.mergeMs)}`;
  }
  return timing.startedAt === null ? null : `Started ${span(now - timing.startedAt)} ago`;
}

/** A workflow step's name as a word: `fix-review` reads `Fix review`. */
export function stepLabel(name: string): string {
  const words = name.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A merge step, also before it ran: the slice's own `merge` step carries no type until it is dispatched. */
export const isMergeStep = (step: { readonly name: string; readonly type?: string | undefined }): boolean =>
  step.type === 'merge' || (step.type === undefined && step.name === 'merge');

/**
 * A step's name in the owner's words: the shared label for a recovery step (`rebase_repair` stays "Merge repair" in
 * history), "Check & merge" for a merge step that checks (it reads "Merge" with a "Checks off" chip when they are off).
 */
export function stepTitle(name: string, type: string | undefined, checksOff: boolean | undefined): string {
  if (RESERVED_STEP_NAMES.some((reserved) => reserved === name)) return ownerLabel('step', name);
  if (isMergeStep({ name, type })) return checksOff === true ? 'Merge' : 'Check & merge';
  return stepLabel(name);
}

export const SIGNOFF_WORD = 'Needs your sign-off';

/** How the engine's sign-off hold reason starts: the current wording, then the one older stored holds carry. */
export const CHECKS_SIGNOFF_PREFIXES = ['Confirm these checks before merging:', 'Checks not ruled:'] as const;

/** Whether the slice is paused for the owner's sign-off once the merge's checks passed (an `owner_requested` hold). */
export function isSignoffHold(status: SliceStatus): boolean {
  return status.kind === 'waiting_owner' && status.code === 'owner_requested'
    && CHECKS_SIGNOFF_PREFIXES.some((prefix) => status.reason.startsWith(prefix));
}

/**
 * The engine's sentences for a merge held because the build fails its tests (once rebased, or after its repairs ran
 * out); the other `merge_failed` holds (a clash, an empty build, a push or pull request error) are not about checks.
 */
const CHECKS_FAILING_HOLD = /^The build (?:still )?fails (?:its tests|the project['’]s checks)\b/i;

/**
 * What a slice's badge says: live merge progress in place of "Running", the sign-off pause after the merge's checks
 * passed, and "Checks still failing" for a merge held on failing tests.
 */
export function statusWords(status: SliceStatus, mergeActivity?: MergeActivity): string {
  if (status.kind === 'building' && mergeActivity !== undefined) return mergeActivityLabel(mergeActivity);
  if (isSignoffHold(status)) return SIGNOFF_WORD;
  return status.kind === 'waiting_owner' && status.code === 'merge_failed' && CHECKS_FAILING_HOLD.test(status.reason)
    ? 'Checks still failing' : status.label;
}

type Counts = ScopeMilestone['stateCounts'];
type StatusKind = SliceStatus['kind'];
/** A milestone's slices by where they stand, in the words of the slice badges; `running` counts retrying slices too. */
const BREAKDOWN: readonly { readonly key: Exclude<keyof Counts, 'total'>; readonly word: string; readonly kind: StatusKind }[] = [
  { key: 'planned', word: 'planned', kind: 'planned' },
  { key: 'queued', word: 'queued', kind: 'queued' },
  { key: 'active', word: 'running', kind: 'building' },
  { key: 'waitingOwner', word: 'need you', kind: 'waiting_owner' },
  { key: 'held', word: 'held', kind: 'held' },
  { key: 'stopped', word: 'stopped', kind: 'stopped' },
  { key: 'completed', word: 'merged', kind: 'merged' },
  { key: 'released', word: 'released', kind: 'released' },
];

/** The non-zero parts of a milestone's live status counts, in lifecycle order. */
export function stateBreakdown(counts: Counts): readonly { readonly label: string; readonly kind: StatusKind }[] {
  return BREAKDOWN.flatMap(({ key, word, kind }) => {
    const n = counts[key] ?? 0;
    return n > 0 ? [{ label: `${n} ${word}`, kind }] : [];
  });
}
