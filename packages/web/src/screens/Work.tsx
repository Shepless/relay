import { isId, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { BuildReady } from '../components/BuildReady';
import { ArchiveToast, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { Button, ButtonGroup } from '../components/relay/Button';
import { MobileBody, MobileFooter } from '../components/relay/Mobile';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader, Toolbar } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { CanvasPage, MasterDetail, Rail } from '../components/relay/Templates';
import { SliceSlideOver } from '../components/SliceSlideOver';
import type { SliceDep } from '../components/SliceTabs';
import { WorkBoard, ago, indexOf, isReady, type Plan, type PlanIndex } from '../components/WorkBoard';
import { FilterButton, FilterSheet, NO_FILTER, WorkToolbar, cleared, narrowed, narrows, typesOf, type WorkFilter } from '../components/WorkFilters';
import { WorkRoadmap } from '../components/WorkRoadmap';
import { navigate, projectHref, settingsOverlayHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Work (`#/p/<project>/work`, its tab in `?tab=board`): the chosen project's Roadmap and Board over the live `plan` and `baseline` views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render. One filter state narrows the Roadmap and Board: a `Toolbar` on desktop, a form Sheet behind a
 * header icon on a phone. A phone opens a milestone as a drill page, its link `?milestone=`, so Back returns to the list.
 */

type View = 'roadmap' | 'board';

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

const NO_PARAMS = new URLSearchParams();

const VIEWS = [{ value: 'roadmap', label: 'Roadmap' }, { value: 'board', label: 'Board' }];

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** How many milestones a plan holds; none before it arrives. */
const milestoneCount = (plan: { readonly milestones: readonly unknown[] } | null): number | null => plan?.milestones.length ?? null;

/** What the toolbar says the filters leave: milestones in the archive (none until it is read), slices otherwise. */
function resultOf(archivedScope: boolean, archivedCount: number | null, sliceCount: number): string | null {
  if (!archivedScope) return count(sliceCount, 'slice', 'slices');
  return archivedCount === null ? null : count(archivedCount, 'milestone', 'milestones');
}

/** The plan's milestone a link names; none when the plan has not arrived or does not hold it. */
const milestoneOf = (plan: Plan | null, milestoneId: MilestoneId | null) => plan?.milestones.find((each) => each.milestoneId === milestoneId);

/** What the link says of Work: its tab, the milestone it names and what it highlights, and the moves that change them. */
function useWorkLocation(projectId: string) {
  const location = useLocation();
  const params = location.kind === 'project' ? location.params : NO_PARAMS;
  // the URL is the one source of the tab, so reload, Back and Forward and links all land on the same view
  const view: View = params.get('tab') === 'board' ? 'board' : 'roadmap';
  const rawSlice = params.get('slice');
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  return {
    view,
    highlight,
    linked: params.get('milestone') as MilestoneId | null,
    /** A pushed notification's deep link opens this slice's slide-over. */
    linkedSlice: rawSlice !== null && isId('slice', rawSlice) ? rawSlice : null,
    onView: (next: View) => navigate(projectHref(projectId, 'work', next === 'board' ? { tab: 'board' } : undefined)),
    // clearing a highlight replaces the link's entry, so Back does not return to it
    clearHighlight: () => navigate(projectHref(projectId, 'work'), { replace: true }),
    // the slide-over's close drops only `slice`, so the tab and milestone the link also named stay
    clearSlice: () => {
      const kept = new URLSearchParams([...params].filter(([key]) => key !== 'slice'));
      // settings opened over the slide-over stay open when it closes
      const href = location.settings === null
        ? projectHref(projectId, 'work', Object.fromEntries(kept))
        : settingsOverlayHref({ kind: 'project', projectId, screen: 'work', params: kept, settings: null }, location.settings.section, location.settings.tab);
      navigate(href, { replace: true });
    },
  };
}

export function Work({ projectId }: { readonly projectId: string }) {
  return <ProjectWork key={projectId} projectId={projectId} />;
}

function useWorkPlan(projectId: string, view: View) {
  const entry = useView({ name: 'plan', projectId });
  const plan = useLastReady(entry);
  return { plan, error: entry.status === 'error' ? entry.message : null, emptyBoard: view === 'board' && milestoneCount(plan) === 0 };
}

function ProjectWork({ projectId }: { readonly projectId: string }) {
  const { view, highlight, linked, linkedSlice, onView, clearHighlight, clearSlice } = useWorkLocation(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const [opened, setOpened] = useState<SliceId | null>(linkedSlice);
  // a link landing while Work is already open (a second tap on a push) opens its slice too
  useEffect(() => {
    if (linkedSlice !== null) setOpened(linkedSlice);
  }, [linkedSlice]);
  const open = (sliceId: SliceId | null) => {
    setOpened(sliceId);
    if (sliceId === null && linkedSlice !== null) clearSlice();
  };
  const [filtering, setFiltering] = useState(false);
  const { plan, error, emptyBoard } = useWorkPlan(projectId, view);
  const index = useMemo(() => indexOf(plan), [plan]);
  const [filter, setFilter] = useState<WorkFilter>(NO_FILTER);
  useEffect(() => {
    if (emptyBoard) {
      setFiltering(false);
      setFilter(cleared);
    }
  }, [emptyBoard]);
  const archivedScope = view === 'roadmap' && filter.scope === 'archived';
  const archived = useArchivedPlan(projectId, archivedScope);
  const changes = useMilestoneArchive(projectId, archived.reload);
  const shown = useMemo(() => narrowed(index, filter), [index, filter]);
  const ready = useMemo(() => error === null ? [...index.entries.values()].filter(({ slice }) => isReady(slice, index.entries)).length : 0, [index, error]);
  const filters = { filter, onChange: setFilter, types: useMemo(() => typesOf(index), [index]), withScope: view === 'roadmap' };
  // a phone shows the linked milestone as its own page; a desktop keeps it as the rail's pick
  const drilled = phone && view === 'roadmap' && filter.scope === 'active' && error === null ? milestoneOf(plan, linked) : undefined;
  const archivedCount = milestoneCount(archived.plan);
  const toolbar = <WorkToolbar {...filters} disabled={emptyBoard} counts={{ active: milestoneCount(plan), archived: archivedCount }} result={resultOf(archivedScope, archivedCount, shown.entries.size)} />;
  const tabs = <Tabs variant={phone ? 'equal' : 'bar'} items={VIEWS} value={view} onValueChange={(next) => onView(next as View)} />;
  const content = plan === null ? null : view === 'board' ? (
    <BoardContent empty={emptyBoard} index={shown} onOpen={setOpened} onClearFilters={narrows(filter) ? () => setFilter(cleared(filter)) : undefined} />
  ) : (
    <WorkRoadmap
      projectId={projectId}
      plan={plan}
      index={index}
      opened={opened}
      onOpen={setOpened}
      initialMilestoneId={linked}
      highlightSliceIds={highlight.slices}
      highlightMilestoneIds={highlight.milestones}
      onClearHighlight={clearHighlight}
      filter={filter}
      onFilter={setFilter}
      archived={archived}
      changes={changes}
      toolbar={toolbar}
      filterButton={<FilterButton filter={filter} withScope onClick={() => setFiltering(true)} />}
      drilled={drilled}
      onDrill={(milestoneId) => navigate(projectHref(projectId, 'work', { milestone: milestoneId }))}
      backTo={projectHref(projectId, 'work')}
    />
  );
  const layout = { projectId, view, tabs, ready, content: <PlanBody view={view} phone={phone} error={error} toolbar={toolbar}>{content}</PlanBody> };
  return (
    <>
      {phone ? (
        <>
          <PhoneWork {...layout} top={drilled === undefined} filterButton={<FilterButton {...filters} disabled={emptyBoard} onClick={() => setFiltering(true)} />} />
          <FilterSheet {...filters} open={filtering && !emptyBoard} onOpenChange={setFiltering} shownCount={shown.entries.size} />
        </>
      ) : <DesktopWork {...layout} />}
      <ArchiveToast changes={changes} />
      <OpenedSlice projectId={projectId} sliceId={opened} index={index} onOpen={open} />
    </>
  );
}

function BoardContent({ empty, ...props }: ComponentProps<typeof WorkBoard> & { readonly empty: boolean }) {
  if (empty) return (
    <div className="flex min-h-0 flex-1 overflow-y-auto md:h-full">
      <EmptyState size="page" icon="square-kanban" title="No milestones yet" description="Milestones appear here once the Lead has planned the roadmap." />
    </div>
  );
  return (
    <div className="contents wrap-anywhere tabular-nums">
      <WorkBoard {...props} />
    </div>
  );
}

interface WorkLayout {
  readonly projectId: string;
  readonly view: View;
  readonly tabs: ReactNode;
  /** How many slices `Build ready` would start. */
  readonly ready: number;
  readonly content: ReactNode;
}

/** Work on a phone: the header and tabs over the view (a drilled milestone brings its own bar, so `top` is off), and the Board's sticky `Build ready`. */
function PhoneWork({ projectId, view, tabs, ready, content, top, filterButton }: WorkLayout & { readonly top: boolean; readonly filterButton: ReactNode }) {
  return (
    <>
      {top && (
        <>
          <PageHeader title="Work" actions={filterButton} />
          {tabs}
        </>
      )}
      {content}
      {top && view === 'board' && ready > 0 && <MobileFooter><BuildReady projectId={projectId} count={ready} touch /></MobileFooter>}
    </>
  );
}

/** Work on a desktop: one header with the tabs, the tests on main and the Board's `Build ready`; the Board sits on a canvas under the toolbar. */
function DesktopWork({ projectId, view, tabs, ready, content }: WorkLayout) {
  const board = view === 'board';
  return (
    <>
      <PageHeader title="Work" tabs={tabs} meta={<MainTests projectId={projectId} />} actions={board ? <ButtonGroup><BuildReady projectId={projectId} count={ready} /></ButtonGroup> : null} />
      {content}
    </>
  );
}

/** Keep lane and milestone selections mounted while a disconnected plan is hidden. */
function PlanBody({ view, phone, error, toolbar, children }: ComponentProps<typeof PlanPending> & { readonly toolbar: ReactNode; readonly children: ReactNode }) {
  const pending = children === null || error !== null ? <PlanPending view={view} phone={phone} error={error} /> : null;
  return (
    <>
      {pending !== null && (phone ? <MobileBody>{pending}</MobileBody> : pending)}
      {children !== null && (
        <div hidden={pending !== null} className="contents">
          {!phone && view === 'board' ? <CanvasPage toolbar={toolbar}>{children}</CanvasPage> : children}
        </div>
      )}
    </>
  );
}

/** The plan while loading or when a read fails. */
function PlanPending({ error, view, phone }: { readonly error: string | null; readonly view: View; readonly phone: boolean }) {
  if (error !== null) return <EmptyState tone="error" icon="circle-alert" title="Couldn’t read the plan" description={error} />;
  const toolbar = <Toolbar><Skeleton className="h-7 w-60 rounded-full" /><Skeleton className="h-7 w-28 rounded-full" /><Skeleton className="h-7 w-24 rounded-full" /></Toolbar>;
  const rows = (
    <div className="flex flex-col divide-y divide-border">
      {['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6'].map((width) => (
        <div key={width} className="flex items-center gap-3 px-3 py-4">
          <Skeleton className="size-4 rounded-full" />
          <Skeleton className={`h-3 ${width}`} />
        </div>
      ))}
    </div>
  );
  return (
    <div role="status" aria-label={view === 'board' ? 'Loading board' : 'Loading roadmap'} aria-busy="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {view === 'board' ? <BoardSkeleton phone={phone} toolbar={toolbar} /> : phone ? rows : (
        <MasterDetail toolbar={toolbar} rail={<Rail label="Milestones">{rows}</Rail>} detailHeader={<Skeleton className="h-16" />}>{rows}</MasterDetail>
      )}
    </div>
  );
}

function BoardSkeleton({ phone, toolbar }: { readonly phone: boolean; readonly toolbar: ReactNode }) {
  const cards = [
    ['w-4/5', 'w-1/2'], ['w-2/3', 'w-2/5'], ['w-5/6', 'w-1/2'],
  ].map(([title, meta]) => (
    <div key={title} className="flex flex-col gap-3 rounded-lg bg-card p-3">
      <Skeleton className={`h-3 ${title}`} />
      <Skeleton className={`h-2 ${meta}`} />
    </div>
  ));
  if (phone) return (
    <>
      <div className="flex gap-2">
        {['w-28', 'w-30', 'w-21'].map((width) => <Skeleton key={width} className={`h-11 rounded-full ${width}`} />)}
      </div>
      <div className="mt-3 flex flex-col gap-3">{cards}</div>
    </>
  );
  return (
    <CanvasPage toolbar={toolbar}>
      <div className="flex gap-3 overflow-hidden p-3">
        {[1, 2, 3, 4].map((lane) => (
          <div key={lane} className="w-rail-list shrink-0">
            <div className="mb-1 flex h-8 items-center gap-2 px-1">
              <Skeleton className="size-3.5 rounded-full" />
              <Skeleton className="h-2.5 w-18" />
            </div>
            <div className="flex flex-col gap-2 p-0.5">{cards.slice(0, lane % 2 ? 3 : 2)}</div>
          </div>
        ))}
      </div>
    </CanvasPage>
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
 * How the tests on main stand, said only when it matters: failing is a button that says so and offers to run them
 * again; passing is a quiet dot and `main passing`, with when it was checked on hover; not yet run says nothing.
 */
function MainTests({ projectId }: { readonly projectId: string }) {
  const baseline = useLastReady(useView({ name: 'baseline', projectId }));
  if (baseline === null || baseline.standing === 'unknown') return null;
  const checked = baseline.checkedAt === null ? null : ago(baseline.checkedAt);
  if (baseline.standing === 'passing') {
    const words = checked === null ? 'Main passing' : `Main passing · checked ${checked}`;
    return <span role="status" aria-label={words} title={words} className="inline-flex items-center gap-1.5"><StatusDot tone="completed" />main passing</span>;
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
        <Button size="sm" variant="danger">Tests failing on main</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-72 flex-col items-start gap-3">
        <p>{checked === null ? 'The tests on main are failing.' : `The tests on main failed when checked ${checked}.`} Slices wait until they pass.</p>
        {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <Button size="sm" disabled={running} onClick={() => void runAgain()}>{running ? 'Running…' : 'Run again'}</Button>
      </PopoverContent>
    </Popover>
  );
}
