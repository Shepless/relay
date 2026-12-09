import type { MilestoneId, SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { WorkBoard, ago, indexOf, isReady, type Plan, type PlanIndex } from '../components/WorkBoard';
import { ArchiveToast, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { SliceSlideOver } from '../components/SliceSlideOver';
import type { SliceDep } from '../components/SliceTabs';
import { messageOf } from '../components/release-parts';
import { WorkReleases } from '../components/WorkReleases';
import { FilterBar, FilterSheet, NO_FILTER, cleared, narrowed, narrows, typesOf, type WorkFilter } from '../components/WorkFilters';
import { BuildReady, WorkRoadmap } from '../components/WorkRoadmap';
import { hrefOf, useHashParams } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { StatusDot } from '../ui/status-dot';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

/**
 * Work (`#/work`): the chosen project's Roadmap, Board and Releases over the live `plan`, `baseline` and `releases`
 * views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render. One filter state narrows the Roadmap and Board: a bar of selects and chips on desktop, a Filter
 * sheet on a phone, whose header is only the tabs and that button.
 */

type View = 'roadmap' | 'board' | 'releases';

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

/** Clearing a highlight drops the link's parameters, leaving the owner where they are. */
const clearHighlight = () => void (window.location.hash = hrefOf('work'));

/** The tab a link's `tab` parameter asks for; the Board is never linked. */
const linkedTab = (params: URLSearchParams): 'roadmap' | 'releases' | null => {
  const tab = params.get('tab');
  return tab === 'roadmap' || tab === 'releases' ? tab : null;
};

const VIEWS = [{ value: 'roadmap', label: 'Roadmap' }, { value: 'board', label: 'Board' }, { value: 'releases', label: 'Releases' }] as const;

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
  const params = useHashParams();
  // a link asking for the Roadmap or Releases shows it, whether it mounts Work or the owner had moved to another tab before following it
  const [view, setView] = useState<View>(() => linkedTab(params) ?? 'roadmap');
  const [linked, setLinked] = useState(params);
  if (linked !== params) {
    setLinked(params);
    const tab = linkedTab(params);
    if (tab !== null) setView(tab);
  }
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  const [opened, setOpened] = useState<SliceId | null>(null);
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  const index = useMemo(() => indexOf(plan), [plan]);
  const [filter, setFilter] = useState<WorkFilter>(NO_FILTER);
  const archived = useArchivedPlan(projectId, view === 'roadmap' && filter.scope === 'archived');
  const changes = useMilestoneArchive(projectId, archived.reload);
  const shown = useMemo(() => narrowed(index, filter), [index, filter]);
  const body = plan === null
    ? <PlanPending error={entry.status === 'error' ? entry.message : null} />
    : view === 'board' ? <WorkBoard index={shown} onOpen={setOpened} onClearFilters={narrows(filter) ? () => setFilter(cleared(filter)) : undefined} />
      : (
        <WorkRoadmap
          projectId={projectId}
          plan={plan}
          index={index}
          onOpen={setOpened}
          initialMilestoneId={params.get('milestone') as MilestoneId | null}
          highlightSliceIds={highlight.slices}
          highlightMilestoneIds={highlight.milestones}
          onClearHighlight={clearHighlight}
          filter={filter}
          onFilter={setFilter}
          archived={archived}
          changes={changes}
        />
      );
  return (
    <div className={cn('flex min-h-0 w-full flex-1 flex-col gap-4 px-3 py-4 md:p-5', view !== 'releases' && 'md:h-full')}>
      <h1 className="sr-only">Work</h1>
      <WorkHeader
        projectId={projectId} view={view} onView={setView} index={index} shown={shown} filter={filter} onFilter={setFilter}
        scopePlan={filter.scope === 'archived' ? archived.plan : plan}
      />
      {view === 'releases' ? <WorkReleases projectId={projectId} /> : body}
      <ArchiveToast changes={changes} />
      <OpenedSlice projectId={projectId} sliceId={opened} index={index} onOpen={setOpened} />
    </div>
  );
}

/** The plan before it arrives: loading, or why it could not be read. */
function PlanPending({ error }: { readonly error: string | null }) {
  return error === null
    ? <p className="text-[13px] text-muted-foreground">Loading the roadmap…</p>
    : <p role="alert" className="text-[13px] text-destructive">{error}</p>;
}

interface WorkHeaderProps {
  readonly projectId: string;
  readonly view: View;
  readonly onView: (view: View) => void;
  readonly index: PlanIndex;
  /** The index the filters leave: what the phone's Show button counts. */
  readonly shown: PlanIndex;
  readonly filter: WorkFilter;
  readonly onFilter: (filter: WorkFilter) => void;
  /** The milestones of the chosen scope, once read: the scope's count. */
  readonly scopePlan: Plan | null;
}

/**
 * The tabs and filters (none on Releases). On desktop also main's tests and, on the Board, Build ready (the Roadmap
 * offers its own, scoped to the milestone it shows); on a phone only the tabs and the Filter button.
 */
function WorkHeader({ projectId, view, onView, index, shown, filter, onFilter, scopePlan }: WorkHeaderProps) {
  const phone = useMediaQuery(BELOW_MD);
  const ready = useMemo(() => [...index.entries.values()].filter(({ slice }) => isReady(slice, index.entries)).length, [index]);
  const types = useMemo(() => typesOf(index), [index]);
  const filters = { filter, onChange: onFilter, types, withScope: view === 'roadmap' };
  const tabs = <ButtonGroup label="Work view" options={VIEWS} value={view} onChange={onView} size="lg" fill={phone} className="[&>button]:cursor-pointer" />;
  if (phone) {
    return (
      <header className="flex items-center gap-2">
        {tabs}
        {view !== 'releases' && <FilterSheet {...filters} shownCount={shown.entries.size} />}
      </header>
    );
  }
  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {tabs}
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <MainTests projectId={projectId} />
          {view === 'board' && <BuildReady projectId={projectId} count={ready} />}
        </div>
      </div>
      {view !== 'releases' && <FilterBar {...filters} scopeCount={scopePlan?.milestones.length ?? null} />}
    </header>
  );
}

/** The slide-over for the opened slice, with what the plan says of it: its place, what it waits on, its queue position. */
function OpenedSlice({ projectId, sliceId, index, onOpen }: { readonly projectId: string; readonly sliceId: SliceId | null; readonly index: PlanIndex; readonly onOpen: (sliceId: SliceId | null) => void }) {
  const entry = sliceId === null ? undefined : index.entries.get(sliceId);
  const deps = useMemo<readonly SliceDep[]>(() => (entry?.slice.deps ?? []).flatMap((dep) => {
    const found = index.entries.get(dep);
    return found === undefined ? [] : [{ sliceId: dep, place: found.place, status: found.status }];
  }), [entry, index]);
  return (
    <SliceSlideOver
      projectId={projectId}
      sliceId={sliceId}
      place={entry?.place}
      deps={deps}
      queuePosition={sliceId === null ? undefined : index.queue.get(sliceId)}
      onClose={() => onOpen(null)}
      onOpenSlice={onOpen}
    />
  );
}

/**
 * How the tests on main stand, said only when it matters: failing is a button that says so and when it was checked,
 * and offers to run them again; passing is a quiet dot whose words show on hover or focus; not yet run says nothing.
 */
function MainTests({ projectId }: { readonly projectId: string }) {
  const baseline = useLastReady(useView({ name: 'baseline', projectId }));
  if (baseline === null || baseline.standing === 'unknown') return null;
  const checked = baseline.checkedAt === null ? null : ago(baseline.checkedAt);
  if (baseline.standing === 'passing') {
    const words = checked === null ? 'Main passing' : `Main passing · checked ${checked}`;
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span role="status" tabIndex={0} aria-label={words} className="inline-flex size-6 cursor-default items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-ring/60">
            <StatusDot tone="completed" />
          </span>
        </TooltipTrigger>
        <TooltipContent>{words}</TooltipContent>
      </Tooltip>
    );
  }
  return <FailingMain projectId={projectId} checked={checked} />;
}

/** Failing tests on main: when they were checked, and `Run again`, which runs the check on main; the `baseline` view then shows how it stands. */
function FailingMain({ projectId, checked }: { readonly projectId: string; readonly checked: string | null }) {
  const socket = useTransport();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const runAgain = async () => {
    setRunning(true);
    setError(null);
    await socket.call('pipeline.tests', { op: 'run' }, projectId).catch((failure: unknown) => setError(messageOf(failure)));
    setRunning(false);
  };
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant="destructive" className="cursor-pointer">Tests failing on main</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex max-w-72 flex-col items-start gap-3">
        <p>{checked === null ? 'The tests on main are failing.' : `The tests on main failed when checked ${checked}.`} Slices wait until they pass.</p>
        {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <Button size="sm" className="cursor-pointer" disabled={running} onClick={() => void runAgain()}>{running ? 'Running…' : 'Run again'}</Button>
      </PopoverContent>
    </Popover>
  );
}
