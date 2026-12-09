import { isDone, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { duration } from './SliceStepTrack';
import { SliceStatusBadge } from '../ui/status-badge';
import { WorkTypeBadge } from '../ui/work-type-badge';

/**
 * The Board: every slice of the roadmap in one vertical swimlane by its status (`Needs you`, only while something
 * does, then Planned → Queued → Running → `Held`, only while something is, → Done), each card saying the one thing
 * its lane does not. Also the index of the plan the Work screen and its Roadmap share: each slice's place and status,
 * its open dependencies and its queue position.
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

/** The slices a planned slice still waits on, in its own order; one outside the roadmap cannot be shown and is left out. */
export const openDepsOf = (slice: Slice, entries: PlanIndex['entries']): readonly Entry[] =>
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

const TONE: Readonly<Record<Tone, string>> = {
  step: 'rounded-full bg-primary/12 px-2 py-0.5 text-primary animate-pulse motion-reduce:animate-none',
  ready: 'text-success',
  quiet: 'text-muted-foreground',
};

export function CueText({ cue, className }: { readonly cue: Cue; readonly className?: string }) {
  return <span className={cn('shrink-0 font-mono text-[11px]', TONE[cue.tone], className)}>{cue.text}</span>;
}

export const PILL = 'rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground';

type LaneId = 'needs' | 'planned' | 'queued' | 'running' | 'held' | 'done';
interface Lane {
  readonly id: LaneId;
  readonly label: string;
  readonly empty: string;
  /** The status kinds the lane holds: every kind is in exactly one lane. */
  readonly kinds: readonly SliceStatus['kind'][];
  /** Shown only while it holds a slice. */
  readonly whenAny?: true;
}
// the lane of one status says it in the same word as its badge
const LANES: readonly Lane[] = [
  { id: 'needs', label: 'Needs you', empty: '', kinds: ['waiting_owner'], whenAny: true },
  { id: 'planned', label: 'Planned', empty: 'Nothing planned', kinds: ['planned'] },
  { id: 'queued', label: 'Queued', empty: 'Nothing queued', kinds: ['queued'] },
  { id: 'running', label: 'Running', empty: 'Nothing running', kinds: ['building', 'retrying'] },
  { id: 'held', label: 'Held', empty: '', kinds: ['held', 'stopped'], whenAny: true },
  { id: 'done', label: 'Done', empty: 'Nothing merged yet', kinds: ['merged', 'released'] },
];
const LANE_OF = Object.fromEntries(LANES.flatMap((lane) => lane.kinds.map((kind) => [kind, lane]))) as Readonly<Record<SliceStatus['kind'], Lane>>;
/** The kinds a lane's label already says: Planned, Queued, Running and Merged; a Needs you or Held card names its hold. */
const SAID_BY_LANE = new Set<SliceStatus['kind']>(['planned', 'queued', 'building', 'merged']);
const DONE_SHOWN = 4;

/** Each slice in exactly one lane by its status, in roadmap order; Queued in queue order; Done newest first. */
function lanesOf(index: PlanIndex): Readonly<Record<LaneId, Entry[]>> {
  const lanes: Record<LaneId, Entry[]> = { needs: [], planned: [], queued: [], running: [], held: [], done: [] };
  for (const entry of index.entries.values()) lanes[LANE_OF[entry.status.kind].id].push(entry);
  lanes.queued.sort((a, b) => (index.queue.get(a.slice.sliceId) ?? 0) - (index.queue.get(b.slice.sliceId) ?? 0));
  // newest merge first; without update times, later in the roadmap first (the sort is stable)
  lanes.done.reverse().sort((a, b) => (b.slice.updatedAt ?? 0) - (a.slice.updatedAt ?? 0));
  return lanes;
}

interface WorkBoardProps {
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
}

/** Lanes side by side from `md` (the board scrolls sideways, never the page); stacked below it. */
export function WorkBoard({ index, onOpen }: WorkBoardProps) {
  const lanes = useMemo(() => lanesOf(index), [index]);
  const [allDone, setAllDone] = useState(false);
  const shown = LANES.filter((lane) => lane.whenAny === undefined || lanes[lane.id].length > 0);
  return (
    <div className="flex min-h-0 flex-1 gap-3 max-md:flex-col md:snap-x md:overflow-x-auto md:pb-1">
      {shown.map((lane) => {
        const entries = lanes[lane.id];
        const clipped = lane.id === 'done' && !allDone ? entries.slice(0, DONE_SHOWN) : entries;
        return (
          <section
            key={lane.id}
            aria-label={lane.label}
            className={cn(
              'flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card/40 md:max-h-[calc(100dvh-9rem)] md:min-w-[270px] md:flex-1 md:snap-start',
              lane.id === 'needs' && 'border-t-2 border-t-primary/70 bg-primary/[.04]',
            )}
          >
            <h2 className="flex items-center gap-2 border-b border-border bg-card/70 px-3 py-2.5 text-xs font-semibold">
              {lane.label}<span className="rounded-md bg-muted px-1.5 font-mono text-[11px] font-normal text-muted-foreground">{entries.length}</span>
            </h2>
            <div className="flex flex-col gap-2 p-2.5 md:flex-1 md:overflow-y-auto">
              {entries.length === 0 && <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">{lane.empty}</p>}
              {clipped.map((entry) => <BoardCard key={entry.slice.sliceId} entry={entry} cue={cueOf(entry, index)} onOpen={onOpen} />)}
              {clipped.length < entries.length && (
                <Button size="sm" variant="ghost" className="cursor-pointer self-start" onClick={() => setAllDone(true)}>Show all {entries.length}</Button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function BoardCard({ entry, cue, onOpen }: { readonly entry: Entry; readonly cue: Cue | null; readonly onOpen: (sliceId: SliceId) => void }) {
  const { slice, place, status } = entry;
  return (
    <button
      type="button"
      data-slice={slice.sliceId}
      onClick={() => onOpen(slice.sliceId)}
      className="flex cursor-pointer flex-col gap-2 rounded-lg border border-border bg-card p-3 text-left transition-colors outline-none hover:border-muted-foreground/60 focus-visible:outline-2 focus-visible:outline-ring/60"
    >
      <span className="text-[13px] font-medium break-words">{slice.title}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <WorkTypeBadge slug={slice.workflowSlug} />
        <span className={PILL}>{place}</span>
        {!SAID_BY_LANE.has(status.kind) && <SliceStatusBadge status={status} />}
        {cue !== null && <CueText cue={cue} className="ml-auto" />}
      </span>
    </button>
  );
}
