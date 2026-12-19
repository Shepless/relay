import { isId, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { BuildReady } from '../components/BuildReady';
import { ArchiveToast, PlanError, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { Button, ButtonGroup } from '../components/relay/Button';
import { MobileBody, MobileFooter } from '../components/relay/Mobile';
import { Skeleton } from '../components/relay/Extras';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { Tabs } from '../components/relay/Tabs';
import { CanvasPage, MasterDetail, Rail } from '../components/relay/Templates';
import { SliceSlideOver } from '../components/SliceSlideOver';
import type { SliceDep } from '../components/SliceTabs';
import { WorkBoard, ago, indexOf, isReady, type Plan, type PlanIndex } from '../components/WorkBoard';
import { SliceFilters, WorkScope, NO_FILTER, cleared, narrowed, narrows, typesOf, type WorkFilter } from '../components/WorkFilters';
import { WorkRoadmap } from '../components/WorkRoadmap';
import { navigate, projectHref, settingsOverlayHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Work (`#/p/<project>/work`, its tab in `?tab=board`): the chosen project's Roadmap and Board over the live `plan` and `baseline` views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render. One filter state narrows the Roadmap and Board: a list bar on desktop, a form Sheet behind a
 * header icon on a phone. A phone opens a milestone as a drill page, its link `?milestone=`, so Back returns to the list.
 */

type View = 'roadmap' | 'board';

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

const NO_PARAMS = new URLSearchParams();

const VIEWS = [{ value: 'roadmap', label: 'Roadmap' }, { value: 'board', label: 'Board' }];

/** How many milestones a plan holds; none before it arrives. */
const milestoneCount = (plan: { readonly milestones: readonly unknown[] } | null): number | null => plan?.milestones.length ?? null;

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

function useWorkPlan(projectId: string) {
  const socket = useTransport();
  const ref = { name: 'plan', projectId } as const;
  const entry = useView(ref);
  const retry = () => {
    const id = socket.subscribeView(ref);
    socket.retryView(id);
    socket.unsubscribeView(id);
  };
  const plan = useLastReady(entry);
  return { plan, error: entry.status === 'error' ? entry.message : null, retry };
}

function useWorkData(projectId: string, view: View) {
  const { plan, error, retry } = useWorkPlan(projectId);
  const [filter, setFilter] = useState<WorkFilter>(NO_FILTER);
  const archivedScope = filter.scope === 'archived';
  const archived = useArchivedPlan(projectId, archivedScope);
  const changes = useMilestoneArchive(projectId, archived.reload);
  const boardArchive = view === 'board' && archivedScope;
  const current = boardArchive ? archived.plan : plan;
  const emptyBoard = view === 'board' && milestoneCount(current) === 0;
  useEffect(() => {
    if (emptyBoard) setFilter(cleared);
  }, [emptyBoard]);
  const index = useMemo(() => indexOf(current), [current]);
  const shown = useMemo(() => view === 'board' ? narrowed(index, filter) : index, [view, index, filter]);
  const ready = useMemo(() => !boardArchive && error === null ? [...index.entries.values()].filter(({ slice }) => isReady(slice, index.entries)).length : 0, [boardArchive, index, error]);
  const types = useMemo(() => typesOf(index), [index]);
  const pending = boardArchive ? { error: archived.error, retry: archived.reload } : { error, retry };
  return { plan, current, pending, filter, setFilter, archived, changes, boardArchive, emptyBoard, index, shown, ready, types };
}

function workControls(view: View, phone: boolean, data: ReturnType<typeof useWorkData>) {
  const { plan, current, filter, setFilter, archived, emptyBoard, shown, types } = data;
  const scope = <WorkScope filter={filter} onChange={setFilter} phone={phone} block={phone || view === 'roadmap'} active={plan?.milestones.length} archived={archived.plan?.milestones.length} />;
  const line = view === 'board' && (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 px-4 py-2 text-sm text-muted-foreground tabular-nums md:gap-y-2">
      {scope}
      {current && <SliceFilters index={data.index} key={emptyBoard ? 'empty' : 'plan'} phone={phone} filter={filter} onChange={setFilter} types={types} disabled={emptyBoard} shownCount={shown.entries.size} />}
    </div>
  );
  return { scope, line };
}

function useOpenedSlice(linkedSlice: SliceId | null, clearSlice: () => void) {
  const [opened, setOpened] = useState<SliceId | null>(linkedSlice);
  // a link landing while Work is already open (a second tap on a push) opens its slice too
  useEffect(() => {
    if (linkedSlice !== null) setOpened(linkedSlice);
  }, [linkedSlice]);
  const open = (sliceId: SliceId | null) => {
    setOpened(sliceId);
    if (sliceId === null && linkedSlice !== null) clearSlice();
  };
  return { opened, open };
}

function ProjectWork({ projectId }: { readonly projectId: string }) {
  const { view, highlight, linked, linkedSlice, onView, clearHighlight, clearSlice } = useWorkLocation(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const { opened, open } = useOpenedSlice(linkedSlice, clearSlice);
  const data = useWorkData(projectId, view);
  const { plan, current, pending, filter, setFilter, archived, changes, boardArchive, emptyBoard, index, shown, ready, types } = data;
  const { scope, line } = workControls(view, phone, data);
  // a phone shows the linked milestone as its own page; a desktop keeps it as the rail's pick
  const drilled = phone && view === 'roadmap' && filter.scope === 'active' && pending.error === null ? milestoneOf(plan, linked) : undefined;
  const tabs = <Tabs variant={phone ? 'equal' : 'bar'} items={VIEWS} value={view} onValueChange={(next) => onView(next as View)} />;
  const content = plan === null ? null : view === 'board' ? (
    current && <BoardContent archived={boardArchive} empty={emptyBoard} index={shown} onOpen={open} onClearFilters={narrows(filter) ? () => setFilter(cleared(filter)) : undefined} />
  ) : (
    <WorkRoadmap
      projectId={projectId}
      plan={plan}
      index={index}
      opened={opened}
      onOpen={open}
      initialMilestoneId={linked}
      highlightSliceIds={highlight.slices}
      highlightMilestoneIds={highlight.milestones}
      onClearHighlight={clearHighlight}
      filter={filter}
      onFilter={setFilter}
      archived={archived}
      changes={changes}
      scope={scope}
      types={types}
      drilled={drilled}
      onDrill={(milestoneId) => navigate(projectHref(projectId, 'work', { milestone: milestoneId }))}
      backTo={projectHref(projectId, 'work')}
    />
  );
  const layout = { projectId, view, tabs, ready, content: <PlanBody view={view} phone={phone} {...pending} scope={scope} line={line}>{content}</PlanBody> };
  return (
    <>
      {phone ? <PhoneWork {...layout} top={drilled === undefined} /> : <DesktopWork {...layout} />}
      <ArchiveToast changes={changes} />
      <OpenedSlice projectId={projectId} sliceId={opened} index={index} onOpen={open} />
    </>
  );
}

function BoardContent({ archived, empty, ...props }: ComponentProps<typeof WorkBoard> & { readonly archived: boolean; readonly empty: boolean }) {
  if (empty && archived) return <EmptyState size="page" icon="archive" title="No archived milestones" description="Archived milestones will appear here." />;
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
function PhoneWork({ projectId, view, tabs, ready, content, top }: WorkLayout & { readonly top: boolean }) {
  return (
    <>
      {top && (
        <>
          <PageHeader title="Work" />
          {tabs}
        </>
      )}
      {content}
      {top && view === 'board' && ready > 0 && <MobileFooter><BuildReady projectId={projectId} count={ready} touch /></MobileFooter>}
    </>
  );
}

/** Work on a desktop: one header with the tabs, the tests on main and the Board's `Build ready`; the Board sits on a canvas below its filters. */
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
function PlanBody({ line, children, ...props }: ComponentProps<typeof PlanPending> & { readonly line: ReactNode; readonly children: ReactNode }) {
  const { phone, view, error } = props;
  const pending = children === null || error !== null ? <PlanPending {...props} /> : null;
  return (
    <>
      {line}
      {pending !== null && (phone ? <MobileBody>{pending}</MobileBody> : pending)}
      {children !== null && (
        <div hidden={pending !== null} className="contents">
          {!phone && view === 'board' ? <CanvasPage>{children}</CanvasPage> : children}
        </div>
      )}
    </>
  );
}

/** The plan while loading or when a read fails. */
function PlanPending({ error, view, phone, scope, retry }: { readonly scope: ReactNode; readonly retry: () => void; readonly error: string | null; readonly view: View; readonly phone: boolean }) {
  if (error !== null) return <PlanError message={error} retry={retry} />;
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
      {view === 'board' ? <BoardSkeleton phone={phone} /> : phone ? <>{scope}{rows}</> : (
        <MasterDetail railHeader={scope} rail={<Rail label="Milestones">{rows}</Rail>} detailHeader={<Skeleton className="h-16" />}>{rows}</MasterDetail>
      )}
    </div>
  );
}

function BoardSkeleton({ phone }: { readonly phone: boolean }) {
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
      <div className="flex min-w-0 gap-2 overflow-hidden">
        {['w-28', 'w-30', 'w-21'].map((width) => <Skeleton key={width} className={`h-11 rounded-full ${width}`} />)}
      </div>
      <div className="mt-3 flex flex-col gap-3">{cards}</div>
    </>
  );
  return (
    <CanvasPage>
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
