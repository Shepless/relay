import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { Button } from '../ui/button';
import { cn } from '../ui/cn';
import { OWNER_CUE, STATE_WORD, atGate, waitsOnOwner } from './RoadmapGraph';
import { duration } from './SliceStepTrack';
import { WorkTypeBadge } from './WorkTypeBadge';

/**
 * The Board: every slice of the roadmap in one vertical swimlane by where it stands (`Needs you`, only while something
 * does, then Planned → Queued → Running → Done), each card saying the one thing its lane does not. Also the index of
 * the plan the Work screen and its Roadmap share: each slice's place, its open dependencies and its queue position.
 */

export type Plan = RpcOutput<'roadmap.get'>;
export type Milestone = Plan['milestones'][number];
type Slice = Milestone['slices'][number];

/** A slice with its milestone and its place on the roadmap: `code` is its position in the milestone, `place` adds the milestone (`M6 · 03`). */
export interface Entry {
  readonly slice: Slice;
  readonly milestone: Milestone;
  readonly code: string;
  readonly place: string;
}

export interface PlanIndex {
  readonly entries: ReadonlyMap<SliceId, Entry>;
  /** Each queued, unheld slice's place in the build queue (1 is next), in the coordinator's order: oldest update first. */
  readonly queue: ReadonlyMap<SliceId, number>;
}

const MERGED = new Set<Slice['state']>(['completed', 'released']);
export const isMerged = (slice: Slice): boolean => MERGED.has(slice.state);

/** Built once per plan, so nothing below searches the plan per slice. */
export function indexOf(plan: Plan | null): PlanIndex {
  const entries = new Map<SliceId, Entry>();
  for (const milestone of plan?.milestones ?? []) {
    milestone.slices.forEach((slice, at) => {
      const code = String(at + 1).padStart(2, '0');
      entries.set(slice.sliceId, { slice, milestone, code, place: `${milestone.code ?? milestone.title} · ${code}` });
    });
  }
  // Array sort is stable: equal (or unknown) update times keep roadmap order
  const queued = [...entries.values()]
    .filter(({ slice }) => slice.state === 'queued' && slice.holdKind === null)
    .sort((a, b) => (a.slice.updatedAt ?? 0) - (b.slice.updatedAt ?? 0));
  return { entries, queue: new Map(queued.map(({ slice }, at) => [slice.sliceId, at + 1])) };
}

/** The slices a planned slice still waits on, in its own order; one outside the roadmap cannot be shown and is left out. */
export const openDepsOf = (slice: Slice, entries: PlanIndex['entries']): readonly Entry[] =>
  slice.deps.flatMap((dep) => {
    const entry = entries.get(dep);
    return entry === undefined || isMerged(entry.slice) ? [] : [entry];
  });

/** What `Build ready` would queue: planned, unheld, and every dependency merged (one outside the roadmap never is). */
export const isReady = (slice: Slice, entries: PlanIndex['entries']): boolean =>
  slice.state === 'planned' && slice.holdKind === null && slice.deps.every((dep) => MERGED.has(entries.get(dep)?.slice.state ?? 'planned'));

export const ago =(at: number): string => `${duration(Date.now() - at)} ago`;

type Tone = 'owner' | 'step' | 'ready' | 'quiet';
interface Cue { readonly text: string; readonly tone: Tone }

const HOLD_WORD = { stopped: 'Stopped', usage: 'Waiting for quota', baseline: 'Waiting on main tests', retrying: 'Retrying' } as const;

/** A held slice's cue: what the owner must do (none when that is only "Needs you"), else what holds it. */
function holdCue(slice: Slice): Cue | null {
  if (atGate(slice)) return { text: 'Approve gate', tone: 'owner' };
  if (slice.holdKind === 'owner') {
    const text = OWNER_CUE[slice.holdCode ?? ''];
    return text === undefined || text === 'Needs you' ? null : { text, tone: 'owner' };
  }
  if (slice.holdKind === null) return null;
  const stoppedAt = slice.holdKind === 'stopped' && slice.currentStep !== null ? ` at ${slice.currentStep}` : '';
  return { text: `${HOLD_WORD[slice.holdKind]}${stoppedAt}`, tone: 'quiet' };
}

function plannedCue({ slice, milestone }: Entry, entries: PlanIndex['entries']): Cue | null {
  const [first, ...more] = openDepsOf(slice, entries);
  if (first === undefined) return isReady(slice, entries) ? { text: 'Ready', tone: 'ready' } : null;
  return { text: `Waits on ${first.milestone.milestoneId === milestone.milestoneId ? first.code : first.place}${more.length === 0 ? '' : ` +${more.length}`}`, tone: 'quiet' };
}

/**
 * The one thing a slice's card or row adds to where it stands, never that state again: what the owner must do, another
 * hold, the step it is on, its queue position, what it waits on, that it is ready, or when it merged.
 */
export function cueOf(entry: Entry, index: PlanIndex): Cue | null {
  const { slice } = entry;
  if (atGate(slice) || slice.holdKind !== null) return holdCue(slice);
  const position = index.queue.get(slice.sliceId);
  switch (slice.state) {
    case 'active': return slice.currentStep === null ? null : { text: slice.currentStep, tone: 'step' };
    case 'queued': return position === undefined ? null : { text: `#${position} in queue`, tone: 'quiet' };
    case 'planned': return plannedCue(entry, index.entries);
    default: return slice.updatedAt === undefined ? null : { text: ago(slice.updatedAt), tone: 'quiet' };
  }
}

const TONE: Readonly<Record<Tone, string>> = {
  owner: 'text-primary',
  step: 'rounded-full bg-primary/12 px-2 py-0.5 text-primary animate-pulse motion-reduce:animate-none',
  ready: 'text-success',
  quiet: 'text-muted-foreground',
};

export function CueText({ cue, className }: { readonly cue: Cue; readonly className?: string }) {
  return <span className={cn('shrink-0 font-mono text-[11px]', TONE[cue.tone], className)}>{cue.text}</span>;
}

export const PILL = 'rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground';

type LaneId = 'needs' | 'planned' | 'queued' | 'running' | 'done';
const LANES: readonly { readonly id: LaneId; readonly label: string; readonly empty: string }[] = [
  { id: 'needs', label: 'Needs you', empty: '' },
  // the lanes of one state say it in the same word as its badge
  { id: 'planned', label: STATE_WORD.planned, empty: 'Nothing planned' },
  { id: 'queued', label: STATE_WORD.queued, empty: 'Nothing queued' },
  { id: 'running', label: STATE_WORD.active, empty: 'Nothing running' },
  { id: 'done', label: 'Done', empty: 'Nothing merged yet' },
];
const LANE_OF: Readonly<Record<Slice['state'], LaneId>> = {
  planned: 'planned', queued: 'queued', active: 'running', awaiting_gate: 'running', completed: 'done', released: 'done',
};
const DONE_SHOWN = 4;

/** Each slice in exactly one lane, in roadmap order; Done newest first. */
function lanesOf(index: PlanIndex): Readonly<Record<LaneId, Entry[]>> {
  const lanes: Record<LaneId, Entry[]> = { needs: [], planned: [], queued: [], running: [], done: [] };
  for (const entry of index.entries.values()) lanes[waitsOnOwner(entry.slice) ? 'needs' : LANE_OF[entry.slice.state]].push(entry);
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
  const shown = LANES.filter((lane) => lane.id !== 'needs' || lanes.needs.length > 0);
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
  const { slice, place } = entry;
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
        {cue !== null && <CueText cue={cue} className="ml-auto" />}
      </span>
    </button>
  );
}
