import { isId, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { ArchiveToast, PlanError, shownMilestoneCode, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { Button } from '../components/relay/Button';
import { MobileBody } from '../components/relay/Mobile';
import { Skeleton } from '../components/relay/Extras';
import { FlatList, FlatListRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { MasterDetail, Rail } from '../components/relay/Templates';
import { SliceDetailPane } from '../components/SliceSlideOver';
import type { SliceDep } from '../components/SliceTabs';
import { ago, indexOf, type Plan, type PlanIndex } from '../components/work-index';
import { PhoneWorkHeader, WorkScope, NO_FILTER, typesOf, type WorkFilter } from '../components/WorkFilters';
import { WorkRoadmap } from '../components/WorkRoadmap';
import { navigate, projectHref, settingsOverlayHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Work (`#/p/<project>/work`): the chosen project's Roadmap over the live `plan` and `baseline` views, with inline
 * slice drill-in on desktop and URL-backed `'←'` pushed pages on a phone (`?milestone=` and `?slice=`). Nothing is
 * polled: every number here is derived from the views on render. One filter state narrows the Roadmap: a list bar on
 * desktop, a form Sheet behind a header icon on a phone.
 */

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

const NO_PARAMS = new URLSearchParams();

/** The plan's milestone a link names; none when the plan has not arrived or does not hold it. */
const milestoneOf = (plan: Plan | null, milestoneId: MilestoneId | null) => plan?.milestones.find((each) => each.milestoneId === milestoneId);

/** What the link says of Work: the milestone and slice it names and what it highlights, and the moves that change them. */
function useWorkLocation(projectId: string) {
  const location = useLocation();
  const params = location.kind === 'project' ? location.params : NO_PARAMS;
  const rawSlice = params.get('slice');
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  const hrefFor = (next: URLSearchParams) => (location.settings === null
    ? projectHref(projectId, 'work', Object.fromEntries(next))
    : settingsOverlayHref({ kind: 'project', projectId, screen: 'work', params: next, settings: null }, location.settings.section, location.settings.tab));
  const clearSlice = () => {
    const kept = new URLSearchParams([...params].filter(([key]) => key !== 'slice'));
    navigate(hrefFor(kept), { replace: true });
  };
  const openSlice = (sliceId: SliceId, milestoneId: MilestoneId | null) => {
    const next = new URLSearchParams();
    if (milestoneId !== null) next.set('milestone', milestoneId);
    for (const [key, value] of params) {
      if (key !== 'milestone' && key !== 'slice') next.set(key, value);
    }
    next.set('slice', sliceId);
    navigate(hrefFor(next));
  };
  return {
    highlight,
    linked: params.get('milestone') as MilestoneId | null,
    /** A pushed notification's deep link or row tap opens this slice inline (desktop) or pushed (phone). */
    linkedSlice: rawSlice !== null && isId('slice', rawSlice) ? rawSlice : null,
    // clearing a highlight replaces the link's entry, so Back does not return to it
    clearHighlight: () => navigate(projectHref(projectId, 'work'), { replace: true }),
    clearSlice,
    openSlice,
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

function useWorkData(projectId: string) {
  const { plan, error, retry } = useWorkPlan(projectId);
  const [filter, setFilter] = useState<WorkFilter>(NO_FILTER);
  const [query, setQuery] = useState('');
  const archived = useArchivedPlan(projectId, filter.scope === 'archived');
  const changes = useMilestoneArchive(projectId, archived.reload);
  const index = useMemo(() => indexOf(plan), [plan]);
  const types = useMemo(() => typesOf(index), [index]);
  return { plan, pending: { error, retry }, filter, setFilter, query, setQuery, archived, changes, index, types };
}

function phoneSliceBack(projectId: string, plan: Plan | null, sliceMilestone: Plan['milestones'][number] | undefined, linked: MilestoneId | null) {
  const owner = sliceMilestone ?? milestoneOf(plan, linked);
  const milestoneId = owner?.milestoneId ?? linked;
  return {
    backLabel: owner === undefined ? 'Roadmap' : (shownMilestoneCode(owner) ?? owner.title),
    backTo: projectHref(projectId, 'work', milestoneId ? { milestone: milestoneId } : undefined),
  };
}

function ProjectWork({ projectId }: { readonly projectId: string }) {
  const { highlight, linked, linkedSlice, clearHighlight, clearSlice, openSlice } = useWorkLocation(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const data = useWorkData(projectId);
  const sliceEntry = linkedSlice === null ? undefined : data.index.entries.get(linkedSlice);
  const open = (sliceId: SliceId | null) => {
    if (sliceId === null) clearSlice();
    else openSlice(sliceId, data.index.entries.get(sliceId)?.milestone.milestoneId ?? linked);
  };
  // on a phone, `?slice=` takes precedence over milestone list/detail as the top pushed DrillPage
  if (phone && linkedSlice !== null) {
    const back = phoneSliceBack(projectId, data.plan, sliceEntry?.milestone, linked);
    return (
      <>
        <PhoneSlicePage projectId={projectId} sliceId={linkedSlice} index={data.index} {...back} onClose={() => navigate(back.backTo)} onOpenSlice={open} />
        <ArchiveToast changes={data.changes} />
      </>
    );
  }
  return (
    <ProjectRoadmapShell
      {...data}
      projectId={projectId}
      phone={phone}
      highlight={highlight}
      linked={linked}
      linkedSlice={linkedSlice}
      initialMilestoneId={sliceEntry?.milestone.milestoneId ?? linked}
      onOpen={open}
      onCloseSlice={clearSlice}
      onClearHighlight={clearHighlight}
    />
  );
}

interface ProjectRoadmapShellProps extends ReturnType<typeof useWorkData> {
  readonly projectId: string;
  readonly phone: boolean;
  readonly highlight: ReturnType<typeof useWorkLocation>['highlight'];
  readonly linked: MilestoneId | null;
  readonly linkedSlice: SliceId | null;
  readonly initialMilestoneId: MilestoneId | null;
  readonly onOpen: (sliceId: SliceId) => void;
  readonly onCloseSlice: () => void;
  readonly onClearHighlight: () => void;
}

function ProjectRoadmapShell({ projectId, phone, plan, pending, filter, setFilter, query, setQuery, archived, changes, index, types, highlight, linked, linkedSlice, initialMilestoneId, onOpen, onCloseSlice, onClearHighlight }: ProjectRoadmapShellProps) {
  const scope = <WorkScope filter={filter} onChange={setFilter} active={plan?.milestones.length} archived={archived.plan?.milestones.length} phone={false} />;
  // a phone shows the linked milestone as its own page; a desktop keeps it as the rail's pick
  const drilled = phone && filter.scope === 'active' && pending.error === null ? milestoneOf(plan, linked) : undefined;
  const content = plan === null ? null : (
    <WorkRoadmap
      projectId={projectId}
      plan={plan}
      index={index}
      opened={linkedSlice}
      onOpen={onOpen}
      onCloseSlice={onCloseSlice}
      initialMilestoneId={initialMilestoneId}
      highlightSliceIds={highlight.slices}
      highlightMilestoneIds={highlight.milestones}
      onClearHighlight={onClearHighlight}
      filter={filter}
      onFilter={setFilter}
      archived={archived}
      changes={changes}
      scope={scope}
      query={query}
      onQuery={setQuery}
      types={types}
      drilled={drilled}
      onDrill={(milestoneId) => navigate(projectHref(projectId, 'work', { milestone: milestoneId }))}
      backTo={projectHref(projectId, 'work')}
    />
  );
  const body = <PlanBody phone={phone} {...pending} scope={scope}>{content}</PlanBody>;
  const phoneHeader = drilled === undefined ? <PhoneWorkHeader filter={filter} onChange={setFilter} active={plan?.milestones.length} archived={archived.plan?.milestones.length} query={query} onQuery={setQuery} /> : null;
  return (
    <>
      {phone ? <PhoneWork header={phoneHeader}>{body}</PhoneWork> : <DesktopWork projectId={projectId}>{body}</DesktopWork>}
      <ArchiveToast changes={changes} />
    </>
  );
}

/** Work on a phone: the header over the Roadmap (a drilled milestone brings its own bar, so `header` is none). */
function PhoneWork({ header, children }: { readonly header: ReactNode; readonly children: ReactNode }) {
  return (
    <>
      {header}
      {children}
    </>
  );
}

/** Work on a desktop: one header with the tests on main over the Roadmap. */
function DesktopWork({ projectId, children }: { readonly projectId: string; readonly children: ReactNode }) {
  return (
    <>
      <PageHeader title="Work" meta={<MainTests projectId={projectId} />} />
      {children}
    </>
  );
}

/** Keep milestone selections mounted while a disconnected plan is hidden. */
function PlanBody({ children, ...props }: ComponentProps<typeof PlanPending> & { readonly children: ReactNode }) {
  const { phone, error } = props;
  const pending = children === null || error !== null ? <PlanPending {...props} /> : null;
  return (
    <>
      {pending !== null && (phone ? <MobileBody flush={error === null}>{pending}</MobileBody> : pending)}
      {children !== null && <div hidden={pending !== null} className="contents">{children}</div>}
    </>
  );
}

/** The plan while loading or when a read fails. */
function PlanPending({ error, phone, scope, retry }: { readonly scope: ReactNode; readonly retry: () => void; readonly error: string | null; readonly phone: boolean }) {
  if (error !== null) return <PlanError message={error} retry={retry} />;
  const rows = (
    <FlatList aria-label="Loading roadmap rows">
      {['w-3/4', 'w-1/2', 'w-2/3', 'w-5/6'].map((width) => (
        <FlatListRow key={width}>
          <div className="flex items-center gap-3 px-4 py-3 md:px-3">
            <Skeleton className="size-4 rounded-full" />
            <Skeleton className={`h-3 ${width}`} />
          </div>
        </FlatListRow>
      ))}
    </FlatList>
  );
  return (
    <div role="status" aria-label="Loading roadmap" aria-busy="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {phone ? rows : (
        <MasterDetail railHeader={scope} rail={<Rail label="Milestones">{rows}</Rail>} detailHeader={<Skeleton className="h-16" />}>{rows}</MasterDetail>
      )}
    </div>
  );
}

/** The pushed slice page on a phone, with what the plan says of it: its place, what it waits on, its queue position. */
function PhoneSlicePage({ projectId, sliceId, index, backLabel, backTo, onClose, onOpenSlice }: {
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly index: PlanIndex;
  readonly backLabel: string;
  readonly backTo: string;
  readonly onClose: () => void;
  readonly onOpenSlice: (sliceId: SliceId) => void;
}) {
  const entry = index.entries.get(sliceId);
  const deps = useMemo<readonly SliceDep[]>(() => (entry?.slice.deps ?? []).flatMap((dep) => {
    const found = index.entries.get(dep);
    return found === undefined ? [] : [{ sliceId: dep, place: found.place, status: found.status }];
  }), [entry, index]);
  return (
    <SliceDetailPane
      projectId={projectId}
      sliceId={sliceId}
      place={entry?.place}
      deps={deps}
      queuePosition={index.queue.get(sliceId)}
      backLabel={backLabel}
      backTo={backTo}
      onClose={onClose}
      onOpenSlice={onOpenSlice}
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
