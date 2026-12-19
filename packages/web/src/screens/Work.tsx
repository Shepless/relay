import { isId, type MilestoneId, type SliceId } from '@relay-v3/contract';
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { ArchiveToast, PlanError, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { Button } from '../components/relay/Button';
import { MobileBody } from '../components/relay/Mobile';
import { Skeleton } from '../components/relay/Extras';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { MasterDetail, Rail } from '../components/relay/Templates';
import { SliceSlideOver } from '../components/SliceSlideOver';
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
 * Work (`#/p/<project>/work`): the chosen project's Roadmap over the live `plan` and `baseline` views, and one slide-over for whichever slice the owner opens. Nothing is polled: every number here is derived from
 * the views on render. One filter state narrows the Roadmap: a list bar on desktop, a form Sheet behind a
 * header icon on a phone. A phone opens a milestone as a drill page, its link `?milestone=`, so Back returns to the list.
 */

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

const NO_PARAMS = new URLSearchParams();

/** The plan's milestone a link names; none when the plan has not arrived or does not hold it. */
const milestoneOf = (plan: Plan | null, milestoneId: MilestoneId | null) => plan?.milestones.find((each) => each.milestoneId === milestoneId);

/** What the link says of Work: the milestone it names and what it highlights, and the moves that change them. */
function useWorkLocation(projectId: string) {
  const location = useLocation();
  const params = location.kind === 'project' ? location.params : NO_PARAMS;
  const rawSlice = params.get('slice');
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  return {
    highlight,
    linked: params.get('milestone') as MilestoneId | null,
    /** A pushed notification's deep link opens this slice's slide-over. */
    linkedSlice: rawSlice !== null && isId('slice', rawSlice) ? rawSlice : null,
    // clearing a highlight replaces the link's entry, so Back does not return to it
    clearHighlight: () => navigate(projectHref(projectId, 'work'), { replace: true }),
    // the slide-over's close drops only `slice`, so the milestone the link also named stays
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
  const { highlight, linked, linkedSlice, clearHighlight, clearSlice } = useWorkLocation(projectId);
  const phone = useMediaQuery(BELOW_MD);
  const { opened, open } = useOpenedSlice(linkedSlice, clearSlice);
  const { plan, pending, filter, setFilter, query, setQuery, archived, changes, index, types } = useWorkData(projectId);
  const scope = <WorkScope filter={filter} onChange={setFilter} active={plan?.milestones.length} archived={archived.plan?.milestones.length} phone={false} />;
  // a phone shows the linked milestone as its own page; a desktop keeps it as the rail's pick
  const drilled = phone && filter.scope === 'active' && pending.error === null ? milestoneOf(plan, linked) : undefined;
  const content = plan === null ? null : (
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
      query={query}
      onQuery={setQuery}
      types={types}
      drilled={drilled}
      onDrill={(milestoneId) => navigate(projectHref(projectId, 'work', { milestone: milestoneId }))}
      backTo={projectHref(projectId, 'work')}
    />
  );
  const body = <PlanBody phone={phone} {...pending} scope={scope}>{content}</PlanBody>;
  return (
    <>
      {phone ? <PhoneWork header={drilled === undefined ? <PhoneWorkHeader filter={filter} onChange={setFilter} active={plan?.milestones.length} archived={archived.plan?.milestones.length} query={query} onQuery={setQuery} /> : null}>{body}</PhoneWork> : <DesktopWork projectId={projectId}>{body}</DesktopWork>}
      <ArchiveToast changes={changes} />
      <OpenedSlice projectId={projectId} sliceId={opened} index={index} onOpen={open} />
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
      {pending !== null && (phone ? <MobileBody>{pending}</MobileBody> : pending)}
      {children !== null && <div hidden={pending !== null} className="contents">{children}</div>}
    </>
  );
}

/** The plan while loading or when a read fails. */
function PlanPending({ error, phone, scope, retry }: { readonly scope: ReactNode; readonly retry: () => void; readonly error: string | null; readonly phone: boolean }) {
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
    <div role="status" aria-label="Loading roadmap" aria-busy="true" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {phone ? rows : (
        <MasterDetail railHeader={scope} rail={<Rail label="Milestones">{rows}</Rail>} detailHeader={<Skeleton className="h-16" />}>{rows}</MasterDetail>
      )}
    </div>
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
