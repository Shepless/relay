import { DecisionReply, StuckBuild } from './SliceCard';
import { OwnerSurface } from './relay/OwnerSurface';
import { parseSurfaceDetails, isDone, sliceStatusOf, type Key, type RpcOutput, type SliceId, type SliceStatus, type RenderedSurface } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { followLink, projectHref, useLocation } from '../layouts/nav';
import { type TypedViewEntry, useLastReady, useTransport, useView } from '../transport/react';
import { describeSurface, ownProblem } from '../transport/error';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ActionMenu } from './relay/Menu';
import { Button } from './relay/Button';
import { plainTitle } from './display-subject';
import { Callout, Skeleton } from './relay/Extras';
import { Textarea } from './relay/Form';
import type { IconName } from './relay/Icon';
import { DrillPage } from './relay/Mobile';
import { FlatGroup } from './relay/Panel';
import { SliceStatusIcon, StatusBadge, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { DetailHeader, Sheet } from './relay/Templates';
import { SegmentedControl } from './relay/SegmentedControl';
import { TabViewport } from './relay/Tabs';
import { httpUrl } from './preview/EmbedCanvas';
import { NoteForm } from './release-parts';
import { ARCHIVE_WARNING, archiveOf } from './ArchiveSlice';
import { PromoteQuickTask, useQuickTasks } from './QuickTaskSection';
import { SliceChangesTab, useSliceDiff, type SliceDiff } from './diff/SliceChangesTab';
import type { ReviewMode } from './diff/ReviewFooter';
import { lookItemsOf } from './diff/LookClosely';
import { PreviewSliceButton, QaProofStrip } from './diff/QaProofStrip';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import { stepTranscriptOf, type TranscriptStep } from './SliceStepTrack';
import { checkReason, SliceTabPanel, sliceTabItems, type Run, type SliceDep, type SliceTab } from './SliceTabs';
import { ExitPresence } from '../ui/presence';
import type { Milestone } from './work-index';
import { statusWords } from './roadmap-card-model';
import { TicketLink } from './TicketLink';

type Detail = RpcOutput<'pipeline.slice'>;
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
/** The pull request a planned slice or a quick task carries. */
type PullRequest = Pick<PlanSlice, 'prNumber' | 'prUrl' | 'prState' | 'relatedPrNumber'>;
type HoldDetail = NonNullable<Detail['holdDetail']>;
type SignOff = Extract<HoldDetail, { code: 'owner_requested' }>;

interface SliceDetailProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  /** Where the slice sits on the roadmap (`M6 · 07k`), shown as the breadcrumb over its title. */
  readonly place?: string | undefined;
  /** The slices it waits on, each opened from its pill. */
  readonly deps?: readonly SliceDep[] | undefined;
  /** Its place in the build queue, while queued. */
  readonly queuePosition?: number | undefined;
  /** The tab it opens on; Overview without one. */
  readonly initialTab?: SliceTab | undefined;
  readonly onClose: () => void;
  /** Shows another slice: one it depends on, or the one a revert made. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

interface SliceSlideOverProps extends Omit<SliceDetailProps, 'sliceId'> {
  /** The slice shown, or null when the slide-over is closed. */
  readonly sliceId: SliceId | null;
}

interface SliceDetailPaneProps extends SliceDetailProps {
  /** The parent the back control names (`M143 · Native Look & Feel`); Back calls `onClose`. */
  readonly backLabel: string;
}

interface SliceDetailPageProps extends SliceDetailProps {
  /** The parent the `'←'` names: the short milestone code. */
  readonly backLabel: string;
  /** Where the page's Back navigates. */
  readonly backTo: string;
}

export function SliceSlideOver({ sliceId, ...body }: SliceSlideOverProps) {
  // System settings take the screen: this sheet's scrim would otherwise cover the Settings Dock and its modal focus trap would
  // keep the dock from being used. The page keeps the slice, so the sheet returns when settings close.
  const settingsOpen = useLocation().settings !== null;
  if (settingsOpen) return null;
  return <ExitPresence value={sliceId}>{(shown) => <SliceBody key={shown} sliceId={shown} {...body} />}</ExitPresence>;
}

const SLICE_BODY_CLASS = 'flex flex-col gap-4 text-[13px]';
const SLICE_TAB_ORDER = sliceTabItems.map((item) => item.value);

/** Desktop: the slice drilled inline into `MasterDetail`'s right pane, with `← <milestone>` in its header; keyed by slice so only this pane remounts. */
export function SliceDetailPane(props: SliceDetailPaneProps) {
  return <SliceDetailPaneBody key={props.sliceId} {...props} />;
}

function SliceDetailPaneBody({ backLabel, ...props }: SliceDetailPaneProps) {
  const detail = useSliceDetail(props);
  return (
    <>
      <DetailHeader back={{ label: backLabel, onBack: props.onClose }} breadcrumb={detail.breadcrumb} title={detail.title} badges={detail.badges} actions={detail.headerControls} />
      {detail.navigation}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-4 py-4 md:px-6">{detail.body}</div>
      {detail.transcriptOverlay}
    </>
  );
}

/** Phone: the slice as a full-screen pushed `'←'` page (short place in the TopBar, full title once below, actions in the footer); keyed by slice. */
export function SliceDetailPage(props: SliceDetailPageProps) {
  return <SliceDetailPageBody key={props.sliceId} {...props} />;
}

function SliceDetailPageBody({ backLabel, backTo, ...props }: SliceDetailPageProps) {
  const detail = useSliceDetail(props);
  return (
    <DrillPage
      title={detail.place ?? 'Slice'}
      backLabel={backLabel}
      backTo={backTo}
      header={<DetailHeader title={detail.title} badges={detail.badges} />}
      below={detail.navigation}
      footer={detail.note ?? detail.controls}
      overlays={detail.transcriptOverlay}
      flush
    >
      <div className="px-4 py-4">{detail.body}</div>
    </DrillPage>
  );
}

/** One read made when the component mounts; its answer, or why it failed. */
function useRead<T>(read: () => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ value: T | null; error: RenderedSurface | null }>({ value: null, error: null });
  const [first] = useState(() => read);
  useEffect(() => {
    let live = true;
    first().then((value) => live && setState({ value, error: null }), (error: unknown) => live && setState({ value: null, error: describeSurface(error) }));
    return () => void (live = false);
  }, [first, attempt]);
  return { ...state, retry: () => {
    setState({ value: null, error: null });
    setAttempt(n => n + 1);
  } };
}

interface RunsRead {
  readonly runs: readonly Run[] | null;
  readonly more: boolean;
  readonly total: number;
  readonly error: RenderedSurface | null;
}

/** The slice's runs follow lifecycle moves and worker sessions, which can appear after their dispatch starts. */
function useRuns(projectId: string, shown: Shown | null): RunsRead {
  const socket = useTransport();
  const [state, setState] = useState<RunsRead>({ runs: null, more: false, total: 0, error: null });
  const sliceId = shown?.detail.sliceId;
  const moved = movedKey(shown);
  // Dual-review lanes share a step name, so `steps` shows one of them: the live lanes carry every running dispatch's session.
  const identities = JSON.stringify([shown?.detail.steps.map((step) => [step.dispatchId, step.sessionId]), shown?.detail.lanes?.map((lane) => [lane.dispatchId, lane.sessionId])]);
  useEffect(() => {
    if (sliceId === undefined || moved === null) return undefined;
    let live = true;
    socket.call('pipeline.runs', { scope: 'list', sliceId }, projectId)
      .then((page) => live && setState({ runs: page.runs, more: page.more, total: page.total ?? page.runs.length, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: describeSurface(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, moved, identities]);
  return state;
}

type SliceEvent = Detail['events'][number];

/** The runs and events read so far, older pages included. */
interface History {
  readonly runs: readonly Run[];
  readonly moreRuns: boolean;
  readonly events: readonly SliceEvent[];
  readonly moreEvents: boolean;
}

/** `newer` over `older`: a run it names replaces the older copy. Newest first. */
const mergeRuns = (older: readonly Run[], newer: readonly Run[]): readonly Run[] => {
  const fresh = new Set(newer.map((run) => run.runId));
  return [...newer, ...older.filter((run) => !fresh.has(run.runId))].sort((a, b) => b.startedAt - a.startedAt);
};

/** A page never splits the events of one instant, so each instant is taken whole from the newer read that has it. */
const mergeEvents = (older: readonly SliceEvent[], newer: readonly SliceEvent[]): readonly SliceEvent[] => {
  const fresh = new Set(newer.map((event) => event.at));
  return [...newer, ...older.filter((event) => !fresh.has(event.at))].sort((a, b) => b.at - a.at);
};

/** The slice's runs and events, with `loadOlder` reading the next older page of whichever has more. */
function useHistory(projectId: string, detail: Detail | null, latest: RunsRead) {
  const socket = useTransport();
  const [kept, setKept] = useState<History | null>(null);
  const [paging, setPaging] = useState<{ readonly busy: boolean; readonly error: RenderedSurface | null }>({ busy: false, error: null });
  const live: History = { runs: latest.runs ?? [], moreRuns: latest.more, events: detail?.events ?? [], moreEvents: detail?.more ?? false };
  const history: History = kept === null ? live
    : { ...kept, runs: mergeRuns(kept.runs, live.runs), events: mergeEvents(kept.events, live.events) };
  // Kept as they arrive, so what new activity pushes out of the live window stays on screen.
  useEffect(() => {
    setKept((was) => was && { ...was, runs: mergeRuns(was.runs, latest.runs ?? []), events: mergeEvents(was.events, detail?.events ?? []) });
  }, [latest.runs, detail?.events]);
  const loadOlder = () => {
    if (detail === null || paging.busy) return;
    const { sliceId } = detail;
    setPaging({ busy: true, error: null });
    const oldestRun = history.runs.at(-1);
    const oldestEvent = history.events.at(-1);
    Promise.all([
      history.moreRuns && oldestRun ? socket.call('pipeline.runs', { scope: 'list', sliceId, before: oldestRun.startedAt }, projectId) : null,
      history.moreEvents && oldestEvent ? socket.call('pipeline.slice', { sliceId, before: oldestEvent.at }, projectId) : null,
    ]).then(([runs, slice]) => {
      setKept({
        runs: runs === null ? history.runs : mergeRuns(runs.runs, history.runs),
        moreRuns: runs === null ? history.moreRuns : runs.more,
        events: slice === null ? history.events : mergeEvents(slice.events, history.events),
        moreEvents: slice === null ? history.moreEvents : slice.more,
      });
      setPaging({ busy: false, error: null });
    }, (failure: unknown) => setPaging({ busy: false, error: describeSurface(failure) }));
  };
  return {
    runs: latest.runs === null ? null : history.runs,
    events: history.events,
    older: { more: history.moreRuns || history.moreEvents, total: latest.total, busy: paging.busy, error: paging.error, load: loadOlder },
  };
}

/** The slice and its status, once the view has it. */
interface Shown { readonly detail: Detail; readonly status: SliceStatus }

/** What changes as the slice moves: its status and hold, its step, and each step's state; null until it loads. */
const movedKey = (shown: Shown | null): string | null =>
  shown === null ? null
    : [shown.status.kind, 'code' in shown.status ? shown.status.code : '', shown.detail.currentStep, shown.detail.steps.map((step) => step.status).join()].join('|');

/** `M6 · 07k` as its milestone and the slice's code; the code never holds the separator, so the last one splits them. */
function crumbsOf(place: string): readonly [string, string] {
  const at = place.lastIndexOf(' · ');
  return at === -1 ? [place, ''] : [place.slice(0, at), place.slice(at + 3)];
}

const tabOf = (value: string): SliceTab => (value === 'plan' || value === 'checks' || value === 'changes' || value === 'timeline' ? value : 'overview');

const sliceTitle = (item: { readonly title: string } | null) => plainTitle(item?.title ?? '') || 'Slice';

const canPutBack = (shown: Shown | null) => shown !== null && allowed(shown.status).includes('Put back');

const useTab = (initial: SliceTab = 'overview') => useState<SliceTab>(initial);

/** Shared slice detail state and sub-views used by `SliceSlideOver`, `SliceDetailPane` and `SliceDetailPage`. */
function useSliceDetail({ projectId, sliceId, place: suppliedPlace, deps, queuePosition, initialTab, onClose, onOpenSlice }: SliceDetailProps) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [tab, setTab] = useTab(initialTab);
  const [putting, setPutting] = useState(false);
  const [opened, setOpened] = useState<TranscriptStep | null>(null);
  const entry = useView({ name: 'slice', projectId, sliceId });
  const detail = useLastReady(entry);
  const item = useRead(() => socket.call('roadmap.item', { target: 'slice', sliceId }, projectId));
  const shown = detail === null ? null : { detail, status: statusOf(detail, queuePosition) };
  const runs = useRuns(projectId, shown);
  const history = useHistory(projectId, detail, runs);
  const changes = useSliceDiff(projectId, sliceId, movedKey(shown));
  const { code, place, ...planned } = usePlanSlice(projectId, sliceId, suppliedPlace);
  const actions = useActions(projectId, sliceId, onOpenSlice, onClose);
  const quick = useQuickPromotion(projectId, sliceId, planned, actions.fail);
  const { pr } = quick;
  const label = place ?? quick.label;
  const failed = firstError(entry, detail, item.error, actions.error, runs.error);
  // a slice that moved on (put back, built) no longer offers the note it was asked for
  const note = putting && canPutBack(shown) ? (
    <NoteForm confirm="Put back" prompt="Why put it back" busy={actions.busy} onCancel={() => setPutting(false)}
      onSend={(reason) => { setPutting(false); void actions.putBack(reason); }} />
  ) : null;
  const controls = shown === null ? null : (
    <FooterControls phone={phone} promote={quick.button('md')}><SliceActions status={shown.status} actions={actions} touch={phone} onPutBack={() => setPutting(true)} /></FooterControls>
  );
  const headerControls = shown === null ? null : <>{quick.button('sm')}<SliceActions status={shown.status} actions={actions} touch={false} inHeader onPutBack={() => setPutting(true)} /></>;
  const title = sliceTitle(item.value);
  const notice = holdOf({ tab, shown, projectId, actions, changes, title });
  const header = sliceHeader(label, shown, <TicketLink projectId={projectId} ticket={quick.ticket} />);
  const navigation = <SliceNavigation failed={failed} ready={shown !== null} tab={tab} onTab={setTab} />;
  const body = (
    <TabViewport order={SLICE_TAB_ORDER} value={tab} className={SLICE_BODY_CLASS}>
      {tab === 'overview' && <PullSection projectId={projectId} link={pr} parent={planned.parent} />}
      {shown !== null ? (
        <SliceContent projectId={projectId} sliceId={sliceId} changes={changes} shown={shown} tab={tab} notice={notice} branch={pr?.deliveryBranch} phone={phone} note={note} plan={planOf(item)} runs={history.runs} events={history.events} older={history.older} deps={deps}
          place={place} actions={actions} onOpenSlice={onOpenSlice} onOpenTranscript={setOpened} />
      ) : entry.status !== 'error' && <div aria-busy="true" aria-label="Loading slice"><Skeleton className="shimmer h-24" /></div>}
    </TabViewport>
  );
  const transcriptOverlay = <AgentTranscriptSlideOver projectId={projectId} agent={liveTranscriptOf(opened, detail, code, title)} onClose={() => setOpened(null)} />;
  return { phone, place: label, title, ...header, note, controls, headerControls, navigation, body, transcriptOverlay };
}

/** The footer's buttons; a phone gives `promote` a row of its own, since beside three actions it is wider than 390px. */
function FooterControls({ phone, promote, children }: { readonly phone: boolean; readonly promote: ReactNode; readonly children: ReactNode }) {
  if (!phone || !promote) return <>{promote}{children}</>;
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      {promote}
      <div className="flex min-w-0 gap-2 [&>button]:flex-1">{children}</div>
    </div>
  );
}

/** What a standalone quick task adds to its detail: its pull request, what it is called in place of a roadmap place, and its promotion. */
function useQuickPromotion(projectId: string, sliceId: SliceId, planned: { readonly pr: PlanSlice | undefined; readonly ticket: Key | undefined }, onError: (error: RenderedSurface | null) => void) {
  const task = useQuickTasks(projectId).tasks?.find((each) => each.sliceId === sliceId);
  return {
    pr: planned.pr ?? task,
    /** The backlog item its plan or the task was started from. */
    ticket: planned.ticket ?? task?.ticket,
    label: task === undefined ? undefined : 'Quick task',
    button: (size: 'sm' | 'md') => task && <PromoteQuickTask projectId={projectId} task={task} size={size} onError={onError} />,
  };
}

function SliceBody(props: SliceDetailProps) {
  const detail = useSliceDetail(props);
  return (
    <>
      <Sheet open onOpenChange={(open) => !open && props.onClose()} kind="inspector" className="max-md:h-[92vh] [&_[data-slot=sheet-inner]>footer]:justify-end [&_[data-slot=sheet-head]>div]:items-start"
        wrapTitle title={detail.title}
        breadcrumb={detail.breadcrumb}
        badges={detail.badges}
        footer={detail.phone ? detail.note ?? detail.controls : detail.controls}
        below={detail.navigation}>
        <div className="px-4 py-4 md:px-6">
          {detail.body}
        </div>
      </Sheet>
      {detail.transcriptOverlay}
    </>
  );
}

function SliceNavigation({ failed, ready, tab, onTab }: { failed: RenderedSurface | null; ready: boolean; tab: SliceTab; onTab: (next: SliceTab) => void }) {
  return (
    <div className="border-b border-hairline px-4 pt-0.5 pb-2.5 md:px-6 md:pt-0 md:pb-4 [&_button]:px-1">
      {failed !== null && <OwnerSurface variant="inline" className="mb-2" surface={failed} />}
      {ready && <SegmentedControl block size="slim" aria-label="Slice details" value={tab} onValueChange={(value) => onTab(tabOf(value))} items={sliceTabItems} />}
    </div>
  );
}

/** The transcript uses the rail's unpadded sibling rank, even when Work supplies a filtered breadcrumb. */
function usePlanSlice(projectId: string, sliceId: SliceId, suppliedPlace: string | undefined) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  return useMemo(() => {
    for (const milestone of plan?.milestones ?? []) {
      const { code, title, slices, ticket } = milestone;
      const index = slices.findIndex((slice) => slice.sliceId === sliceId);
      if (index === -1) continue;
      const rank = index + 1;
      return {
        pr: slices[index], parent: milestone,
        ticket,
        code: code === null ? null : `${code}-${rank}`,
        place: suppliedPlace ?? `${code ?? title} · ${String(rank).padStart(2, '0')}`,
      };
    }
    return { pr: undefined, ticket: undefined, code: null, place: suppliedPlace };
  }, [plan, sliceId, suppliedPlace]);
}

/** The opened step as the slice view now has it, so a step that finishes while its transcript is open shows it ended. */
function liveTranscriptOf(opened: TranscriptStep | null, detail: Detail | null, code: string | null, title: string) {
  if (opened === null) return null;
  const live = detail?.steps.find((step) => step.sessionId === opened.sessionId && step.name === opened.name);
  return stepTranscriptOf(code ?? title, live ?? opened);
}

/** The first failure of the slice's reads and changes, said once. */
function firstError(entry: TypedViewEntry<'slice'>, detail: Detail | null, ...errors: readonly (RenderedSurface | null)[]) {
  if (entry.status === 'error' && detail === null) return describeSurface(entry.failure);
  return errors.find((error) => error !== null) ?? null;
}

interface SliceContentProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly changes: SliceDiff;
  readonly shown: Shown;
  readonly tab: SliceTab;
  readonly notice: ReactNode;
  readonly branch: string | null | undefined;
  readonly phone: boolean;
  /** The put-back note being asked for, shown in the body on desktop (the phone's footer carries it there). */
  readonly note: ReactNode;
  readonly plan: string | undefined;
  readonly runs: readonly Run[] | null;
  readonly events: readonly SliceEvent[];
  readonly older: ReturnType<typeof useHistory>['older'];
  readonly deps: readonly SliceDep[] | undefined;
  readonly place: string | undefined;
  readonly actions: Actions;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenTranscript: (step: TranscriptStep) => void;
}

/** The selected tab and any desktop put-back form. */
function SliceContent({ projectId, sliceId, changes, shown, tab, notice, branch, phone, note, plan, runs, events, older, deps = [], place, actions, onOpenSlice, onOpenTranscript }: SliceContentProps) {
  return (
    <>
      {note !== null && !phone && (
        <FlatGroup label="Put back" className="max-md:-mx-4">
          <div className="flex min-w-0 items-start gap-3 py-2 max-md:px-4">{note}</div>
        </FlatGroup>
      )}
      {tab === 'changes' && (
        <SliceChangesTab projectId={projectId} sliceId={sliceId} changes={changes} review={reviewOf(shown.status)} busy={actions.busy} looks={lookItemsOf(shown.detail.evidence)} attachments={shown.detail.attachments}
          onReview={(approve, note) => actions.resolve(resolveReview(shown.status, approve, note))} />
      )}
      <SliceTabPanel projectId={projectId} tab={tab} notice={notice && <div hidden={phone && note !== null}>{notice}</div>} branch={changes.diff?.worktree?.branch ?? branch} {...shown} plan={plan} runs={runs} history={{ events, ...older }} deps={deps} onOpenSlice={onOpenSlice} onError={actions.fail} onOpenTranscript={onOpenTranscript}
        diff={changes.diff} place={place} milestoneLabel={place === undefined ? undefined : crumbsOf(place)[0]} />
    </>
  );
}

function sliceHeader(place: string | undefined, shown: Shown | null, ticket: ReactNode) {
  return {
    breadcrumb: place && crumbsOf(place).filter(Boolean).join(' › '),
    badges: shown && <><SliceMetadata {...shown} />{ticket}</>,
  };
}

function SliceMetadata({ detail, status }: Shown) {
  return (
    <>
      <WorkTypeLabel type={workTypeFromSlug(detail.workflowSlug)} />
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
        <SliceStatusIcon status={status} size={14} animate={false} />{statusWords(status)}
      </span>
    </>
  );
}

type SavedPull = NonNullable<Extract<RpcOutput<'external.items'>, { op: 'pull_status' }>['status']>;
type Conversation = NonNullable<SavedPull['detail']>;

export function PullSection({ projectId, link, parent }: {
  projectId: string; link: PullRequest | undefined; parent?: Milestone | undefined;
}) {
  if (link) {
    const number = pullNumber(link);
    if (number != null && Number.isSafeInteger(number)) return <SelectedPull projectId={projectId} link={link} number={number} />;
  }
  const url = httpUrl(link?.prUrl ?? null);
  if (url) return <a className="touch-target text-primary" href={url} target="_blank" rel="noreferrer">Pull request</a>;
  if (parent?.prNumber == null) return null;
  return <a className="touch-target inline-flex items-center text-primary tabular-nums" href={projectHref(projectId, 'work', { milestone: parent.milestoneId })} onClick={followLink}>Milestone PR #{parent.prNumber}</a>;
}

function pullNumber(link: PullRequest) {
  const saved = link.prUrl?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/([1-9]\d*)$/i);
  return link.prNumber ?? (saved ? Number(saved[1]) : link.relatedPrNumber);
}

function SelectedPull({ projectId, link, number }: { projectId: string; link: PullRequest; number: number }) {
  const view = useView({ name: 'pullSummary', projectId });
  const summary = view.status === 'ready' ? view.value : null;
  const repo = summary?.repo;
  const github = repo && `https://github.com/${repo}/pull/${number}`;
  const url = httpUrl(link.prUrl ?? github ?? null);
  const label = `${link.relatedPrNumber === number ? 'Related fix' : 'Pull request'} #${number}`;
  const terminal = link.prState === 'merged' ? 'Merged' : link.prState === 'closed' ? 'Closed' : null;

  function renderStatus() {
    if (view.status === 'loading') return <Skeleton className="h-10 w-full" />;
    if (!summary) return 'Status unavailable';
    if (!repo || !github) return terminal ?? 'Tracking off';
    if (url?.toLowerCase() !== github.toLowerCase()) return 'Status unavailable';
    const row = summary.pulls.find(pull => pull.prNumber === number);
    return <PullRead key={JSON.stringify([projectId, github, row?.evidenceRevision])} projectId={projectId} repo={repo}
      number={number} terminal={terminal} threads={row?.openThreads} partial={row?.threadsPartial === true} />;
  }

  return (
    <FlatGroup label={label} icon="git-pull-request" actions={url && <a className="touch-target inline-flex items-center text-primary" href={url} target="_blank" rel="noreferrer">GitHub</a>}>
      <div className="flex min-w-0 flex-col gap-2 text-sm wrap-anywhere tabular-nums">
        {renderStatus()}
      </div>
    </FlatGroup>
  );
}

interface PullContextProps {
  terminal: string | null;
  threads: number | null | undefined;
  partial: boolean;
}

function PullRead({ projectId, repo, number, ...context }: PullContextProps & {
  projectId: string; repo: string; number: number;
}) {
  const socket = useTransport();
  const { value, error, retry } = useRead(() => socket.call('external.items', { op: 'pull_status', prNumber: number }, projectId));
  const failure = error ?? (value?.op === 'fault' ? describeSurface(ownProblem(value.fault.message)) : null);
  if (failure) return <OwnerSurface variant="inline" projectId={projectId} surface={failure} onRetry={retry} />;
  if (!value) return <Skeleton className="h-10 w-full" />;
  if (value.op !== 'pull_status' || value.prNumber !== number || value.status?.repo !== repo) return <p>{context.terminal ?? 'Status unknown'}</p>;
  return <PullContent status={value.status} {...context} />;
}

function PullContent({ status, terminal, threads, partial }: PullContextProps & { status: SavedPull }) {
  const detail = status.detail;
  return <>
    {detail?.title && <strong>{plainTitle(detail.title)}</strong>}
    <p>{pullWords(status, terminal)}</p>
    {threads != null && !terminal && status.state === 'OPEN' && <p>{threads}{partial && '+'} open {threads === 1 && !partial ? 'thread' : 'threads'}</p>}
    {detail && <PullEvidence detail={detail} />}
  </>;
}

function checkWords(status: SavedPull) {
  return status.checks === 'NONE' ? 'No checks' : status.checks === 'FAILURE' ? 'Checks failed'
    : status.checks === 'SUCCESS' ? 'Checks passed' : `Checks ${status.checks?.toLowerCase() ?? 'unknown'}`;
}

function partialEvidence({ checksPartial, activityPartial, detail }: SavedPull) {
  return checksPartial || activityPartial || detail?.partial || detail?.activityPartial || detail?.checksPartial;
}

function pullWords(status: SavedPull, terminal: string | null) {
  const state = terminal ?? (status.state && { OPEN: 'Open', CLOSED: 'Closed', MERGED: 'Merged', GONE: 'Unavailable' }[status.state]) ?? 'Unknown';
  const review = status.review ? status.review.charAt(0).toUpperCase() + status.review.slice(1).toLowerCase().replaceAll('_', ' ') : 'Review unknown';
  const conflicts = !status.conflictCertain || status.conflicting == null ? 'Conflict unknown' : status.conflicting ? 'Conflict' : 'No conflicts';
  return [status.stale && 'Stale', state, status.draft && 'Draft', checkWords(status), review, conflicts,
    partialEvidence(status) && 'Partial',
  ].filter(Boolean).join(' · ');
}

function PullEvidence({ detail }: { detail: Conversation }) {
  const messages = detail.groups.map((): Conversation['items'][number][] => []);
  for (const item of detail.items) messages[item.g]?.push(item);
  return <>
    {detail.failedChecks.map((check, index) => (
      <div key={index} className="border-t border-hairline pt-2">
        {check.url ? <a className="text-primary hover:underline" href={check.url} target="_blank" rel="noreferrer">{check.name}</a> : <strong>{check.name}</strong>}
        {check.annotations.map((note, i) => <p key={i} className="whitespace-pre-wrap">{[note.path, note.line].filter(Boolean).join(':')} {note.message}{note.excerpted && '…'}</p>)}
        {check.truncated && <p>Some annotations omitted</p>}
      </div>
    ))}
    {detail.groups.map((group, index) => (
      <div key={index} className="flex min-w-0 flex-col gap-1 border-t border-hairline pt-2">
        <p className="small text-muted-foreground">{group.path ?? group.kind}{group.line && `:${group.startLine ? group.startLine + '–' : ''}${group.line}`}{group.outdated && ' · Outdated'}{group.partial && ' · Partial'}</p>
        {messages[index]?.map(item => (
          <div key={item.id}>
            <strong>{item.author.login}</strong> <span className="small text-muted-foreground">{[item.author.role, item.verdict, item.at].filter(Boolean).join(' · ')}</span>
            <p className="whitespace-pre-wrap">{item.body}{item.excerpted && '…'}</p>
          </div>
        ))}
      </div>
    ))}
  </>;
}

/** The plan once read; empty when it could not be, so the tabs stop waiting for it. */
const planOf = (item: { readonly value: { readonly plan: string } | null; readonly error: RenderedSurface | null }): string | undefined => (item.error === null ? item.value?.plan : '');

/** The slice's one status, worked out once for the header, the track, the hold card and the tabs. */
const statusOf = (detail: Detail, queuePosition: number | undefined): SliceStatus =>
  sliceStatusOf(detail, queuePosition === undefined ? {} : { queuePosition });

/** Every change the slide-over makes to its slice: one at a time, a failure said once in its header. */
function useActions(projectId: string, sliceId: SliceId, onOpenSlice: (sliceId: SliceId) => void, onClose: () => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [error, fail] = useState<RenderedSurface | null>(null);
  const run = useCallback(async (change: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    fail(null);
    let ok = true;
    await change().catch((failure: unknown) => {
      ok = false;
      fail(describeSurface(failure));
    });
    setBusy(false);
    return ok;
  }, []);
  return {
    busy, error, fail, submitted,
    build: () => run(() => socket.call('pipeline.build', { target: 'slice', sliceId }, projectId)),
    stop: (unqueue: boolean) => run(() => socket.call('pipeline.stop', { target: 'slice', sliceId, ...(unqueue ? { unqueue } : {}) }, projectId)),
    retry: () => run(() => socket.call('pipeline.retry', { target: 'slice', sliceId }, projectId)),
    putBack: (reason: string) => run(() => socket.call('pipeline.putBack', { sliceId, reason }, projectId)),
    revert: () => run(async () => onOpenSlice((await socket.call('pipeline.revert', { sliceId }, projectId)).sliceId)),
    remove: () => run(async () => {
      await socket.call('roadmap.remove', { target: 'slice', sliceId }, projectId);
      onClose();
    }),
    archive: (discards: boolean) => run(async () => {
      await socket.call('roadmap.archiveSlice', { sliceId, archived: true, ...(discards ? { stopIfActive: true } : {}) }, projectId);
      onClose();
    }),
    resolve: (input: Resolve) => run(async () => {
      const result = await socket.call('pipeline.resolve', { sliceId, ...input }, projectId);
      if (input.of === 'failure' && input.expectedHold) setSubmitted(JSON.stringify(input.expectedHold));
      if (!result.ok) {
        socket.refreshView({ name: 'slice', projectId, sliceId });
        throw ownProblem('The slice changed. Review the latest checks before approving.');
      }
    }),
  };
}
type Resolve = { of: 'gate'; approve: boolean; note?: string; revise?: boolean } | { of: 'failure'; settle: 'retry' | 'accept'; note?: string; expectedHold?: SignOff['expectedHold'] };
type Actions = ReturnType<typeof useActions>;

/** What the Changes tab can answer: the owner gate, or a decision the slice is held for. */
/** Finished slices hand comments to Lead; other holds than the gate and a failure decision leave the diff read-only. */
const reviewOf = (status: SliceStatus): ReviewMode | null =>
  isDone(status) ? 'lead' : status.kind !== 'waiting_owner' ? null
    : status.code === 'waiting_owner' ? 'gate'
      : status.code === 'needs_decision' ? 'needs_decision' : null;

/** The review's answer as a resolve: approving (or accepting) as is, or sending the comments to the repair step. */
function resolveReview(status: SliceStatus, approve: boolean, note: string): Resolve {
  if (reviewOf(status) === 'needs_decision') return approve ? { of: 'failure', settle: 'accept' } : { of: 'failure', settle: 'retry', note };
  return approve ? { of: 'gate', approve: true } : { of: 'gate', approve: false, note, revise: true };
}

type Act = 'Build' | 'Unqueue' | 'Stop' | 'Retry' | 'Revert' | 'Put back';
/**
 * The actions each status allows, each once. A hold's card carries its own way on (resume, retry, settle), so the
 * header does not offer it again.
 */
const STATUS_ACTS: Readonly<Record<SliceStatus['kind'], readonly Act[]>> = {
  planned: ['Build'], queued: ['Unqueue', 'Put back'], building: ['Stop', 'Put back'], retrying: ['Stop', 'Put back', 'Retry'],
  waiting_owner: ['Stop', 'Put back'], held: ['Stop', 'Put back'], stopped: ['Put back', 'Retry'], merged: ['Revert'], released: ['Revert'],
};

/** A hold met before the build started (a preflight hold) leaves the slice queued, with nothing running to stop: it is unqueued. */
const allowed = (status: SliceStatus): readonly Act[] => {
  const acts = STATUS_ACTS[status.kind];
  return 'queued' in status && status.queued ? acts.map((act) => (act === 'Stop' ? 'Unqueue' : act)) : acts;
};

const ACTION_ICON: Partial<Record<Act, IconName>> = { Build: 'wrench', Retry: 'rotate-ccw', Stop: 'square', Revert: 'rotate-ccw' };

interface SliceActionsProps {
  readonly status: SliceStatus;
  readonly actions: Actions;
  /** The sticky phone footer: 36px drawn buttons sharing its width. */
  readonly touch: boolean;
  /** Desktop inline `DetailHeader`: compact `sm` actions aligned to the right without `mr-auto`. */
  readonly inHeader?: boolean;
  readonly onPutBack: () => void;
}

/** The slice's actions as buttons in the sticky footer or desktop `DetailHeader`: shown in one place, never both. */
function SliceActions({ status, actions, touch, inHeader = false, onPutBack }: SliceActionsProps) {
  const [confirming, setConfirming] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const acts = allowed(status);
  const archivable = archiveOf(status);
  // only a slice that never ran can be deleted; anything with a run keeps its history
  const deletable = status.kind === 'planned';
  const run: Readonly<Record<Exclude<Act, 'Put back'>, () => Promise<boolean>>> = {
    Build: actions.build, Unqueue: () => actions.stop(true), Stop: () => actions.stop(false), Retry: actions.retry, Revert: actions.revert,
  };
  return (
    <>
      {archivable !== null && <ActionMenu label="Slice actions" size={inHeader ? 'sm' : 'md'} {...(touch ? { className: 'flex-none!' } : {})} items={[
        { id: 'archive', label: 'Archive slice', icon: 'archive', disabled: actions.busy, onSelect: () => (archivable.discards ? setArchiving(true) : void actions.archive(false)) },
        ...(deletable ? [{ id: 'delete', label: 'Delete slice', icon: 'trash-2' as const, destructive: true, disabled: actions.busy, onSelect: () => setConfirming(true) }] : []),
      ]} />}
      {acts.map((act) => (
        <Button key={act} variant={act === 'Build' || act === 'Retry' ? 'primary' : 'outline'} size={inHeader ? 'sm' : 'md'}
          block={touch && (act === 'Stop' || act === 'Put back')}
          className={!inHeader && (act === 'Stop' || act === 'Unqueue') ? 'mr-auto rounded-full' : 'rounded-full'}
          {...(ACTION_ICON[act] && { icon: ACTION_ICON[act] })} disabled={actions.busy}
          onClick={act === 'Put back' ? onPutBack : () => void run[act]()}>{act}</Button>
      ))}
      <ConfirmModal
        open={archiving && archivable?.discards === true}
        title="Archive slice"
        message={ARCHIVE_WARNING}
        action="Stop and archive"
        onCancel={() => setArchiving(false)}
        onConfirm={() => {
          setArchiving(false);
          void actions.archive(true);
        }}
      />
      <ConfirmModal
        open={confirming && deletable}
        title="Delete slice"
        message="Delete this planned slice and its plan? It has never run, and this cannot be undone."
        action="Delete slice"
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void actions.remove();
        }}
      />
    </>
  );
}

function holdOf({ tab, shown, projectId, actions, changes, title }: Pick<SliceContentProps, 'tab' | 'projectId' | 'actions' | 'changes'> & {
  readonly shown: Shown | null; title: string;
}) {
  if (tab !== 'overview' || shown === null) return null;
  if (shown.status.kind === 'retrying') return <Callout tone="attention" icon="rotate-ccw" title="Retry scheduled"
    description="Relay will retry automatically. Choose Retry to start now." />;
  if (!('code' in shown.status)) return null;
  return <PausedBuild projectId={projectId} title={title} actions={actions} worktree={changes.diff?.worktree ?? null} detail={shown.detail} status={shown.status} />;
}

type HeldStatus = Extract<SliceStatus, { code: string }>;

function PausedBuild({ detail, status, projectId, title, worktree, actions }: {
  detail: Detail; status: HeldStatus; projectId: string; title: string; worktree: { readonly path: string } | null; actions: Actions;
}) {
  const { code } = status;
  const found = detail.holdDetail?.code === code ? detail.holdDetail : null;
  const reason = status.reason;
  if (code === 'waiting_owner') return <GateCard projectId={projectId} attachments={detail.attachments} worktree={worktree} actions={actions} />;
  if (code === 'needs_decision') return (
    <div role="region" aria-label={status.label}>
      <DecisionReply key={found?.code === code ? found.dispatchId : reason} reason={reason} detail={found} busy={actions.busy} resolve={actions.resolve} />
    </div>
  );
  if (code === 'escalation_exhausted') return (
    <div role="region" aria-label={status.label}>
      <StuckBuild title={title} reason={reason} detail={found} projectId={projectId} />
    </div>
  );
  if (code === 'owner_requested') return found?.code === code
    ? <CheckApproval detail={found} actions={actions} projectId={projectId} title={title} />
    : <PendingApproval status={status} actions={actions} />;
  return <HoldNotice status={status} found={found} actions={actions} projectId={projectId} title={title} />;
}

/** Never approve without the current snapshot. A request for changes just needs a resume. */
function PendingApproval({ status, actions }: { status: HeldStatus; actions: Actions }) {
  const signOff = status.kind === 'waiting_owner' && status.signOff;
  const heading = signOff ? signOff.heading : plainTitle(parseSurfaceDetails(status.reason).sentence);
  return <div role="region" aria-label={heading}>
    <Callout tone="attention" icon="circle-alert" title={heading} actions={
      <Button disabled={actions.busy} onClick={actions.retry}>{signOff ? 'Re-run checks' : 'Resume'}</Button>
    } />
  </div>;
}

function holdOutput(status: HeldStatus, found: HoldDetail | null) {
  switch (status.code) {
    case 'merge_failed':
    case 'check_did_not_run':
      return (found?.code === status.code && found.lastError) || status.reason;
    case 'baseline_failing':
      return (found?.code === status.code && found.summary) || status.reason;
    default:
      return '';
  }
}

function HoldNotice({ status, found, actions, projectId, title }: {
  status: HeldStatus; found: HoldDetail | null; actions: Actions; projectId: string; title: string;
}) {
  const { code } = status;
  const { retry } = actions;
  const files = found?.code === 'merge_failed' ? found.files : [];
  const parsed = parseSurfaceDetails(holdOutput(status, found));
  const missing = found?.code === 'no_model' ? found.missingSlots : [];
  return (
    <div role="region" aria-label={statusWords(status)} className="min-w-0 space-y-2 wrap-anywhere">
      <OwnerSurface key={code} projectId={projectId}
        surface={{
          code: `hold.${code}`,
          highlights: [...files, ...parsed.highlights],
          detail: parsed.details ?? parsed.sentence,
        }}
        leadDraft={['Please help with “' + title + '”.', parsed.sentence, ...files, ...parsed.highlights].join('\n')}
        actionsDisabled={actions.busy} onRetry={retry} onResume={retry} onRunAgain={retry} />
      {missing.length > 0 && <ul className="flex flex-col gap-1">
        {missing.map(slot => <li key={slot.runner + '/' + slot.model} className="flex items-center justify-between gap-2">
          <span className="text-xs">{slot.model}</span>
          <StatusBadge tone="needs_user" icon={false}>{SLOT_REASON[slot.reason]}</StatusBadge>
        </li>)}
      </ul>}
      {code === 'quota' && <p>{quotaMessage(found?.code === code ? found.earliestResetAt : null)}</p>}
    </div>
  );
}

function quotaMessage(reset: number | null | undefined) {
  return `Resumes automatically ${reset == null ? 'when usage resets' : 'at ' + when(reset)}, or switch models in workflow settings.`;
}

function nextDestination(target: SignOff['destination']): string {
  switch (target.mode) {
    case 'no_merge': return 'Next, this slice continues without a merge or pull request.';
    case 'direct': return `Next, this slice merges directly into ${target.branch ?? 'the target branch'}.`;
    case 'pull_request': return `Next, Relay opens a pull request into ${target.branch ?? 'the target branch'}${target.autoMerge ? ' with auto-merge enabled' : ''}.`;
    case 'pr_fix': return `Next, Relay updates pull request #${target.number} on ${target.branch}.`;
    case 'milestone_branch': {
      const name = [target.code, target.branch].filter(Boolean).join(' · ');
      return `Next, this slice joins the milestone branch${name ? ' (' + name + ')' : ''}. No pull request is opened yet.`;
    }
  }
}

function CheckApproval({ detail, actions, projectId, title }: { detail: SignOff; actions: Actions; projectId: string; title: string }) {
  const { checks, expectedHold, destination } = detail;
  const rows = checks.map(check => ({ ...check, ...checkReason(check.reason ?? '') }));
  const failed = rows.filter(check => check.status === 'failed');
  const logs = rows.flatMap(row => row.log ? [row.text + '\n' + row.log] : []);
  const disabled = actions.busy || actions.submitted === JSON.stringify(expectedHold);
  return (
    <FlatGroup label="Checks to review" className="wrap-anywhere tabular-nums max-md:[&>h2]:px-0">
      <ol className="divide-y divide-hairline">
        {rows.map(check => (
          <li key={check.checkId} className="space-y-1 py-2">
            <div className="flex flex-wrap justify-between gap-1">
              <strong className="whitespace-pre-wrap">{check.text}</strong>
              <span className="caption">{check.status === 'failed' ? 'Failed' : 'No rule'}</span>
            </div>
            {check.proof && <p className="whitespace-pre-wrap text-muted-foreground">Proof requested · {check.proof}</p>}
            {check.summary && <p className="text-xs text-muted-foreground">{check.summary}</p>}
          </li>
        ))}
      </ol>
      <p className="py-2">{nextDestination(destination)}</p>
      <OwnerSurface variant="inline" projectId={projectId}
        key={expectedHold.revision}
        surface={{
          code: 'hold.owner_requested', params: { failed: failed.length },
          highlights: rows.flatMap(row => row.highlights), detail: logs.join('\n\n'),
        }}
        leadDraft={['Please fix the failed checks for “' + title + '”.', ...failed.flatMap(row => [row.text, row.summary, ...row.highlights])].filter(Boolean).join('\n')}
        actionsDisabled={disabled}
        onApprove={!checks.length ? undefined : () => actions.resolve({ of: 'failure', settle: 'accept', expectedHold })}
        onRunAgain={() => actions.resolve({ of: 'failure', settle: 'retry', expectedHold })} />
    </FlatGroup>
  );
}

const SLOT_REASON = { unconfigured: 'Not set up', signed_out: 'Signed out', unavailable: 'Unavailable', over_quota: 'Over quota' } as const;

/** The gate: approve, or send it back with a note saying what to change (the note is then required). */
function GateCard({ projectId, attachments, worktree, actions }: { readonly projectId: string; readonly attachments: Detail['attachments']; readonly worktree: { readonly path: string } | null; readonly actions: Actions }) {
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const trimmed = note.trim();
  const changes = () => (trimmed === '' ? setMissing(true) : void actions.resolve({ of: 'gate', approve: false, note: trimmed, revise: true }));
  return (
    <div role="region" aria-label="Ready for your review" className="space-y-2">
      <div className="flex flex-col gap-2">
        <QaProofStrip projectId={projectId} attachments={attachments} />
        {worktree !== null && <div className="flex"><PreviewSliceButton projectId={projectId} worktree={worktree} /></div>}
        <Textarea aria-label="Note" invalid={missing && trimmed === ''} rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="What should change" />
      </div>
      <OwnerSurface surface={{ code: 'hold.waiting_owner' }} projectId={projectId}
        actionsDisabled={actions.busy}
        onApprove={() => actions.resolve({ of: 'gate', approve: true, ...(trimmed === '' ? {} : { note: trimmed }) })}
        onRequestChanges={changes} />
    </div>
  );
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
