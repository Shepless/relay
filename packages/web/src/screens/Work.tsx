import { isId, type MilestoneId, type SessionId, type SliceId } from '@relay-v3/contract';
import { useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { BacklogItemPage } from '../components/BacklogItemPage';
import { ArchiveToast, PlanError, shownMilestoneCode, useArchivedPlan, useMilestoneArchive } from '../components/MilestoneParts';
import { Button } from '../components/relay/Button';
import { DrillPage, MobileBody } from '../components/relay/Mobile';
import { Skeleton } from '../components/relay/Extras';
import { FlatList, FlatListRow } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { StatusDot } from '../components/relay/Status';
import { QuickTaskComposer } from '../components/QuickTaskComposer';
import { QuickTaskEntry, QuickTaskSection, useQuickTasks } from '../components/QuickTaskSection';
import { NewWorkMenu, WorktreesEntry } from '../components/worktrees/WorktreeEntry';
import { WorktreesPage } from '../components/worktrees/WorktreesPage';
import { PullsEntry, PullsPage } from '../components/work-pulls/PullsPage';
import { MasterDetail, Rail, Sheet } from '../components/relay/Templates';
import { SliceDetailPage } from '../components/SliceSlideOver';
import { ticketOfParams } from '../components/TicketLink';
import { ago, indexOf, sliceDetailOf, type Plan } from '../components/work-index';
import { PhoneWorkHeader, WorkScope, NO_FILTER, typesOf, type WorkFilter } from '../components/WorkFilters';
import { BacklogSection } from '../components/work-backlog/BacklogSection';
import { IssueDetailPane } from '../components/work-backlog/IssueDetailPane';
import { GithubTicketsProvider } from '../components/work-backlog/TicketBadge';
import { WorkRoadmap } from '../components/WorkRoadmap';
import { navigate, projectHref, settingsOverlayHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useLastReady, useRetryView, useTransport, useView } from '../transport/react';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

/**
 * Work (`#/p/<project>/work`): the chosen project's Roadmap over the live `plan` and `baseline` views, with inline
 * slice drill-in on desktop and URL-backed `'←'` pushed pages on a phone (`?milestone=` and `?slice=`). Nothing is
 * polled: every number here is derived from the views on render. One filter state narrows the Roadmap: a list bar on
 * desktop, a form Sheet behind a header icon on a phone. A ticket badge's link (`?item=`) opens the backlog item it names.
 */

/** The ids a comma-separated hash parameter lists (`hl`, `hlm`); none when it is absent. */
const idsOf = <Id extends string>(value: string | null): ReadonlySet<Id> => new Set(value === null ? [] : (value.split(',').filter((each) => each !== '') as Id[]));

const NO_PARAMS = new URLSearchParams();

/** The plan's milestone a link names; none when the plan has not arrived or does not hold it. */
const milestoneOf = (plan: Plan | null, milestoneId: MilestoneId | null) => plan?.milestones.find((each) => each.milestoneId === milestoneId);

/** What the link says of Work: the milestone and slice it names and what it highlights, and the moves that change them. */
function useWorkLocation(projectId: string) {
  const location = useLocation();
  const route = location.kind === 'project' ? location.params : NO_PARAMS;
  const params = useMemo(() => {
    const next = new URLSearchParams(route);
    next.delete('panel');
    return next;
  }, [route]);
  const rawSlice = params.get('slice');
  const rawWorktree = params.get('worktree');
  const highlight = useMemo(() => ({ slices: idsOf<SliceId>(params.get('hl')), milestones: idsOf<MilestoneId>(params.get('hlm')) }), [params]);
  const hrefFor = (next: URLSearchParams) => (location.settings === null
    ? projectHref(projectId, 'work', Object.fromEntries(next))
    : settingsOverlayHref({ kind: 'project', projectId, screen: 'work', params: next, settings: null }, location.settings.section, location.settings.tab));
  // closing pushes like opening does, so the browser's Back after an in-app Back returns to the slice instead of a duplicate list entry
  const clearSlice = () => navigate(hrefFor(new URLSearchParams([...params].filter(([key]) => key !== 'slice'))));
  const openSlice = (sliceId: SliceId, milestoneId: MilestoneId | null) => {
    const next = new URLSearchParams();
    if (milestoneId !== null) next.set('milestone', milestoneId);
    for (const [key, value] of params) {
      if (key !== 'milestone' && key !== 'slice' && key !== 'from') next.set(key, value);
    }
    next.set('slice', sliceId);
    navigate(hrefFor(next));
  };
  return {
    checks: {
      open: route.get('panel') === 'checks',
      onOpenChange: (open: boolean) => {
        const next = new URLSearchParams(params);
        if (open) next.set('panel', 'checks');
        navigate(hrefFor(next), { replace: true });
      },
    },
    highlight,
    fromPulls: params.get('from') === 'pulls',
    linked: params.get('milestone') as MilestoneId | null,
    /** A pushed notification's deep link or row tap opens this slice inline (desktop) or pushed (phone). */
    linkedSlice: rawSlice !== null && isId('slice', rawSlice) ? rawSlice : null,
    // clearing a highlight replaces the link's entry, so Back does not return to it
    clearHighlight: () => navigate(projectHref(projectId, 'work'), { replace: true }),
    clearSlice,
    openSlice,
    /** The backlog item a ticket badge opened, or null. */
    ticket: ticketOfParams(params),
    quickPicked: params.get('view') === 'quick',
    pickQuick: () => navigate(projectHref(projectId, 'work', { view: 'quick' })),
    leaveQuick: () => navigate(hrefFor(new URLSearchParams([...params].filter(([key]) => key !== 'view' && key !== 'slice' && key !== 'milestone')))),
    /** `?view=worktrees` lists the pairing workspaces; `?worktree=` opens one. */
    /** `?view=pulls` lists the repository's open pull requests. */
    pulls: {
      picked: params.get('view') === 'pulls',
      list: () => navigate(projectHref(projectId, 'work', { view: 'pulls' })),
    },
    worktrees: {
      picked: params.get('view') === 'worktrees',
      opened: rawWorktree !== null && isId('session', rawWorktree) ? rawWorktree : null,
      list: () => navigate(projectHref(projectId, 'work', { view: 'worktrees' })),
      open: (sessionId: SessionId) => navigate(projectHref(projectId, 'work', { view: 'worktrees', worktree: sessionId })),
      leave: () => navigate(projectHref(projectId, 'work')),
    },
  };
}

export function Work({ projectId }: { readonly projectId: string }) {
  const location = useWorkLocation(projectId);
  if (location.pulls.picked) return <PullsPage key={projectId} projectId={projectId} />;
  return <GithubTicketsProvider key={projectId} projectId={projectId}><ProjectWork projectId={projectId} location={location} /></GithubTicketsProvider>;
}

function useWorkPlan(projectId: string) {
  const ref = { name: 'plan', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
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

const pullsBack = (projectId: string) => ({ backLabel: 'Pull requests', backTo: projectHref(projectId, 'work', { view: 'pulls' }) });

function phoneSliceBack(projectId: string, plan: Plan | null, sliceMilestone: Plan['milestones'][number] | undefined, linked: MilestoneId | null) {
  const owner = sliceMilestone ?? milestoneOf(plan, linked);
  const milestoneId = owner?.milestoneId ?? linked;
  return {
    backLabel: owner === undefined ? 'Roadmap' : (shownMilestoneCode(owner) ?? owner.title),
    backTo: projectHref(projectId, 'work', milestoneId ? { milestone: milestoneId } : undefined),
  };
}

/** Whether the opened slice is a quick task. A notification's link names only the slice, so the quick task list says. */
function useQuickOpened(projectId: string, opened: SliceId | null, planned: boolean, quickPicked: boolean): boolean {
  const { tasks } = useQuickTasks(projectId);
  if (opened === null || planned) return false;
  return quickPicked || (tasks ?? []).some((task) => task.sliceId === opened);
}

/** Return to the list or milestone that opened the slice on a phone. */
function phoneBack({ projectId, location }: WorkProps, quickOpened: boolean, plan: Plan | null, sliceMilestone: Plan['milestones'][number] | undefined) {
  const { fromPulls, linked } = location;
  if (fromPulls) return pullsBack(projectId);
  if (quickOpened) return { backLabel: 'Quick tasks', backTo: projectHref(projectId, 'work', { view: 'quick' }) };
  return phoneSliceBack(projectId, plan, sliceMilestone, linked);
}

interface WorkProps {
  readonly projectId: string;
  readonly location: ReturnType<typeof useWorkLocation>;
}

function ProjectWork({ projectId, location }: WorkProps) {
  const { worktrees, ticket } = location;
  if (worktrees.picked || worktrees.opened !== null) {
    return <WorktreesPage key={worktrees.opened} projectId={projectId} opened={worktrees.opened} onOpen={worktrees.open} onList={worktrees.list} onLeave={worktrees.leave} />;
  }
  // a GitHub issue is read from GitHub, over the work it was started into
  if (ticket?.source === 'github') {
    return (
      <>
        <RoadmapWork projectId={projectId} location={location} />
        <IssueDetailPane projectId={projectId} remoteId={ticket.remoteId} title="GitHub issue" onClose={() => navigate(projectHref(projectId, 'work'))} />
      </>
    );
  }
  if (ticket !== null) return <BacklogItemPage projectId={projectId} itemKey={ticket} />;
  return <RoadmapWork projectId={projectId} location={location} />;
}

function RoadmapWork({ projectId, location }: WorkProps) {
  const { checks, highlight, fromPulls, linked, linkedSlice, clearHighlight, clearSlice, openSlice, quickPicked, pickQuick, leaveQuick, worktrees, pulls } = location;
  const phone = useMediaQuery(BELOW_MD);
  const data = useWorkData(projectId);
  const sliceEntry = linkedSlice === null ? undefined : data.index.entries.get(linkedSlice);
  const quickOpened = useQuickOpened(projectId, linkedSlice, sliceEntry !== undefined, quickPicked);
  // closing goes to the list the back control names; a task promoted while open has left the quick list
  const closeSlice = quickOpened ? pickQuick : quickPicked ? leaveQuick : clearSlice;
  const open = (sliceId: SliceId | null) => {
    if (sliceId === null) closeSlice();
    // a quick task is in no milestone, so its link names none
    else openSlice(sliceId, data.index.entries.get(sliceId)?.milestone.milestoneId ?? (quickPicked ? null : linked));
  };
  // on a phone, `?slice=` takes precedence over milestone list/detail as the top pushed DrillPage
  if (phone && linkedSlice !== null) {
    const back = phoneBack({ projectId, location }, quickOpened, data.plan, sliceEntry?.milestone);
    return (
      <>
        <SliceDetailPage projectId={projectId} sliceId={linkedSlice} {...sliceDetailOf(data.index, linkedSlice)} {...back} onClose={() => navigate(back.backTo)} onOpenSlice={open} />
        <ArchiveToast changes={data.changes} />
      </>
    );
  }
  if (phone && quickPicked) return <PhoneQuickTasks projectId={projectId} onOpen={open} onStarted={pickQuick} />;
  return (
    <ProjectRoadmapShell
      {...data}
      projectId={projectId}
      phone={phone}
      checks={checks}
      highlight={highlight}
      linked={linked}
      linkedSlice={linkedSlice}
      initialMilestoneId={sliceEntry?.milestone.milestoneId ?? linked}
      onOpen={open}
      onCloseSlice={closeSlice}
      onClearHighlight={clearHighlight}
      quick={{ picked: linkedSlice === null ? quickPicked : quickOpened, onPick: pickQuick, onLeave: leaveQuick }}
      worktrees={worktrees}
      pulls={pulls}
      fromPulls={fromPulls}
    />
  );
}

interface ProjectRoadmapShellProps extends ReturnType<typeof useWorkData> {
  readonly projectId: string;
  readonly phone: boolean;
  readonly checks: ReturnType<typeof useWorkLocation>['checks'];
  readonly highlight: ReturnType<typeof useWorkLocation>['highlight'];
  readonly linked: MilestoneId | null;
  readonly linkedSlice: SliceId | null;
  readonly initialMilestoneId: MilestoneId | null;
  readonly onOpen: (sliceId: SliceId) => void;
  readonly onCloseSlice: () => void;
  readonly onClearHighlight: () => void;
  readonly quick: NonNullable<ComponentProps<typeof WorkRoadmap>['quick']>;
  readonly worktrees: ReturnType<typeof useWorkLocation>['worktrees'];
  readonly fromPulls: boolean;
  readonly pulls: ReturnType<typeof useWorkLocation>['pulls'];
}

function ProjectRoadmapShell({ projectId, phone, checks, plan, pending, filter, setFilter, query, setQuery, archived, changes, index, types, highlight, linked, linkedSlice, initialMilestoneId, onOpen, onCloseSlice, onClearHighlight, quick, worktrees, pulls, fromPulls }: ProjectRoadmapShellProps) {
  const scopeProps = { filter, onChange: setFilter, active: plan?.milestones.length, archived: archived.plan?.milestones.length };
  const scope = <WorkScope {...scopeProps} phone={false} />;
  // a phone shows the linked milestone as its own page; a desktop keeps it as the rail's pick
  const drilled = phone && filter.scope === 'active' && pending.error === null ? milestoneOf(plan, linked) : undefined;
  const content = plan === null ? null : (
    <>
      <ArchiveShipped projectId={projectId} plan={plan} scope={filter.scope} />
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
      {...(fromPulls ? pullsBack(projectId) : { backTo: projectHref(projectId, 'work') })}
      quick={quick}
      onPulls={pulls.list}
      lead={<><QuickTaskEntry projectId={projectId} onClick={quick.onPick} /><WorktreesEntry projectId={projectId} onClick={worktrees.list} /><PullsEntry onClick={pulls.list} /></>}
    />
    </>
  );
  // quick tasks sit beside the live milestones, so a start from the archived ones returns there to show it
  const showStarted = () => {
    setFilter((now) => ({ ...now, scope: 'active' }));
    quick.onPick();
  };
  const top = <><BacklogSection projectId={projectId} /><QuickTaskComposer projectId={projectId} onStarted={showStarted} /></>;
  const body = <PlanBody phone={phone} {...pending} scope={scope}>{content}</PlanBody>;
  const tests = <MainTests projectId={projectId} phone={phone} {...checks} />;
  const phoneHeader = drilled === undefined ? <PhoneWorkHeader {...scopeProps} query={query} onQuery={setQuery} /> : null;
  return (
    <>
      {phone ? <PhoneWork header={phoneHeader}>{checks.open && tests}{drilled === undefined && top}{body}</PhoneWork> : <DesktopWork tests={tests} projectId={projectId} onQuickTask={quick.onPick} worktrees={worktrees}>{top}{body}</DesktopWork>}
      <ArchiveToast changes={changes} />
    </>
  );
}

/** One action that archives every shipped milestone still on the roadmap, through the same procedure as a single archive (the Lead's `archive_shipped`). */
function ArchiveShipped({ projectId, plan, scope }: { readonly projectId: string; readonly plan: Plan; readonly scope: ProjectRoadmapShellProps['filter']['scope'] }) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shipped = scope === 'active' ? plan.milestones.filter((each) => each.status === 'shipped') : [];
  if (shipped.length === 0) return null;
  const run = async () => {
    setBusy(true);
    setError(null);
    const results = await Promise.allSettled(shipped.map((each) => socket.call('roadmap.archiveMilestone', { milestoneId: each.milestoneId, archived: true }, projectId)));
    const failed = results.find((each): each is PromiseRejectedResult => each.status === 'rejected');
    if (failed) setError(messageOf(failed.reason));
    setBusy(false);
  };
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 px-4 py-2 text-sm">
      <Button size="sm" disabled={busy} onClick={() => void run()}>Archive shipped ({shipped.length})</Button>
      {error !== null && <span role="alert" className="text-destructive wrap-anywhere">{error}</span>}
    </div>
  );
}

/** Quick tasks as a phone's own page: the launcher over the list, Back to the milestones. */
function PhoneQuickTasks({ projectId, onOpen, onStarted }: { readonly projectId: string; readonly onOpen: (sliceId: SliceId) => void; readonly onStarted: () => void }) {
  return (
    <DrillPage title="Quick tasks" backLabel="Work" backTo={projectHref(projectId, 'work')} below={<QuickTaskComposer projectId={projectId} onStarted={onStarted} />} flush>
      <QuickTaskSection projectId={projectId} opened={null} onOpen={onOpen} />
    </DrillPage>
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
function DesktopWork({ tests, projectId, onQuickTask, worktrees, children }: { readonly tests: ReactNode; readonly projectId: string; readonly onQuickTask: () => void; readonly worktrees: ReturnType<typeof useWorkLocation>['worktrees']; readonly children: ReactNode }) {
  return (
    <>
      <PageHeader title="Work" meta={tests} actions={<NewWorkMenu projectId={projectId} onQuickTask={onQuickTask} onWorktrees={worktrees.list} onStarted={worktrees.open} />} />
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

type ChecksPanelProps = ProjectRoadmapShellProps['checks'] & { readonly phone: boolean };

function MainTests({ projectId, ...panel }: ChecksPanelProps & { readonly projectId: string }) {
  const ref = { name: 'baseline', projectId } as const;
  const entry = useView(ref);
  const retry = useRetryView(ref);
  const baseline = useLastReady(entry);
  const standing = baseline?.standing;
  const checked = baseline?.checkedAt == null ? null : ago(baseline.checkedAt);
  if (entry.status !== 'error' && standing === 'failing') return <FailingMain projectId={projectId} checked={checked} {...panel} />;
  const passing = checked === null ? 'Main passing' : `Main passing · checked ${checked}`;
  if (!panel.open) {
    if (standing !== 'passing') return null;
    return <span role="status" aria-label={passing} title={passing} className="inline-flex items-center gap-1.5"><StatusDot tone="completed" />main passing</span>;
  }
  const details = entry.status === 'error' ? <PlanError message={entry.message} retry={retry} />
    : baseline === null ? <Skeleton aria-label="Loading main checks" className="h-4 w-40" />
    : <p>{standing === 'passing' ? passing : 'No check result is available for main.'}</p>;
  return <ChecksPanel {...panel} failing={false}>{details}</ChecksPanel>;
}

function ChecksPanel({ phone, open, onOpenChange, failing, children }: ChecksPanelProps & { readonly failing: boolean; readonly children: ReactNode }) {
  if (phone) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange} kind="form" side="bottom" title="Main checks">
        <div className="flex flex-col gap-3 p-4">{children}</div>
      </Sheet>
    );
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button size="sm" variant={failing ? 'danger' : 'outline'}>{failing ? 'Tests failing on main' : 'Main checks'}</Button>
      </PopoverTrigger>
      <PopoverContent aria-label="Main checks" align="end" className="flex w-72 flex-col items-start gap-3">{children}</PopoverContent>
    </Popover>
  );
}

/** Failing tests on main: when they were checked, and `Run again`, which runs the check on main; the `baseline` view then shows how it stands. */
function FailingMain({ projectId, checked, ...panel }: ChecksPanelProps & { readonly projectId: string; readonly checked: string | null }) {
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
    <ChecksPanel {...panel} failing>
      <p>{checked === null ? 'The tests on main are failing.' : `The tests on main failed when checked ${checked}.`} Slices wait until they pass.</p>
      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <Button size="sm" disabled={running} onClick={() => void runAgain()}>{running ? 'Running…' : 'Run again'}</Button>
    </ChecksPanel>
  );
}
