import { sliceStatusOf, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useMemo, useState } from 'react';
import { WorkBoard, ago, indexOf, isReady, type PlanIndex } from '../components/WorkBoard';
import { SliceSlideOver } from '../components/SliceSlideOver';
import type { SliceDep } from '../components/SliceTabs';
import { WorkReleases, messageOf } from '../components/WorkReleases';
import { BuildReady, WorkRoadmap } from '../components/WorkRoadmap';
import { hrefOf, useHashParams } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Card, CardDescription, CardHeader, CardTitle } from '../ui/card';
import { cn } from '../ui/cn';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

/**
 * Work (`#/work`): the chosen project's Roadmap, Board and Releases over the live `plan`, `baseline` and `releases`
 * views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render.
 */

type View = 'roadmap' | 'board' | 'releases';

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

/** Clearing a highlight drops the link's parameters, leaving the owner where they are. */
const clearHighlight = () => void (window.location.hash = hrefOf('work'));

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
  const [view, setView] = useState<View>('roadmap');
  // a link asking for the Roadmap shows it, even when the owner had moved to another tab before following it
  const [linked, setLinked] = useState(params);
  if (linked !== params) {
    setLinked(params);
    if (params.get('tab') === 'roadmap') setView('roadmap');
  }
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  const [opened, setOpened] = useState<SliceId | null>(null);
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  const index = useMemo(() => indexOf(plan), [plan]);
  const ready = useMemo(() => [...index.entries.values()].filter(({ slice }) => isReady(slice, index.entries)).length, [index]);
  const body = plan === null
    ? <p role={entry.status === 'error' ? 'alert' : undefined} className={cn('text-[13px]', entry.status === 'error' ? 'text-destructive' : 'text-muted-foreground')}>{entry.status === 'error' ? entry.message : 'Loading the roadmap…'}</p>
    : view === 'board' ? <WorkBoard index={index} onOpen={setOpened} />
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
        />
      );
  return (
    <div className={cn('flex min-h-0 w-full flex-1 flex-col gap-4 px-3 py-4 md:p-5', view !== 'releases' && 'md:h-full')}>
      <h1 className="sr-only">Work</h1>
      <header className="flex flex-wrap items-center gap-2">
        <ButtonGroup label="Work view" options={VIEWS} value={view} onChange={setView} size="lg" className="[&>button]:cursor-pointer" />
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <MainTests projectId={projectId} />
          {/* the Roadmap offers its own, scoped to the milestone it shows */}
          {view === 'board' && <BuildReady projectId={projectId} count={ready} />}
        </div>
      </header>
      {view === 'releases' ? <WorkReleases projectId={projectId} /> : body}
      <OpenedSlice projectId={projectId} sliceId={opened} index={index} onOpen={setOpened} />
    </div>
  );
}

/** The slide-over for the opened slice, with what the plan says of it: its place, what it waits on, its queue position. */
function OpenedSlice({ projectId, sliceId, index, onOpen }: { readonly projectId: string; readonly sliceId: SliceId | null; readonly index: PlanIndex; readonly onOpen: (sliceId: SliceId | null) => void }) {
  const entry = sliceId === null ? undefined : index.entries.get(sliceId);
  const deps = useMemo<readonly SliceDep[]>(() => (entry?.slice.deps ?? []).flatMap((dep) => {
    const found = index.entries.get(dep);
    if (found === undefined) return [];
    const queuePosition = index.queue.get(dep);
    const status = sliceStatusOf({ state: found.slice.state, hold: found.slice.hold ?? null, nextRetryAt: found.slice.nextRetryAt ?? null }, queuePosition === undefined ? {} : { queuePosition });
    return [{ sliceId: dep, place: found.place, status }];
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
            <span aria-hidden className="size-[7px] rounded-full bg-success" />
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
