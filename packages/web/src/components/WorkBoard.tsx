import { isDone, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useMemo, useState, type ReactNode } from 'react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Button } from './relay/Button';
import { Icon } from './relay/Icon';
import { Pills } from './relay/Extras';
import { MobileBody } from './relay/Mobile';
import { Card, EmptyState } from './relay/Panel';
import { SLICE_STATUS_TONE, SliceStatusDot, StatusBadge, StatusDot, StatusIcon, WorkTypeLabel, workTypeFromSlug, type StatusTone } from './relay/Status';
import { duration } from './SliceStepTrack';

/**
 * The Board: every slice of the roadmap in one swimlane by its status (`Needs you`, only while something does, then
 * In progress → `Held`, only while something is, → Queued → Planned → Done), each card saying the one thing its lane
 * does not; on a phone, one lane at a time from `Pills`. The Work screen puts the desktop lanes on a `CanvasPage`. Also the index of the plan the Work screen and its Roadmap share: each slice's place and status,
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

/** A slice's work type with its workflow's own name when it is a custom one: the Board and filters have no workflow list to name it from. */
export function SliceWorkType({ slug }: { readonly slug: string }) {
  const type = workTypeFromSlug(slug);
  return <WorkTypeLabel type={type} {...(type === 'custom' ? { label: slug } : {})} />;
}

/** The status word of a slice, with the step it is on while it runs or retries: `Running · build`. */
export const statusText = (status: SliceStatus, cue: Cue | null): string => (cue?.tone === 'step' ? `${status.label} · ${cue.text}` : status.label);

export type LaneId = 'needs' | 'running' | 'held' | 'queued' | 'planned' | 'done';
interface Lane {
  readonly id: LaneId;
  readonly label: string;
  readonly empty: string;
  readonly tone: StatusTone;
  /** The status kinds the lane holds: every kind is in exactly one lane. */
  readonly kinds: readonly [SliceStatus['kind'], ...SliceStatus['kind'][]];
  /** Shown only while it holds a slice. */
  readonly whenAny?: true;
}
// what needs the owner first, then what moves, then what waits; the lane of one status says it in the same word as its badge
export const LANES: readonly Lane[] = [
  { id: 'needs', label: 'Needs you', empty: '', tone: 'needs_user', kinds: ['waiting_owner'], whenAny: true },
  { id: 'running', label: 'In progress', empty: 'Nothing running', tone: 'building', kinds: ['building', 'retrying'] },
  { id: 'held', label: 'Held', empty: '', tone: 'held', kinds: ['held', 'stopped'], whenAny: true },
  { id: 'queued', label: 'Queued', empty: 'Nothing queued', tone: 'queued', kinds: ['queued'] },
  { id: 'planned', label: 'Planned', empty: 'Nothing planned', tone: 'planned', kinds: ['planned'] },
  { id: 'done', label: 'Done', empty: 'Nothing merged yet', tone: 'completed', kinds: ['merged', 'released'] },
];
const LANE_OF = Object.fromEntries(LANES.flatMap((lane) => lane.kinds.map((kind) => [kind, lane]))) as Readonly<Record<SliceStatus['kind'], Lane>>;
/** The kinds a lane's label already says: Planned, Queued, In progress (running) and Done (merged); a Needs you or Held card names its hold. */
const SAID_BY_LANE = new Set<SliceStatus['kind']>(['planned', 'queued', 'building', 'merged']);
const DONE_SHOWN = 4;

/** The lane a status kind belongs to, by its id: the one grouping the Board and the filters share. */
export const laneOf = (kind: SliceStatus['kind']): LaneId => LANE_OF[kind].id;

/** Each slice in exactly one lane by its status, in roadmap order; Queued in queue order; Done newest first. */
function lanesOf(index: PlanIndex): Readonly<Record<LaneId, Entry[]>> {
  const lanes: Record<LaneId, Entry[]> = { needs: [], running: [], held: [], queued: [], planned: [], done: [] };
  for (const entry of index.entries.values()) lanes[laneOf(entry.status.kind)].push(entry);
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

/**
 * Lanes 280 wide side by side from `md` (they scroll and snap sideways inside their canvas, never the page); below it
 * the lane `Pills` and one lane's cards at a time.
 */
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
    <div className="flex h-full scroll-pl-3 snap-x gap-3 overflow-x-auto p-3">
      {shown.map((lane) => (
        <section
          key={lane.id}
          aria-label={lane.label}
          className={cn('flex h-full w-rail-list shrink-0 snap-start flex-col overflow-hidden rounded-lg border bg-card/40', lane.id === 'needs' ? 'border-warning/35' : 'border-border')}
        >
          <h2 className="m-0 flex h-11 shrink-0 items-center gap-2 px-3 text-sm font-semibold">
            <StatusIcon tone={lane.tone} size={14} animate={false} />
            {lane.label}
            <span className="text-xs font-medium tabular-nums text-muted-foreground">{lanes[lane.id].length}</span>
          </h2>
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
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
      <>
        <EmptyState size="inline" description={onClearFilters === undefined ? lane.empty : `${lane.empty} that matches your filters`} />
        {onClearFilters !== undefined && <Button size="sm" onClick={onClearFilters}>Clear filters</Button>}
      </>
    );
  }
  const clipped = clip ? entries.slice(0, DONE_SHOWN) : entries;
  return (
    <>
      {clipped.map(card)}
      {clipped.length < entries.length && <Button size="sm" variant="ghost" className="self-start" onClick={onShowAll}>Show all {entries.length}</Button>}
    </>
  );
}

interface PhoneBoardProps {
  readonly lanes: Readonly<Record<LaneId, readonly Entry[]>>;
  readonly shown: readonly Lane[];
  readonly body: (lane: Lane) => ReactNode;
}

/** One lane at a time: a `Pills` strip that scrolls sideways inside itself only, opening on the first lane with work. */
function PhoneBoard({ lanes, shown, body }: PhoneBoardProps) {
  const [picked, setPicked] = useState<LaneId | null>(null);
  // a picked lane that has since gone (Needs you or Held emptied) falls back like a first visit
  const current = shown.find((lane) => lane.id === picked) ?? shown.find((lane) => lanes[lane.id].length > 0) ?? shown[0];
  if (current === undefined) return null;
  return (
    <>
      <div className="shrink-0 border-b border-border px-4 py-2.5">
        <Pills
          aria-label="Board lanes"
          value={current.id}
          onValueChange={(id) => setPicked(id as LaneId)}
          items={shown.map((lane) => ({ value: lane.id, label: lane.label, count: lanes[lane.id].length, leading: <StatusDot tone={lane.tone} /> }))}
        />
      </div>
      <MobileBody>
        <section aria-label={current.label} className="flex flex-col gap-3">{body(current)}</section>
      </MobileBody>
    </>
  );
}

interface CardProps {
  readonly entry: Entry;
  readonly cue: Cue | null;
  readonly onOpen: (sliceId: SliceId) => void;
}

/** Every card keeps its dot even when the lane already names its status. */
function CardBadge({ entry: { status }, cue }: Pick<CardProps, 'entry' | 'cue'>) {
  const dot = <SliceStatusDot status={status} />;
  const label = SAID_BY_LANE.has(status.kind) ? (cue?.tone === 'step' ? cue.text : null) : statusText(status, cue);
  return label === null ? dot : <StatusBadge tone={SLICE_STATUS_TONE[status.kind]} icon={false}>{dot}{label}</StatusBadge>;
}

/** A cue that is not a step (that is the badge's): when it waits, is ready or merged. */
const CardCue = ({ cue }: { readonly cue: Cue | null }) => (cue === null || cue.tone === 'step' ? null : <span className={cn('text-xs', CUE_TONE[cue.tone] || 'text-muted-foreground')}>{cue.text}</span>);

function BoardCard({ entry, cue, onOpen }: CardProps) {
  const { slice, place } = entry;
  return (
    <button
      type="button"
      data-slice={slice.sliceId}
      onClick={() => onOpen(slice.sliceId)}
      className="flex w-full cursor-pointer flex-col gap-2 rounded-md border border-border bg-card p-3 text-left hover:bg-secondary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
    >
      <span className="label break-words">{slice.title}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <SliceWorkType slug={slice.workflowSlug} />
        <span className="text-xs tabular-nums text-muted-foreground">{place}</span>
        <CardBadge entry={entry} cue={cue} />
        <CardCue cue={cue} />
      </span>
    </button>
  );
}

/** A phone card: its title opens the slice, its place, type, status and cue below; a slice that needs the owner offers `Review` at 44px. */
function PhoneCard({ entry, cue, onOpen }: CardProps) {
  const { slice, place, status } = entry;
  const open = () => onOpen(slice.sliceId);
  return (
    <div data-slice={slice.sliceId}>
      <Card>
        <button type="button" onClick={open} className="flex min-h-11 w-full items-center gap-2 rounded-sm text-left text-[15px] leading-5 font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          <span className="min-w-0 flex-1 wrap-anywhere">{slice.title}</span>
          <Icon name="chevron-right" className="text-muted-foreground" />
        </button>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-xs tabular-nums text-muted-foreground">{place}</span>
          <SliceWorkType slug={slice.workflowSlug} />
          <CardBadge entry={entry} cue={cue} />
          <CardCue cue={cue} />
        </div>
        {status.kind === 'waiting_owner' && <Button variant="primary" size="touch" block onClick={open}>Review</Button>}
      </Card>
    </div>
  );
}
