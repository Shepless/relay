import { isDone, sliceStatusOf, type MergeActivity, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { WorkTypeLabel, workTypeFromSlug, type StatusTone } from './relay/Status';
import { statusWords } from './roadmap-card-model';
import { duration, slotWaitLabel } from './SliceStepTrack';

/**
 * The index of the plan the Work screen and its Roadmap share: each slice's place and status, its open dependencies and
 * its queue position; also the status lanes the filters group by.
 */

export type Plan = RpcOutput<'roadmap.get'>;
export type Milestone = Plan['milestones'][number];
type Slice = Milestone['slices'][number];

/** A slice with its milestone, its place on the roadmap and its status: `code` is its position in the milestone, `place` adds the milestone (`M6 · 03`). */
export interface Entry {
  readonly slice: Slice;
  readonly milestone: Milestone;
  readonly code: string;
  readonly place: string;
  readonly status: SliceStatus;
}

export interface PlanIndex {
  readonly entries: ReadonlyMap<SliceId, Entry>;
  /** Each queued, unheld slice's place in the build queue (1 is next), in the coordinator's order: its queue place, then oldest update. */
  readonly queue: ReadonlyMap<SliceId, number>;
}

/** A plan slice's one display status, from `sliceStatusOf`; its queue position when the caller knows it. */
export const statusOf = (slice: Slice, queuePosition?: number): SliceStatus =>
  sliceStatusOf(slice, queuePosition === undefined ? {} : { queuePosition });

/** A queued slice's queue place; one without a place (queued before places were kept) goes first, as SQLite sorts NULLs in the coordinator's `ORDER BY queued_seq`. */
const queueOrder = (slice: Slice): number => slice.queuedSeq ?? -1;

/** Built once per plan, so nothing below searches the plan or works out a status per slice again. */
export function indexOf(plan: Plan | null): PlanIndex {
  const placed: Omit<Entry, 'status'>[] = [];
  for (const milestone of plan?.milestones ?? []) {
    milestone.slices.forEach((slice, at) => {
      const code = String(at + 1).padStart(2, '0');
      placed.push({ slice, milestone, code, place: `${milestone.code ?? milestone.title} · ${code}` });
    });
  }
  // as the coordinator starts them: by queue place, then oldest update; the sort is stable, so ties keep roadmap order
  const queued = placed
    .filter(({ slice }) => sliceStatusOf(slice).kind === 'queued')
    .sort((a, b) => queueOrder(a.slice) - queueOrder(b.slice) || (a.slice.updatedAt ?? 0) - (b.slice.updatedAt ?? 0));
  const queue = new Map(queued.map(({ slice }, at) => [slice.sliceId, at + 1]));
  const entries = new Map(placed.map((entry) => [entry.slice.sliceId, { ...entry, status: statusOf(entry.slice, queue.get(entry.slice.sliceId)) }]));
  return { entries, queue };
}

/** What the plan says of a slice for its detail: its place, the slices it waits on (each a `SliceDep`), its queue position. */
export function sliceDetailOf(index: PlanIndex, sliceId: SliceId) {
  const entry = index.entries.get(sliceId);
  const deps = (entry?.slice.deps ?? []).flatMap((dep) => {
    const found = index.entries.get(dep);
    return found === undefined ? [] : [{ sliceId: dep, place: found.place, status: found.status }];
  });
  return { place: entry?.place, deps, queuePosition: index.queue.get(sliceId) };
}

/** The slices a planned slice still waits on, in its own order; one outside the roadmap cannot be shown and is left out. */
const openDepsOf = (slice: Slice, entries: PlanIndex['entries']): readonly Entry[] =>
  slice.deps.flatMap((dep) => {
    const entry = entries.get(dep);
    return entry === undefined || isDone(entry.status) ? [] : [entry];
  });

/** What `Build ready` would queue: planned, unheld, and every dependency merged (one outside the roadmap never is). */
export const isReady = (slice: Slice, entries: PlanIndex['entries']): boolean =>
  statusOf(slice).kind === 'planned' && slice.deps.every((dep) => {
    const entry = entries.get(dep);
    return entry !== undefined && isDone(entry.status);
  });

export const ago = (at: number): string => `${duration(Date.now() - at)} ago`;

type Tone = 'step' | 'ready' | 'quiet';
interface Cue { readonly text: string; readonly tone: Tone }

function plannedCue({ slice, milestone }: Entry, entries: PlanIndex['entries']): Cue | null {
  const [first, ...more] = openDepsOf(slice, entries);
  if (first === undefined) return isReady(slice, entries) ? { text: 'Ready', tone: 'ready' } : null;
  return { text: `Waits on ${first.milestone.milestoneId === milestone.milestoneId ? first.code : first.place}${more.length === 0 ? '' : ` +${more.length}`}`, tone: 'quiet' };
}

/**
 * The one thing a slice's card or row adds to its status, never the status again: the step it is on or stopped at,
 * its queue position, what it waits on, that it is ready, or when it merged. A hold says all it has in its status.
 */
export function cueOf(entry: Entry, index: PlanIndex): Cue | null {
  const { slice, status } = entry;
  switch (status.kind) {
    case 'building':
    case 'retrying': return slice.currentStep === null ? null : { text: slice.currentStep, tone: 'step' };
    case 'stopped': return slice.currentStep === null ? null : { text: `at ${slice.currentStep}`, tone: 'quiet' };
    case 'queued': return status.queuePosition === null ? null : { text: `#${status.queuePosition} in queue`, tone: 'quiet' };
    case 'planned': return plannedCue(entry, index.entries);
    case 'merged':
    case 'released': return slice.updatedAt === undefined ? null : { text: ago(slice.updatedAt), tone: 'quiet' };
    default: return null;
  }
}

const CUE_TONE: Readonly<Record<Tone, string>> = { step: 'text-primary', ready: 'text-success', quiet: '' };

export function CueText({ cue }: { readonly cue: Cue }) {
  return <span className={CUE_TONE[cue.tone]}>{cue.text}</span>;
}

/** A slice's work type with its workflow's own name when it is a custom one: the filters have no workflow list to name it from. */
export function SliceWorkType({ slug }: { readonly slug: string }) {
  const type = workTypeFromSlug(slug);
  return <WorkTypeLabel type={type} {...(type === 'custom' ? { label: slug } : {})} />;
}

/** What the live `workRail` adds to a running slice's status word. */
interface LiveStatus {
  readonly mergeActivity?: MergeActivity | undefined;
  readonly waitingFor?: Parameters<typeof slotWaitLabel>[0];
}

/**
 * The status word of a slice: a wait for a Resource Governor slot first (as on cards and the Lead rail), then the live
 * merge phase, the sign-off pause or failing checks in place of the generic word, else the step it is on while it runs
 * or retries (`Running · build`).
 */
export function statusText(status: SliceStatus, cue: Cue | null, live?: LiveStatus): string {
  const words = slotWaitLabel(live?.waitingFor, status) ?? statusWords(status, live?.mergeActivity);
  return cue?.tone === 'step' && words === status.label ? `${words} · ${cue.text}` : words;
}

export type LaneId = 'needs' | 'running' | 'held' | 'queued' | 'planned' | 'done';
interface Lane {
  readonly id: LaneId;
  readonly label: string;
  readonly tone: StatusTone;
  /** The status kinds the lane holds: every kind is in exactly one lane. */
  readonly kinds: readonly [SliceStatus['kind'], ...SliceStatus['kind'][]];
}
// what needs the owner first, then what moves, then what waits; the lane of one status says it in the same word as its badge
export const LANES: readonly Lane[] = [
  { id: 'needs', label: 'Needs you', tone: 'needs_user', kinds: ['waiting_owner'] },
  { id: 'running', label: 'In progress', tone: 'building', kinds: ['building', 'retrying'] },
  { id: 'held', label: 'Held', tone: 'held', kinds: ['held', 'stopped'] },
  { id: 'queued', label: 'Queued', tone: 'queued', kinds: ['queued'] },
  { id: 'planned', label: 'Planned', tone: 'planned', kinds: ['planned'] },
  { id: 'done', label: 'Done', tone: 'completed', kinds: ['merged', 'released'] },
];
const LANE_OF = Object.fromEntries(LANES.flatMap((lane) => lane.kinds.map((kind) => [kind, lane]))) as Readonly<Record<SliceStatus['kind'], Lane>>;

/** The lane a status kind belongs to, by its id: the grouping the filters use. */
export const laneOf = (kind: SliceStatus['kind']): LaneId => LANE_OF[kind].id;
