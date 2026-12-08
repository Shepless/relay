import type { MilestoneId, RpcOutput, SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { OWNER_CUE, RoadmapGraph, STATE_WORD, atGate, waitsOnOwner } from '../components/RoadmapGraph';
import { SliceSlideOver } from '../components/SliceSlideOver';
import { WorkReleases, messageOf } from '../components/WorkReleases';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';

/**
 * Work (`#/work`): the chosen project's Board, Roadmap and Releases over the live `plan`, `baseline` and `releases`
 * views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render.
 */

type Plan = RpcOutput<'roadmap.get'>;
type Milestone = Plan['milestones'][number];
type Slice = Milestone['slices'][number];
type View = 'board' | 'roadmap' | 'releases';

const VIEWS = [{ value: 'board', label: 'Board' }, { value: 'roadmap', label: 'Roadmap' }, { value: 'releases', label: 'Releases' }] as const;
const MODES = [{ value: 'list', label: 'List' }, { value: 'graph', label: 'Graph' }] as const;
const MERGED = new Set<Slice['state']>(['completed', 'released']);

export function Work({ projectId }: { readonly projectId: string | null }) {
  if (projectId === null) {
    return (
      <div className="p-4 md:p-8">
        <Card>
          <CardHeader>
            <CardTitle>Work</CardTitle>
            <CardDescription>Choose a project in the sidebar to see its work.</CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }
  return <ProjectWork key={projectId} projectId={projectId} />;
}

function ProjectWork({ projectId }: { readonly projectId: string }) {
  const [view, setView] = useState<View>('board');
  const [opened, setOpened] = useState<SliceId | null>(null);
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  const index = useMemo(() => indexOf(plan), [plan]);
  const ready = useMemo(() => readyOf(index), [index]);
  const home = opened === null ? undefined : index.get(opened)?.milestone;
  const body = plan === null
    ? <p role={entry.status === 'error' ? 'alert' : undefined} className={cn('text-[13px]', entry.status === 'error' ? 'text-destructive' : 'text-muted-foreground')}>{entry.status === 'error' ? entry.message : 'Loading the roadmap…'}</p>
    : view === 'board' ? <Board plan={plan} onOpen={setOpened} />
      : <Roadmap projectId={projectId} plan={plan} ready={ready} onOpen={setOpened} />;
  return (
    <div className="flex w-full flex-col gap-4 px-3 py-4 md:p-5">
      <h1 className="sr-only">Work</h1>
      <header className="flex flex-wrap items-center gap-2">
        <ButtonGroup label="Work view" options={VIEWS} value={view} onChange={setView} size="lg" />
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <BaselinePill projectId={projectId} />
          {/* the Roadmap offers its own, scoped to the milestone it shows */}
          {view !== 'roadmap' && <BuildReady projectId={projectId} count={ready.length} />}
        </div>
      </header>
      {view === 'releases' ? <WorkReleases projectId={projectId} /> : body}
      <SliceSlideOver projectId={projectId} sliceId={opened} place={home === undefined ? undefined : placeOf(home)} onClose={() => setOpened(null)} onOpenSlice={setOpened} />
    </div>
  );
}

type Entry = { readonly slice: Slice; readonly milestone: Milestone };

/** Every slice by its id, with its milestone: built once per plan, so nothing below searches the plan per slice. */
function indexOf(plan: Plan | null): ReadonlyMap<SliceId, Entry> {
  return new Map((plan?.milestones ?? []).flatMap((milestone) => milestone.slices.map((slice) => [slice.sliceId, { slice, milestone }] as const)));
}

/** What `Build ready` would queue: planned, unheld, and every dependency merged (one outside the roadmap never is). */
function readyOf(index: ReadonlyMap<SliceId, Entry>): readonly Entry[] {
  return [...index.values()].filter(({ slice }) =>
    slice.state === 'planned' && slice.holdKind === null && slice.deps.every((dep) => MERGED.has(index.get(dep)?.slice.state ?? 'planned')));
}

const placeOf = (milestone: Milestone): string => milestone.code ?? milestone.title;

const BASELINE = {
  passing: { text: 'Baseline passing', variant: 'success', dot: 'bg-success' },
  failing: { text: 'Baseline failing', variant: 'destructive', dot: 'bg-destructive' },
  unknown: { text: 'Baseline not run', variant: 'secondary', dot: 'bg-muted-foreground' },
} as const;

function BaselinePill({ projectId }: { readonly projectId: string }) {
  const baseline = useLastReady(useView({ name: 'baseline', projectId }));
  if (baseline === null) return null;
  const look = BASELINE[baseline.standing];
  const checked = baseline.checkedAt === null ? undefined : `Checked ${new Date(baseline.checkedAt).toLocaleString()}`;
  return (
    <Badge variant={look.variant} title={checked}>
      <span aria-hidden className={cn('size-1.5 rounded-full', look.dot)} />
      {look.text}
    </Badge>
  );
}

/** Queues every ready slice (of one milestone, when given); shown only while there is one. */
function BuildReady({ projectId, count, milestoneId }: { readonly projectId: string; readonly count: number; readonly milestoneId?: MilestoneId }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (count === 0) return null;
  const build = async () => {
    setBusy(true);
    setError(null);
    await socket.call('pipeline.build', { target: 'ready', ...(milestoneId === undefined ? {} : { milestoneId }) }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-2">
      {error !== null && <span role="alert" className="text-xs text-destructive">{error}</span>}
      <Button size="sm" disabled={busy} onClick={() => void build()}>Build ready · {count}</Button>
    </span>
  );
}

const NEEDS_YOU = 'Needs you';
type LaneId = 'needs' | 'running' | 'queued' | 'planned' | 'done';
const LANES: readonly { readonly id: LaneId; readonly label: string }[] = [
  { id: 'needs', label: NEEDS_YOU }, { id: 'running', label: 'Running' }, { id: 'queued', label: 'Queued' }, { id: 'planned', label: 'Planned' }, { id: 'done', label: 'Done' },
];
const LANE_OF: Readonly<Record<Slice['state'], LaneId>> = {
  planned: 'planned', queued: 'queued', active: 'running', awaiting_gate: 'running', completed: 'done', released: 'done',
};
const DONE_SHOWN = 4;

/** Each slice in exactly one lane, in roadmap order; Done newest first. */
function lanesOf(plan: Plan): Readonly<Record<LaneId, Entry[]>> {
  const lanes: Record<LaneId, Entry[]> = { needs: [], running: [], queued: [], planned: [], done: [] };
  for (const milestone of plan.milestones) {
    for (const slice of milestone.slices) lanes[waitsOnOwner(slice) ? 'needs' : LANE_OF[slice.state]].push({ slice, milestone });
  }
  lanes.done.reverse();
  return lanes;
}

function Board({ plan, onOpen }: { readonly plan: Plan; readonly onOpen: (sliceId: SliceId) => void }) {
  const lanes = useMemo(() => lanesOf(plan), [plan]);
  const [allDone, setAllDone] = useState(false);
  const shown = LANES.filter((lane) => lane.id !== 'needs' || lanes.needs.length > 0);
  return (
    <div className={cn('grid items-start gap-3 md:grid-cols-2', shown.length === 5 ? 'xl:grid-cols-5' : 'xl:grid-cols-4')}>
      {shown.map((lane) => {
        const entries = lanes[lane.id];
        const clipped = lane.id === 'done' && !allDone ? entries.slice(0, DONE_SHOWN) : entries;
        return (
          <section key={lane.id} aria-label={lane.label} className={cn('flex min-w-0 flex-col gap-1.5', lane.id === 'needs' && 'md:max-xl:col-span-2')}>
            <h2 className="flex items-center gap-2 text-xs tracking-[.02em] text-muted-foreground uppercase">
              {lane.label}<span className="font-mono">{entries.length}</span>
            </h2>
            {clipped.map((entry) => <BoardCard key={entry.slice.sliceId} entry={entry} onOpen={onOpen} />)}
            {clipped.length < entries.length && <Button size="sm" variant="ghost" className="self-start" onClick={() => setAllDone(true)}>Show all {entries.length}</Button>}
          </section>
        );
      })}
    </div>
  );
}

const HOLD_WORD = { stopped: 'Stopped', usage: 'Waiting for quota', baseline: 'Waiting on baseline', retrying: 'Retrying' } as const;

/** The one cue a card adds to its lane: what the owner must do, another hold, or the step it is on. Never its state. */
function cardCue(slice: Slice): { readonly text: string; readonly owner: boolean } | null {
  if (atGate(slice)) return { text: 'Approve gate', owner: true };
  if (slice.holdKind === 'owner') {
    const text = OWNER_CUE[slice.holdCode ?? ''];
    return text === undefined || text === NEEDS_YOU ? null : { text, owner: true }; // its lane already says Needs you
  }
  if (slice.holdKind !== null) return { text: HOLD_WORD[slice.holdKind], owner: false };
  if (slice.state === 'active' && slice.currentStep !== null) return { text: slice.currentStep, owner: false };
  return null;
}

function BoardCard({ entry, onOpen }: { readonly entry: Entry; readonly onOpen: (sliceId: SliceId) => void }) {
  const { slice, milestone } = entry;
  const cue = cardCue(slice);
  return (
    <button
      type="button"
      data-slice={slice.sliceId}
      onClick={() => onOpen(slice.sliceId)}
      className="flex flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-2 text-left outline-none hover:border-muted-foreground focus-visible:border-primary"
    >
      <span className="text-[13px] font-medium break-words">{slice.title}</span>
      <span className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
        <span>{placeOf(milestone)}</span>
        {slice.workflowSlug !== 'delivery' && <Badge variant="outline" className="px-1.5 py-0 text-[11px]">{slice.workflowSlug}</Badge>}
        {cue !== null && <span className={cn(cue.owner && 'text-primary')}>{cue.text}</span>}
      </span>
    </button>
  );
}

const STATUS = {
  scoped: { text: 'Scoped', variant: 'outline' },
  active: { text: 'Active', variant: 'highlight' },
  shipped: { text: 'Shipped', variant: 'success' },
} as const;

const mergedOf = (milestone: Milestone): number => milestone.slices.filter((slice) => MERGED.has(slice.state)).length;

function Progress({ milestone, className }: { readonly milestone: Milestone; readonly className?: string }) {
  const total = milestone.slices.length;
  const merged = mergedOf(milestone);
  return (
    <span className={cn('flex items-center gap-2', className)}>
      <span aria-hidden className="h-1 w-24 overflow-hidden rounded-full bg-muted">
        <span className="block h-full bg-success" style={{ width: `${total === 0 ? 0 : (merged / total) * 100}%` }} />
      </span>
      <span className="font-mono text-[11px] text-muted-foreground">{merged}/{total} merged</span>
    </span>
  );
}

/** The milestone shown before the owner picks one: the first active, else the first not shipped, else the first. */
const firstShown = (plan: Plan): Milestone | undefined =>
  plan.milestones.find((each) => each.status === 'active') ?? plan.milestones.find((each) => each.status !== 'shipped') ?? plan.milestones[0];

interface RoadmapProps {
  readonly projectId: string;
  readonly plan: Plan;
  readonly ready: readonly Entry[];
  readonly onOpen: (sliceId: SliceId) => void;
}

/** Milestones on the left (a picker on a phone); the chosen one's slices on the right, as a list or a dependency graph. */
function Roadmap({ projectId, plan, ready, onOpen }: RoadmapProps) {
  const [chosen, setChosen] = useState<MilestoneId | null>(null);
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  const milestone = plan.milestones.find((each) => each.milestoneId === chosen) ?? firstShown(plan);
  if (milestone === undefined) return <p className="text-[13px] text-muted-foreground">The roadmap has no milestones yet.</p>;
  const readyHere = ready.filter((entry) => entry.milestone.milestoneId === milestone.milestoneId).length;
  return (
    <div className="grid min-w-0 items-start gap-4 md:grid-cols-[minmax(0,260px)_minmax(0,1fr)]">
      <nav aria-label="Milestones" className="flex flex-col gap-1 max-md:hidden">
        {plan.milestones.map((each) => (
          <button
            key={each.milestoneId}
            type="button"
            aria-current={each.milestoneId === milestone.milestoneId ? 'true' : undefined}
            onClick={() => setChosen(each.milestoneId)}
            className={cn(
              'flex flex-col gap-1 rounded-lg border border-transparent px-2.5 py-2 text-left outline-none hover:bg-muted/40 focus-visible:border-primary',
              each.milestoneId === milestone.milestoneId && 'border-primary/35 bg-primary/6',
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {each.code !== null && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{each.code}</span>}
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{each.title}</span>
              <Badge variant={STATUS[each.status].variant}>{STATUS[each.status].text}</Badge>
            </span>
            <Progress milestone={each} />
          </button>
        ))}
      </nav>
      <Select value={milestone.milestoneId} onValueChange={(value) => setChosen(value as MilestoneId)}>
        <SelectTrigger aria-label="Milestone" className="w-full md:hidden"><SelectValue /></SelectTrigger>
        <SelectContent>
          {plan.milestones.map((each) => <SelectItem key={each.milestoneId} value={each.milestoneId}>{each.code === null ? each.title : `${each.code} · ${each.title}`}</SelectItem>)}
        </SelectContent>
      </Select>
      <section aria-label={milestone.title} className="flex min-w-0 flex-col gap-3">
        <header className="flex flex-wrap items-start gap-2">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <h2 className="text-base font-medium break-words">{milestone.title}</h2>
            {milestone.purpose !== '' && <p className="text-[13px] text-muted-foreground">{milestone.purpose}</p>}
            <Progress milestone={milestone} />
          </div>
          <BuildReady key={milestone.milestoneId} projectId={projectId} count={readyHere} milestoneId={milestone.milestoneId} />
        </header>
        <ButtonGroup label="Roadmap layout" options={MODES} value={mode} onChange={setMode} />
        {mode === 'graph' ? <RoadmapGraph milestone={milestone} onOpen={onOpen} /> : <SliceRows milestone={milestone} onOpen={onOpen} />}
      </section>
    </div>
  );
}

/** A row's one word: its card's cue, else where it stands. */
const rowCue = (slice: Slice): string => cardCue(slice)?.text ?? (slice.holdKind === 'owner' ? NEEDS_YOU : STATE_WORD[slice.state]);

function SliceRows({ milestone, onOpen }: { readonly milestone: Milestone; readonly onOpen: (sliceId: SliceId) => void }) {
  if (milestone.slices.length === 0) return <p className="text-[13px] text-muted-foreground">This milestone has no slices yet.</p>;
  return (
    <ul className="flex flex-col divide-y divide-border rounded-[var(--radius)] border border-border">
      {milestone.slices.map((slice) => (
        <li key={slice.sliceId}>
          <button
            type="button"
            data-slice={slice.sliceId}
            onClick={() => onOpen(slice.sliceId)}
            className="flex min-h-[38px] w-full items-center gap-2 px-3 py-1.5 text-left outline-none hover:bg-muted/40 focus-visible:bg-muted/40"
          >
            <span className="min-w-0 flex-1 text-[13px] break-words">{slice.title}</span>
            <span className={cn('shrink-0 font-mono text-[11px]', waitsOnOwner(slice) ? 'text-primary' : 'text-muted-foreground')}>{rowCue(slice)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
