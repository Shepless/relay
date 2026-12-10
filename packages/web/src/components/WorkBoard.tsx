import { isDone, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { SliceStatusBadge } from '../ui/status-badge';
import { SliceStatusDot, StatusDot } from '../ui/status-dot';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { WorkTypeBadge, WorkTypeIcon } from '../ui/work-type-badge';
import { duration } from './SliceStepTrack';

/**
 * The Board: every slice of the roadmap in one swimlane by its status (`Needs you`, only while something does, then
 * In progress → `Held`, only while something is, → Queued → Planned → Done), each card saying the one thing its lane
 * does not; on a phone, one lane at a time. Also the index of the plan the Work screen and its Roadmap share: each slice's place and status,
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

type LaneId = 'needs' | 'running' | 'held' | 'queued' | 'planned' | 'done';
interface Lane {
  readonly id: LaneId;
  readonly label: string;
  readonly empty: string;
  /** The status kinds the lane holds: every kind is in exactly one lane. */
  readonly kinds: readonly [SliceStatus['kind'], ...SliceStatus['kind'][]];
  /** Shown only while it holds a slice. */
  readonly whenAny?: true;
}
// what needs the owner first, then what moves, then what waits; the lane of one status says it in the same word as its badge
const LANES: readonly Lane[] = [
  { id: 'needs', label: 'Needs you', empty: '', kinds: ['waiting_owner'], whenAny: true },
  { id: 'running', label: 'In progress', empty: 'Nothing running', kinds: ['building', 'retrying'] },
  { id: 'held', label: 'Held', empty: '', kinds: ['held', 'stopped'], whenAny: true },
  { id: 'queued', label: 'Queued', empty: 'Nothing queued', kinds: ['queued'] },
  { id: 'planned', label: 'Planned', empty: 'Nothing planned', kinds: ['planned'] },
  { id: 'done', label: 'Done', empty: 'Nothing merged yet', kinds: ['merged', 'released'] },
];
const LANE_OF = Object.fromEntries(LANES.flatMap((lane) => lane.kinds.map((kind) => [kind, lane]))) as Readonly<Record<SliceStatus['kind'], Lane>>;
/** The kinds a lane's label already says: Planned, Queued, In progress (running) and Done (merged); a Needs you or Held card names its hold. */
const SAID_BY_LANE = new Set<SliceStatus['kind']>(['planned', 'queued', 'building', 'merged']);
const DONE_SHOWN = 4;

/** Each slice in exactly one lane by its status, in roadmap order; Queued in queue order; Done newest first. */
function lanesOf(index: PlanIndex): Readonly<Record<LaneId, Entry[]>> {
  const lanes: Record<LaneId, Entry[]> = { needs: [], running: [], held: [], queued: [], planned: [], done: [] };
  for (const entry of index.entries.values()) lanes[LANE_OF[entry.status.kind].id].push(entry);
  lanes.queued.sort((a, b) => (index.queue.get(a.slice.sliceId) ?? 0) - (index.queue.get(b.slice.sliceId) ?? 0));
  // newest merge first; without update times, later in the roadmap first (the sort is stable)
  lanes.done.reverse().sort((a, b) => (b.slice.updatedAt ?? 0) - (a.slice.updatedAt ?? 0));
  return lanes;
}

interface WorkBoardProps {
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
  /** Given while the owner's filters narrow the board: an empty lane then offers to clear them. */
  readonly onClearFilters?: (() => void) | undefined;
}

/** Lanes side by side from `md` (the board scrolls sideways, never the page); below it one lane at a time, picked from a pill strip. */
export function WorkBoard({ index, onOpen, onClearFilters }: WorkBoardProps) {
  const lanes = useMemo(() => lanesOf(index), [index]);
  const phone = useMediaQuery(BELOW_MD);
  const [allDone, setAllDone] = useState(false);
  const shown = LANES.filter((lane) => lane.whenAny === undefined || lanes[lane.id].length > 0);
  const body = (lane: Lane, card: (entry: Entry) => ReactNode) => (
    <LaneCards lane={lane} entries={lanes[lane.id]} clip={lane.id === 'done' && !allDone} card={card} onShowAll={() => setAllDone(true)} onClearFilters={onClearFilters} />
  );
  if (phone) return <PhoneBoard lanes={lanes} shown={shown} body={(lane) => body(lane, (entry) => <PhoneCard key={entry.slice.sliceId} entry={entry} cue={cueOf(entry, index)} onOpen={onOpen} />)} />;
  return (
    <div className="flex min-h-0 flex-1 gap-3 md:snap-x md:overflow-x-auto md:pb-1">
      {shown.map((lane) => (
        <section
          key={lane.id}
          aria-label={lane.label}
          className={cn(
            'flex max-h-[calc(100dvh-9rem)] min-w-[270px] flex-1 snap-start flex-col overflow-hidden rounded-xl border border-border bg-card/40',
            lane.id === 'needs' && 'border-t-2 border-t-primary/70 bg-primary/[.04]',
          )}
        >
          <h2 className="flex items-center gap-2 border-b border-border bg-card/70 px-3 py-2.5 text-xs font-semibold">
            <SliceStatusDot kind={lane.kinds[0]} />
            {lane.label}<span className="rounded-md bg-muted px-1.5 font-mono text-[11px] font-normal text-muted-foreground">{lanes[lane.id].length}</span>
          </h2>
          <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {body(lane, (entry) => <BoardCard key={entry.slice.sliceId} entry={entry} cue={cueOf(entry, index)} onOpen={onOpen} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

interface LaneCardsProps {
  readonly lane: Lane;
  readonly entries: readonly Entry[];
  /** Shows only the newest few, with a way to show the rest. */
  readonly clip: boolean;
  readonly card: (entry: Entry) => ReactNode;
  readonly onShowAll: () => void;
  readonly onClearFilters: (() => void) | undefined;
}

/** A lane's cards, or why it has none: its quiet empty line, and a way out while filters empty it. */
function LaneCards({ lane, entries, clip, card, onShowAll, onClearFilters }: LaneCardsProps) {
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground">
        <p>{onClearFilters === undefined ? lane.empty : `${lane.empty} that matches your filters`}</p>
        {onClearFilters !== undefined && <Button size="sm" variant="outline" className="cursor-pointer" onClick={onClearFilters}>Clear filters</Button>}
      </div>
    );
  }
  const clipped = clip ? entries.slice(0, DONE_SHOWN) : entries;
  return (
    <>
      {clipped.map(card)}
      {clipped.length < entries.length && <Button size="sm" variant="ghost" className="cursor-pointer self-start" onClick={onShowAll}>Show all {entries.length}</Button>}
    </>
  );
}

interface PhoneBoardProps {
  readonly lanes: Readonly<Record<LaneId, readonly Entry[]>>;
  readonly shown: readonly Lane[];
  readonly body: (lane: Lane) => ReactNode;
}

/** One spacious lane at a time: a pill strip that scrolls sideways inside itself only, opening on the first lane with work. */
function PhoneBoard({ lanes, shown, body }: PhoneBoardProps) {
  const [picked, setPicked] = useState<LaneId | null>(null);
  // a picked lane that has since gone (Needs you or Held emptied) falls back like a first visit
  const current = shown.find((lane) => lane.id === picked) ?? shown.find((lane) => lanes[lane.id].length > 0) ?? shown[0];
  if (current === undefined) return null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div role="tablist" aria-label="Board lanes" className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 [scrollbar-width:none]">
        {shown.map((lane) => {
          const selected = lane.id === current.id;
          return (
            <Button
              key={lane.id}
              role="tab"
              aria-selected={selected}
              variant="outline"
              className={cn('h-9 shrink-0 cursor-pointer rounded-full px-3.5 text-muted-foreground', selected && 'border-foreground bg-foreground text-background hover:bg-foreground/90 hover:text-background')}
              onClick={() => setPicked(lane.id)}
            >
              {lane.id === 'needs' && <StatusDot tone="needs_user" size="xs" />}
              {lane.label}<span className="font-mono text-[11px] opacity-75">{lanes[lane.id].length}</span>
            </Button>
          );
        })}
      </div>
      <section role="tabpanel" aria-label={current.label} className="flex flex-col gap-2.5">{body(current)}</section>
    </div>
  );
}

interface CardProps {
  readonly entry: Entry;
  readonly cue: Cue | null;
  readonly onOpen: (sliceId: SliceId) => void;
}

const CARD = 'flex cursor-pointer flex-col rounded-lg border border-border bg-card text-left transition-colors outline-none hover:border-muted-foreground/60 focus-visible:outline-2 focus-visible:outline-ring/60';

function BoardCard({ entry, cue, onOpen }: CardProps) {
  const { slice, place, status } = entry;
  return (
    <button type="button" data-slice={slice.sliceId} onClick={() => onOpen(slice.sliceId)} className={cn(CARD, 'gap-2 p-3')}>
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

/** A phone card: its type and title, then its status and one muted cue (its place, and what its lane would add). */
function PhoneCard({ entry, cue, onOpen }: CardProps) {
  const { slice, place, status } = entry;
  return (
    <button type="button" data-slice={slice.sliceId} onClick={() => onOpen(slice.sliceId)} className={cn(CARD, 'gap-2.5 rounded-xl p-3.5')}>
      <span className="flex min-w-0 items-start gap-2.5">
        <WorkTypeIcon slug={slice.workflowSlug} size="md" />
        <span className="line-clamp-2 min-w-0 text-sm font-medium break-words">{slice.title}</span>
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <SliceStatusBadge status={status} />
        <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">{cue === null ? place : `${place} · ${cue.text}`}</span>
      </span>
    </button>
  );
}
