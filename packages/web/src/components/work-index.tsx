import { isDone, sliceStatusOf, type MergeActivity, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { createContext } from 'react';
import type { TypedViewEntry } from '../transport/react';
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

type PullView = TypedViewEntry<'pullSummary'>;
type Pull = Extract<PullView, { status: 'ready' }>['value']['pulls'][number];
type Link = Pick<Slice, 'prNumber' | 'prState' | 'prUrl'> & (Pick<Slice, 'sliceId' | 'relatedPrNumber'> | Pick<Milestone, 'milestoneId'>);

const CHECKS = {
  SUCCESS: 'Checks passed', FAILURE: 'Checks failed', ERROR: 'Checks errored',
  EXPECTED: 'Checks expected', PENDING: 'Checks pending', NONE: 'No checks',
};
const REVIEW = { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review required' };

function threadWords({ openThreads: count, threadsPartial }: Pull): string {
  if (count === null) return 'Threads unknown';
  if (threadsPartial) return `${count}+ open threads`;
  return `${count} open thread${count === 1 ? '' : 's'}`;
}

function openWords(row: Pull): string {
  return [
    'Open', row.checks ? CHECKS[row.checks] : row.ciFailed ? 'Checks failed' : 'Checks unknown',
    row.review ? REVIEW[row.review] : row.reviewActivity ? 'Review activity' : 'Review unknown',
    row.conflicting === null ? 'Conflict unknown' : row.conflicting ? 'Conflict' : 'No conflicts',
    threadWords(row),
    (row.checksPartial || row.activityPartial || row.threadsPartial) && 'Partial',
  ].filter(Boolean).join(' · ');
}

interface PullDisplay { words: string; state: Slice['prState'] }

/** Fixes refer to the owner's PR, even after a push gives the fix its own copy of the URL. */
const relatedFix = (link: Link) => 'sliceId' in link && link.relatedPrNumber != null && link.relatedPrNumber === link.prNumber;

function matchesPull(row: Pull, link: Link, related: boolean): boolean {
  const url = `https://github.com/${row.repo}/pull/${row.prNumber}`;
  if (link.prUrl && link.prUrl.toLowerCase() !== url.toLowerCase()) return false;
  if (related) return true;
  return 'sliceId' in link
    ? row.prKind === 'slice' && row.localId === link.sliceId
    : row.prKind === 'milestone' && row.localId === link.milestoneId;
}

function liveDisplay(row: Pull): PullDisplay {
  const prefix = row.stale ? 'Stale · ' : '';
  switch (row.state) {
    case 'OPEN': return { words: prefix + openWords(row), state: 'open' };
    case 'MERGED': return { words: prefix + 'Merged', state: 'merged' };
    case 'CLOSED': return { words: prefix + 'Closed', state: 'closed' };
    case 'GONE': return { words: prefix + 'Unavailable', state: null };
    case null: return { words: prefix + 'Unknown', state: null };
  }
}

export function pullIndex(view: PullView) {
  const summary = view.status === 'ready' ? view.value : null;
  const rows = new Map(summary?.pulls.map(row => [row.prNumber, row]));
  return (link: Link): PullDisplay => {
    const related = relatedFix(link);
    const display = (words: string, state: Slice['prState'] = null) => ({
      words: related ? `Related fix · ${words}` : words, state,
    });
    if (link.prState === 'merged') return display('Merged', 'merged');
    if (link.prState === 'closed') return display('Closed', 'closed');
    if (!summary) return display(view.status === 'loading' ? 'Checking…' : 'Unavailable');
    if (summary.repo === null) return display('Tracking off');
    const row = link.prNumber == null ? undefined : rows.get(link.prNumber);
    if (!row || row.repo !== summary.repo || !matchesPull(row, link, related)) {
      return display(summary.partial ? 'Partial · Status unknown' : 'Unknown');
    }
    const { words, state } = liveDisplay(row);
    return display(words, state);
  };
}

export const PullContext = createContext(pullIndex({ status: 'loading' }));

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

export function milestoneProgress({ slices }: Milestone) {
  const complete = slices.filter(slice => isDone(statusOf(slice))).length;
  return { complete, total: slices.length, label: `${complete}/${slices.length} complete` };
}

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
interface LocalCue { readonly text: string; readonly tone: Tone }
type Cue = LocalCue | { readonly tone: 'pull'; readonly link: string; readonly state?: Slice['prState']; readonly local: LocalCue | null };

function plannedCue({ slice, milestone }: Entry, entries: PlanIndex['entries']): LocalCue | null {
  const [first, ...more] = openDepsOf(slice, entries);
  if (first === undefined) return isReady(slice, entries) ? { text: 'Ready', tone: 'ready' } : null;
  return { text: `Waits on ${first.milestone.milestoneId === milestone.milestoneId ? first.code : first.place}${more.length === 0 ? '' : ` +${more.length}`}`, tone: 'quiet' };
}

/** A related fix or parent reference identifies a PR without claiming that this slice landed in it. */
export function cueOf(entry: Entry, index: PlanIndex, lookup: ReturnType<typeof pullIndex>): Cue | null {
  const local = localCue(entry, index);
  const { slice, milestone } = entry;
  if (slice.prNumber != null || slice.prUrl) {
    const { words, state } = lookup(slice);
    const link = slice.prUrl ? words : `#${slice.prNumber} · ${words}`;
    return { tone: 'pull', link, state, local };
  }
  if (slice.relatedPrNumber != null) return { tone: 'pull', link: `Related fix · #${slice.relatedPrNumber}`, local };
  if (milestone.prNumber != null) return { tone: 'pull', link: `Milestone PR #${milestone.prNumber}`, local };
  return local;
}

function localCue(entry: Entry, index: PlanIndex): LocalCue | null {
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
  if (cue.tone !== 'pull') return <span className={CUE_TONE[cue.tone]}>{cue.text}</span>;
  const { link, local } = cue;
  return (
    <span className="flex max-w-48 flex-col whitespace-normal wrap-anywhere tabular-nums md:max-w-28 lg:max-w-36">
      {local && local.tone !== 'step' && <span className={CUE_TONE[local.tone]}>{local.text}</span>}
      <span>{link}</span>
    </span>
  );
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
  if (status.kind === 'merged' && cue?.tone === 'pull') return 'Complete locally';
  const words = slotWaitLabel(live?.waitingFor, status) ?? statusWords(status, live?.mergeActivity);
  const local = cue?.tone === 'pull' ? cue.local : cue;
  return local?.tone === 'step' && words === status.label ? `${words} · ${local.text}` : words;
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
