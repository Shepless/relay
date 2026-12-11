import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTransport } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { cn } from '../ui/cn';
import { SliceStatusBadge } from '../ui/status-badge';
import { SliceStatusDot } from '../ui/status-dot';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { WorkTypeBadge } from '../ui/work-type-badge';
import { ArchivedMilestones, HIGHLIGHT, MilestoneAttachments, MilestoneMenu, MilestoneProgress, type ArchivedPlan, type MilestoneArchive } from './MilestoneParts';
import { PhoneRoadmap } from './PhoneRoadmap';
import { RoadmapGraph } from './RoadmapGraph';
import { CueText, PILL, cueOf, isReady, openDepsOf, type Entry, type Milestone, type Plan, type PlanIndex } from './WorkBoard';
import { cleared, matches, type WorkFilter } from './WorkFilters';
import { messageOf } from '../transport/error';

/**
 * The Roadmap: live milestones in a tinted rail on the left, the chosen one's slices on the right as two-line rows or a
 * dependency graph, or the archived milestones with Unarchive; on a phone, `PhoneRoadmap`. A row opens its slice; its
 * hover action builds, stops or retries it in place. The owner's filters narrow the rows.
 */

const MODES = [{ value: 'list', label: 'List' }, { value: 'graph', label: 'Graph' }] as const;
const STATUS = {
  scoped: { text: 'Scoped', variant: 'outline' },
  active: { text: 'Active', variant: 'highlight' },
  shipped: { text: 'Shipped', variant: 'success' },
} as const;

/** Queues every ready slice (of one milestone, when given); shown only while there is one. */
export function BuildReady({ projectId, count, milestoneId }: { readonly projectId: string; readonly count: number; readonly milestoneId?: MilestoneId }) {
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
      <Button size="sm" className="cursor-pointer" disabled={busy} onClick={() => void build()}>Build ready · {count}</Button>
    </span>
  );
}

/** The milestone shown before the owner picks one: the first active, else the first not shipped, else the first. */
const firstShown = (plan: Plan): Milestone | undefined =>
  plan.milestones.find((each) => each.status === 'active') ?? plan.milestones.find((each) => each.status !== 'shipped') ?? plan.milestones[0];

interface WorkRoadmapProps {
  readonly projectId: string;
  readonly plan: Plan;
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
  /** The milestone a link opens on; a later link chooses again, the owner's own pick stands until then. */
  readonly initialMilestoneId: MilestoneId | null;
  /** The slice rows and rail milestones a link highlights, exactly these. */
  readonly highlightSliceIds: ReadonlySet<SliceId>;
  readonly highlightMilestoneIds: ReadonlySet<MilestoneId>;
  readonly onClearHighlight: () => void;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly archived: ArchivedPlan;
  /** Archiving and unarchiving; owned by the screen so its Undo outlives a tab change. */
  readonly changes: MilestoneArchive;
}

/** The milestone the owner picked, or the one the latest link named; a link without one leaves the pick alone. */
function useChosen(linkedId: MilestoneId | null) {
  const [chosen, setChosen] = useState(linkedId);
  const [linked, setLinked] = useState(linkedId);
  if (linked !== linkedId) {
    setLinked(linkedId);
    if (linkedId !== null) setChosen(linkedId);
  }
  return [chosen, setChosen] as const;
}

/** Scrolls the first highlighted slice row, else rail milestone, into view whenever a link highlights something. */
function useScrollToHighlight(slices: ReadonlySet<SliceId>, milestones: ReadonlySet<MilestoneId>) {
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (slices.size === 0 && milestones.size === 0) return;
    const first = shell.current?.querySelector('li [data-highlighted]') ?? shell.current?.querySelector('[data-highlighted]');
    first?.scrollIntoView?.({ block: 'nearest' });
  }, [slices, milestones]);
  return shell;
}

export function WorkRoadmap(props: WorkRoadmapProps) {
  const { plan, index, onOpen, initialMilestoneId, highlightSliceIds, highlightMilestoneIds, filter, onFilter, archived, changes } = props;
  const [chosen, setChosen] = useChosen(initialMilestoneId);
  const shell = useScrollToHighlight(highlightSliceIds, highlightMilestoneIds);
  const phone = useMediaQuery(BELOW_MD);
  const milestone = plan.milestones.find((each) => each.milestoneId === chosen) ?? firstShown(plan);
  if (phone) {
    return (
      <div ref={shell} className="min-w-0">
        <PhoneRoadmap
          projectId={props.projectId} milestones={plan.milestones} milestone={milestone} onChoose={setChosen} index={index} filter={filter} onFilter={onFilter}
          archived={archived} archiveBusy={changes.busy} onArchive={changes.archive} onUnarchive={changes.unarchive} onOpen={onOpen} highlighted={highlightSliceIds}
        />
      </div>
    );
  }
  return (
    <div ref={shell} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {filter.scope === 'archived' ? <div className="min-h-0 flex-1 overflow-auto"><ArchivedMilestones archived={archived} busy={changes.busy} onUnarchive={changes.unarchive} /></div>
        : milestone === undefined ? <p className="text-[13px] text-muted-foreground">The roadmap has no milestones yet.</p>
          : <DesktopRoadmap {...props} milestone={milestone} onChoose={setChosen} onArchive={changes.archive} />}
    </div>
  );
}

type DesktopProps = WorkRoadmapProps & { readonly milestone: Milestone; readonly onChoose: (milestoneId: MilestoneId) => void; readonly onArchive: (milestone: Milestone) => void };

/** The rail of live milestones beside the chosen one's header (its progress, layout, Build ready and `⋯`) and rows or graph. */
function DesktopRoadmap({ projectId, plan, index, onOpen, highlightSliceIds, highlightMilestoneIds, onClearHighlight, filter, onFilter, milestone, onChoose, onArchive }: DesktopProps) {
  const [mode, setMode] = useState<'list' | 'graph'>('list');
  const highlighting = highlightSliceIds.size > 0 || highlightMilestoneIds.size > 0;
  // a milestone's Build ready queues every planned slice in it, each wave behind the one it waits on
  const readyHere = milestone.slices.filter((slice) => index.entries.get(slice.sliceId)?.status.kind === 'planned').length;
  return (
    <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[280px_minmax(0,1fr)] overflow-hidden rounded-[14px] border border-border">
      <nav aria-label="Milestones" className="flex flex-col gap-1 overflow-auto border-r border-border bg-card/25 p-2.5">
        <p className="px-2.5 pb-1 text-[11px] font-semibold tracking-[.06em] text-muted-foreground uppercase">Milestones</p>
        {plan.milestones.map((each) => (
          <button
            key={each.milestoneId}
            type="button"
            aria-current={each.milestoneId === milestone.milestoneId ? 'true' : undefined}
            data-highlighted={highlightMilestoneIds.has(each.milestoneId) || undefined}
            onClick={() => onChoose(each.milestoneId)}
            className={cn(
              'flex cursor-pointer flex-col gap-1 rounded-lg border border-transparent px-2.5 py-2 text-left outline-none hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring/60',
              each.milestoneId === milestone.milestoneId && 'border-primary/35 bg-primary/6',
              highlightMilestoneIds.has(each.milestoneId) && HIGHLIGHT,
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {each.code !== null && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{each.code}</span>}
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{each.title}</span>
              <Badge variant={STATUS[each.status].variant}>{STATUS[each.status].text}</Badge>
            </span>
            <MilestoneProgress milestone={each} dots />
          </button>
        ))}
      </nav>
      <section aria-label={milestone.title} className="flex min-h-0 min-w-0 flex-col">
        <header className="flex flex-col gap-2 border-b border-border p-4">
          <div className="flex min-w-0 items-center gap-2">
            {milestone.code !== null && <span className="shrink-0 font-mono text-xs text-muted-foreground">{milestone.code}</span>}
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold">{milestone.title}</h2>
            <MilestoneMenu milestone={milestone} onArchive={onArchive} />
          </div>
          {milestone.purpose !== '' && <p title={milestone.purpose} className="truncate text-[13px] text-muted-foreground">{milestone.purpose}</p>}
          <MilestoneAttachments key={milestone.milestoneId} projectId={projectId} milestone={milestone} />
          <div className="flex flex-wrap items-center gap-2">
            <MilestoneProgress milestone={milestone} />
            <span className="flex-1" />
            <ButtonGroup label="Roadmap layout" options={MODES} value={mode} onChange={setMode} className="[&>button]:cursor-pointer" />
            <BuildReady key={milestone.milestoneId} projectId={projectId} count={readyHere} milestoneId={milestone.milestoneId} />
            {highlighting && <Button size="sm" variant="ghost" className="cursor-pointer text-muted-foreground" onClick={onClearHighlight}>Clear highlight</Button>}
          </div>
        </header>
        {mode === 'graph'
          ? <div className="min-h-0 flex-1 overflow-auto p-4"><RoadmapGraph milestone={milestone} onOpen={onOpen} /></div>
          : <SliceRows projectId={projectId} milestone={milestone} index={index} onOpen={onOpen} highlighted={highlightSliceIds} filter={filter} onFilter={onFilter} />}
      </section>
    </div>
  );
}

interface RowsProps {
  readonly projectId: string;
  readonly milestone: Milestone;
  readonly index: PlanIndex;
  readonly onOpen: (sliceId: SliceId) => void;
  readonly highlighted: ReadonlySet<SliceId>;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
}

/** The milestone's slices that match the filters; when none does, why, with a way to clear them. */
function SliceRows({ projectId, milestone, index, onOpen, highlighted, filter, onFilter }: RowsProps) {
  if (milestone.slices.length === 0) return <p className="p-4 text-[13px] text-muted-foreground">This milestone has no slices yet.</p>;
  const entries = milestone.slices.flatMap((slice) => {
    const entry = index.entries.get(slice.sliceId);
    return entry !== undefined && matches(entry, filter) ? [entry] : [];
  });
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-start gap-2 p-4 text-[13px] text-muted-foreground">
        <p>No slices here match your filters.</p>
        <Button size="sm" variant="outline" className="cursor-pointer" onClick={() => onFilter(cleared(filter))}>Clear filters</Button>
      </div>
    );
  }
  return (
    <ul className="flex flex-col gap-2 overflow-auto p-4">
      {entries.map((entry) => <li key={entry.slice.sliceId}><SliceRow projectId={projectId} entry={entry} index={index} onOpen={onOpen} highlighted={highlighted.has(entry.slice.sliceId)} /></li>)}
    </ul>
  );
}

type Quick = 'Build' | 'Stop' | 'Retry';

/** The one change a row offers in place: build it when ready, retry it when stopped, held or between retries, stop it while it runs. */
function quickOf({ slice, status }: Entry, index: PlanIndex): Quick | null {
  if (isReady(slice, index.entries)) return 'Build';
  if (status.kind === 'stopped' || status.kind === 'retrying' || status.kind === 'held') return 'Retry';
  if (status.kind === 'building') return 'Stop';
  return status.kind === 'waiting_owner' && !status.queued ? 'Stop' : null;
}

const QUICK_RPC = { Build: 'pipeline.build', Stop: 'pipeline.stop', Retry: 'pipeline.retry' } as const;

/** Keeps a click on a button inside the row from also opening the row. */
const inside = (event: MouseEvent) => event.stopPropagation();

function SliceRow({ projectId, entry, index, onOpen, highlighted }: Pick<RowsProps, 'projectId' | 'index' | 'onOpen'> & { readonly entry: Entry; readonly highlighted: boolean }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { slice, code, status } = entry;
  const deps = status.kind === 'planned' ? openDepsOf(slice, index.entries) : [];
  const cue = deps.length > 0 ? null : cueOf(entry, index);
  const quick = quickOf(entry, index);
  const run = async (act: Quick) => {
    setBusy(true);
    setError(null);
    await socket.call(QUICK_RPC[act], { target: 'slice', sliceId: slice.sliceId }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setBusy(false);
  };
  const open = () => onOpen(slice.sliceId);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    open();
  };
  return (
    <div
      role="button"
      tabIndex={0}
      data-slice={slice.sliceId}
      data-highlighted={highlighted || undefined}
      onClick={open}
      onKeyDown={keys}
      className={cn(
        'group flex cursor-pointer flex-col gap-1.5 rounded-xl border border-border bg-card px-3.5 py-3 transition-colors outline-none hover:border-muted-foreground/60 focus-visible:outline-2 focus-visible:outline-ring/60',
        highlighted && HIGHLIGHT,
      )}
    >
      <span className="flex min-w-0 items-center gap-2">
        <SliceStatusDot kind={status.kind} />
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{code}</span>
        <span className="min-w-0 flex-1 text-[13.5px] font-semibold truncate">{slice.title}</span>
        <WorkTypeBadge slug={slice.workflowSlug} />
        <SliceStatusBadge status={status} />
        {quick !== null && (
          <Button
            size="sm"
            variant={quick === 'Stop' ? 'outline' : 'default'}
            disabled={busy}
            onClick={(event) => { inside(event); void run(quick); }}
            className="h-6 cursor-pointer px-2 text-xs opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
          >{quick}</Button>
        )}
        {cue !== null && <CueText cue={cue} />}
      </span>
      <span className="flex min-w-0 items-center gap-2 pl-4 text-xs text-muted-foreground">
        {deps.length > 0 ? <DepPills deps={deps} here={entry.milestone} onOpen={onOpen} /> : <span title={slice.outcome} className="min-w-0 flex-1 truncate">{slice.outcome}</span>}
        <Counts entry={entry} />
      </span>
      {error !== null && <span role="alert" className="pl-4 text-xs text-destructive">{error}</span>}
    </div>
  );
}

/** "Waits on" and a pill per open dependency, each opening that slice; its milestone is named only when it is another. */
function DepPills({ deps, here, onOpen }: { readonly deps: readonly Entry[]; readonly here: Milestone; readonly onOpen: (sliceId: SliceId) => void }) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      Waits on
      {deps.map((dep) => (
        <button
          key={dep.slice.sliceId}
          type="button"
          title={dep.slice.title}
          onClick={(event) => { inside(event); onOpen(dep.slice.sliceId); }}
          className={cn(PILL, 'flex cursor-pointer items-center gap-1 hover:border-muted-foreground/60')}
        >
          <SliceStatusDot kind={dep.status.kind} size="xs" />
          {dep.milestone.milestoneId === here.milestoneId ? dep.code : dep.place}
        </button>
      ))}
    </span>
  );
}

/** Checks met and tasks done; before a build only the tasks, as nothing has been checked yet. */
function Counts({ entry: { slice, status } }: { readonly entry: Entry }) {
  const parts = [
    status.kind !== 'planned' && slice.checks !== undefined && slice.checks.total > 0 ? `${slice.checks.met}/${slice.checks.total} checks` : null,
    slice.tasks !== undefined && slice.tasks.total > 0 ? `${slice.tasks.done}/${slice.tasks.total} tasks` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : <span className="ml-auto shrink-0 font-mono text-[11px]">{parts.join(' · ')}</span>;
}
