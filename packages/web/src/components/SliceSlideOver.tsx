import { HoldHints } from './HoldHints';
import { isDone, sliceStatusOf, type Key, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { followLink, settingsOverlayHref, useLocation, type AppLocation } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { messageOf } from '../transport/error';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ActionMenu } from './relay/Menu';
import { Button } from './relay/Button';
import { plainTitle } from './display-subject';
import { Callout, Chip, Skeleton, TextLink } from './relay/Extras';
import { Textarea } from './relay/Form';
import { Icon, type IconName } from './relay/Icon';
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
import { FailureTail, SliceTabPanel, sliceTabItems, type Run, type SliceDep, type SliceTab } from './SliceTabs';
import { ExitPresence } from '../ui/presence';
import { TicketLink } from './TicketLink';

type Detail = RpcOutput<'pipeline.slice'>;
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
/** The pull request a planned slice or a quick task carries. */
type PullRequest = Pick<PlanSlice, 'prNumber' | 'prUrl' | 'prState'>;
type HoldDetail = NonNullable<Detail['holdDetail']>;
/** Every hold with a reason card: all but the gate, which has its own. */
type CardCode = Exclude<Extract<SliceStatus, { readonly code: string }>['code'], 'waiting_owner'>;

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
function useRead<T>(read: () => Promise<T>): { readonly value: T | null; readonly error: string | null } {
  const [state, setState] = useState<{ value: T | null; error: string | null }>({ value: null, error: null });
  const [first] = useState(() => read);
  useEffect(() => {
    let live = true;
    first().then((value) => live && setState({ value, error: null }), (error: unknown) => live && setState({ value: null, error: messageOf(error) }));
    return () => void (live = false);
  }, [first]);
  return state;
}

/** The slice's runs follow lifecycle moves and worker sessions, which can appear after their dispatch starts. */
function useRuns(projectId: string, shown: Shown | null): { readonly runs: readonly Run[] | null; readonly error: string | null } {
  const socket = useTransport();
  const [state, setState] = useState<{ runs: readonly Run[] | null; error: string | null }>({ runs: null, error: null });
  const sliceId = shown?.detail.sliceId;
  const moved = movedKey(shown);
  // Dual-review lanes share a step name, so `steps` shows one of them: the live lanes carry every running dispatch's session.
  const identities = JSON.stringify([shown?.detail.steps.map((step) => [step.dispatchId, step.sessionId]), shown?.detail.lanes?.map((lane) => [lane.dispatchId, lane.sessionId])]);
  useEffect(() => {
    if (sliceId === undefined || moved === null) return undefined;
    let live = true;
    socket.call('pipeline.runs', { scope: 'list', sliceId }, projectId)
      .then((page) => live && setState({ runs: page.runs, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: messageOf(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, moved, identities]);
  return state;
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
  const changes = useSliceDiff(projectId, sliceId, movedKey(shown));
  const { code, place, ...planned } = usePlanSlice(projectId, sliceId, suppliedPlace);
  const actions = useActions(projectId, sliceId, onOpenSlice, onClose);
  const quick = useQuickPromotion(projectId, sliceId, planned, actions.fail);
  const { pr } = quick;
  const label = place ?? quick.label;
  const failed = entry.status === 'error' && detail === null ? entry.message : firstError(item.error, actions.error, runs.error);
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
  const notice = holdOf({ tab, shown, projectId, actions, phone, changes });
  const header = sliceHeader(label, shown, pr, <TicketLink projectId={projectId} ticket={quick.ticket} />);
  const navigation = <SliceNavigation failed={failed} ready={shown !== null} tab={tab} onTab={setTab} />;
  const body = (
    <TabViewport order={SLICE_TAB_ORDER} value={tab} className={SLICE_BODY_CLASS}>
      {shown !== null ? (
        <SliceContent projectId={projectId} sliceId={sliceId} changes={changes} shown={shown} tab={tab} notice={notice} branch={pr?.deliveryBranch} phone={phone} note={note} plan={planOf(item)} runs={runs.runs} deps={deps}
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
function useQuickPromotion(projectId: string, sliceId: SliceId, planned: { readonly pr: PlanSlice | undefined; readonly ticket: Key | undefined }, onError: (message: string | null) => void) {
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

function SliceNavigation({ failed, ready, tab, onTab }: { failed: string | null; ready: boolean; tab: SliceTab; onTab: (next: SliceTab) => void }) {
  return (
    <div className="border-b border-hairline px-4 pt-0.5 pb-2.5 md:px-6 md:pt-0 md:pb-4 [&_button]:px-1">
      {failed !== null && <p role="alert" className="pb-2 text-xs text-destructive">{failed}</p>}
      {ready && <SegmentedControl block size="slim" aria-label="Slice details" value={tab} onValueChange={(value) => onTab(tabOf(value))} items={sliceTabItems} />}
    </div>
  );
}

/** The transcript uses the rail's unpadded sibling rank, even when Work supplies a filtered breadcrumb. */
function usePlanSlice(projectId: string, sliceId: SliceId, suppliedPlace: string | undefined) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  return useMemo(() => {
    for (const { code, title, slices, ticket } of plan?.milestones ?? []) {
      const index = slices.findIndex((slice) => slice.sliceId === sliceId);
      if (index === -1) continue;
      const rank = index + 1;
      return {
        pr: slices[index],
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
const firstError = (...errors: readonly (string | null)[]): string | null => errors.find((error) => error !== null) ?? null;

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
  readonly deps: readonly SliceDep[] | undefined;
  readonly place: string | undefined;
  readonly actions: Actions;
  readonly onOpenSlice: (sliceId: SliceId) => void;
  readonly onOpenTranscript: (step: TranscriptStep) => void;
}

/** The selected tab and any desktop put-back form. */
function SliceContent({ projectId, sliceId, changes, shown, tab, notice, branch, phone, note, plan, runs, deps = [], place, actions, onOpenSlice, onOpenTranscript }: SliceContentProps) {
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
      <SliceTabPanel projectId={projectId} tab={tab} notice={notice && <div hidden={phone && note !== null}>{notice}</div>} branch={changes.diff?.worktree?.branch ?? branch} {...shown} plan={plan} runs={runs} deps={deps} onOpenSlice={onOpenSlice} onError={actions.fail} onOpenTranscript={onOpenTranscript}
        diff={changes.diff} place={place} milestoneLabel={place === undefined ? undefined : crumbsOf(place)[0]} />
    </>
  );
}

function sliceHeader(place: string | undefined, shown: Shown | null, pr: PullRequest | undefined, ticket: ReactNode) {
  return {
    breadcrumb: place && crumbsOf(place).filter(Boolean).join(' › '),
    badges: shown && <><SliceMetadata {...shown} pr={pr} />{ticket}</>,
  };
}

/** Its work type, its one status, then its pull request when it has one. */
function SliceMetadata({ detail, status, pr }: Shown & { readonly pr: PullRequest | undefined }) {
  const url = httpUrl(pr?.prUrl ?? null);
  return (
    <>
      <WorkTypeLabel type={workTypeFromSlug(detail.workflowSlug)} />
      <span aria-hidden="true" className="text-muted-foreground">·</span>
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
        <SliceStatusIcon status={status} size={14} animate={false} />{status.label}
      </span>
      {url && <>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <TextLink onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}>
          <Icon name="git-branch" size={14} />
          <span className="sr-only">Pull request</span>
          <span className="tabular-nums">{pr?.prNumber == null ? 'PR' : `#${pr.prNumber}`}</span>
          {pr?.prState}
        </TextLink>
      </>}
    </>
  );
}

/** The plan once read; empty when it could not be, so the tabs stop waiting for it. */
const planOf = (item: { readonly value: { readonly plan: string } | null; readonly error: string | null }): string | undefined => (item.error === null ? item.value?.plan : '');

/** The slice's one status, worked out once for the header, the track, the hold card and the tabs. */
const statusOf = (detail: Detail, queuePosition: number | undefined): SliceStatus =>
  sliceStatusOf(detail, queuePosition === undefined ? {} : { queuePosition });

/** Every change the slide-over makes to its slice: one at a time, a failure said once in its header. */
function useActions(projectId: string, sliceId: SliceId, onOpenSlice: (sliceId: SliceId) => void, onClose: () => void) {
  const socket = useTransport();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<string | null>(null);
  const run = useCallback(async (change: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    fail(null);
    let ok = true;
    await change().catch((failure: unknown) => {
      ok = false;
      fail(messageOf(failure));
    });
    setBusy(false);
    return ok;
  }, []);
  return {
    busy, error, fail,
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
    resolve: (input: Resolve) => run(() => socket.call('pipeline.resolve', { sliceId, ...input }, projectId)),
  };
}
type Resolve = { of: 'gate'; approve: boolean; note?: string; revise?: boolean } | { of: 'failure'; settle: 'retry' | 'accept' | 'putBack'; note?: string };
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
 * header does not offer it again: a decision puts itself back.
 */
const STATUS_ACTS: Readonly<Record<SliceStatus['kind'], readonly Act[]>> = {
  planned: ['Build'], queued: ['Unqueue', 'Put back'], building: ['Stop', 'Put back'], retrying: ['Stop', 'Put back', 'Retry'],
  waiting_owner: ['Stop', 'Put back'], held: ['Stop', 'Put back'], stopped: ['Put back', 'Retry'], merged: ['Revert'], released: ['Revert'],
};

/** A hold met before the build started (a preflight hold) leaves the slice queued, with nothing running to stop: it is unqueued. */
const allowed = (status: SliceStatus): readonly Act[] => {
  const acts = status.kind === 'waiting_owner' && status.code === 'needs_decision' ? ['Stop' as const] : STATUS_ACTS[status.kind];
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

/** The icon on a hold's card: what kind of wait it is. */
const HOLD_ICON: Readonly<Record<CardCode | 'waiting_owner', IconName>> = {
  waiting_owner: 'circle-alert', needs_decision: 'circle-alert', owner_requested: 'circle-alert', no_model: 'plug', no_reviewer: 'plug', escalation_exhausted: 'circle-alert',
  check_did_not_run: 'circle-alert', merge_failed: 'git-merge', quota: 'clock', baseline_failing: 'circle-alert', stopped: 'square',
};

interface HoldProps {
  readonly code: CardCode | 'waiting_owner';
  readonly heading: string;
  readonly children?: ReactNode;
  readonly actions: ReactNode;
  readonly touch: boolean;
}

/** The slice's one card for what it waits on: its heading and what it carries, then the controls that move it on (the header never repeats them). */
function Hold({ code, heading, children, actions, touch }: HoldProps) {
  return (
    <div role="region" aria-label={heading} className="w-full min-w-0 wrap-anywhere [&>section]:border-0 [&>section>div:first-child]:max-h-[22dvh] [&>section>div:first-child]:overflow-y-auto">
      <Callout tone="attention" icon={HOLD_ICON[code]} title={heading} description={children} actions={actions} stacked={touch} />
    </div>
  );
}

/** What holds the slice, with the way on that resolves it: the gate's own card, else the hold's reason and its controls. */
function holdOf({ tab, shown, projectId, actions, phone: touch, changes }: Pick<SliceContentProps, 'tab' | 'projectId' | 'actions' | 'phone' | 'changes'> & { readonly shown: Shown | null }) {
  if (tab !== 'overview' || shown === null) return null;
  if (shown.status.kind === 'retrying') return <Callout tone="attention" icon="rotate-ccw" title="Retry scheduled"
    description="Relay will retry automatically. Choose Retry to start now." />;
  if (!('code' in shown.status)) return null;
  const { detail, status } = shown;
  const { code } = status;
  if (code === 'waiting_owner') return <GateCard projectId={projectId} attachments={detail.attachments} worktree={changes.diff?.worktree ?? null} actions={actions} touch={touch} />;
  const found = detail.holdDetail;
  return <ReasonCard code={code} reason={status.reason.trim() || status.label} detail={found?.code === code ? found : null} actions={actions} touch={touch} />;
}

const go = (href: string, label: string) => <a key={href} href={href} onClick={followLink} className="inline-flex items-center text-xs text-primary underline-offset-2 hover:underline touch-target">{label}</a>;
const muted = (text: string) => <p className="text-muted-foreground">{text}</p>;
const of = <C extends HoldDetail['code']>(detail: HoldDetail | null, code: C) => (detail?.code === code ? (detail as Extract<HoldDetail, { code: C }>) : null);

interface ReasonCardProps {
  readonly code: CardCode;
  /** The hold's plain words for the owner. */
  readonly reason: string;
  /** What the hold carries beyond its words, when it has any. */
  readonly detail: HoldDetail | null;
  readonly actions: Actions;
  readonly touch: boolean;
}

/** The controls a card can offer: a resolve or resume on the slide-over's actions. */
interface Controls {
  readonly again: ReactNode;
  readonly settle: (label: string, settle: 'retry' | 'accept' | 'putBack', variant: 'primary' | 'outline') => ReactNode;
  /** Where the card's Settings links open over. */
  readonly location: AppLocation;
  readonly resume: boolean;
  /** The card's heading, so its body does not say it again. */
  readonly reason: string;
  /** A phone's stacked card, where a row of three buttons has to wrap. */
  readonly touch: boolean;
}
interface Way { readonly body?: ReactNode; readonly controls: ReactNode }

/** A summary beyond the heading: empty when the engine gave the hold the same words. */
const beyond = (text: string | undefined, reason: string): string => (text === undefined || text.trim() === reason ? '' : text);

const decide = (detail: HoldDetail | null, { settle, reason, touch }: Controls): Way => {
  const decision = of(detail, 'needs_decision');
  const summary = beyond(decision?.summary, reason);
  const settles = [settle('Allow', 'accept', 'primary'), settle('Retry', 'retry', 'outline'), settle('Put back', 'putBack', 'outline')];
  return {
    // three 44px buttons are wider than a 390px card: they wrap there rather than clip
    controls: touch ? <div className="flex min-w-0 flex-1 flex-wrap gap-2 [&>button]:flex-1">{settles}</div> : settles,
    body: decision !== null && (
      <>
        {summary !== '' && <p>{summary}</p>}
        {decision.findings.length > 0 && <ul className="list-disc pl-5 text-muted-foreground">{decision.findings.map((finding, at) => <li key={at}>{finding}</li>)}</ul>}
      </>
    ),
  };
};

const noModel = (detail: HoldDetail | null, { again, location }: Controls): Way => {
  const slots = of(detail, 'no_model')?.missingSlots ?? [];
  return {
    controls: [go(settingsOverlayHref(location, 'subscriptions'), 'Open Subscriptions'), again],
    body: slots.length > 0 && (
      <ul className="flex flex-col gap-1">
        {slots.map((slot) => (
          <li key={`${slot.runner}/${slot.model}`} className="flex items-center justify-between gap-2">
            <span className="text-xs">{slot.model}</span>
            <StatusBadge tone="needs_user" icon={false}>{SLOT_REASON[slot.reason]}</StatusBadge>
          </li>
        ))}
      </ul>
    ),
  };
};

const noReviewer = (detail: HoldDetail | null, { again, location }: Controls): Way => {
  const reviewer = of(detail, 'no_reviewer');
  return { controls: [go(settingsOverlayHref(location, 'workflows'), 'Edit workflow'), again], body: reviewer !== null && muted(`${reviewer.configuredCount} configured, all from the ${reviewer.builderFamily} family.`) };
};

const mergeFailed = (detail: HoldDetail | null, { again }: Controls): Way => {
  const merge = of(detail, 'merge_failed');
  return {
    controls: again,
    body: merge !== null && (
      <>
        {merge.files.length > 0 && <span className="flex flex-wrap gap-1">{merge.files.map((file) => <Chip key={file} code>{file}</Chip>)}</span>}
        <FailureTail text={merge.lastError} />
      </>
    ),
  };
};

const quota = (detail: HoldDetail | null, { again }: Controls): Way => {
  const resetAt = of(detail, 'quota')?.earliestResetAt ?? null;
  return { controls: again, body: resetAt !== null && muted(`Resets ${when(resetAt)}.`) };
};

/** A failure's output, when the hold carries one. */
const failure = (text: string | undefined): ReactNode => <FailureTail text={text ?? ''} />;

const CHECKS_HOLD_PREFIXES = ['Confirm these checks before merging:', 'Checks not ruled:'] as const;

/** The check descriptions of a sign-off hold (current or stored legacy wording; legacy items are `key (text)`), else null. */
function uncheckedChecks(reason: string): readonly string[] | null {
  const prefix = CHECKS_HOLD_PREFIXES.find((candidate) => reason.startsWith(candidate));
  if (prefix === undefined) return null;
  const legacy = prefix === CHECKS_HOLD_PREFIXES[1];
  return reason.slice(prefix.length).split('; ').map((item) => (legacy ? item.trim().replace(/^[\w.-]+ \(([\s\S]*)\)$/, '$1') : item.trim())).filter(Boolean);
}

function UncheckedChecks({ checks }: { readonly checks: readonly string[] }) {
  return (
    <>
      <p>No automated step verified these checks yet. Review the changes and approve to merge.</p>
      <ul className="list-disc pl-5 text-muted-foreground">{checks.map((check, at) => <li key={at}>{check}</li>)}</ul>
    </>
  );
}

/** Each hold's way on: what its card shows beyond the reason, and the controls that move the slice on. */
const WAYS: Readonly<Record<CardCode, (detail: HoldDetail | null, controls: Controls) => Way>> = {
  needs_decision: decide,
  no_model: noModel,
  no_reviewer: noReviewer,
  escalation_exhausted: (detail, { again }) => ({ controls: again, body: failure(of(detail, 'escalation_exhausted')?.lastError) }),
  check_did_not_run: (detail, { again }) => ({ controls: again, body: failure(of(detail, 'check_did_not_run')?.lastError) }),
  merge_failed: mergeFailed,
  quota,
  baseline_failing: (detail, { again, reason }) => ({ controls: again, body: failure(beyond(of(detail, 'baseline_failing')?.summary, reason)) }),
  // Unruled checks only wait for the owner's sign-off: approving rules them met, so Resume would only hold on them again.
  owner_requested: (_, { again, settle, resume, reason }) => {
    const checks = uncheckedChecks(reason);
    return { controls: resume ? again : [settle('Approve checks', 'accept', 'primary'), again], body: checks && <UncheckedChecks checks={checks} /> };
  },
  stopped: () => ({ controls: null }),
};

/** Any hold but the gate, and a stop: its plain reason as the heading, what it carries, and the controls that move it on. */
function ReasonCard({ code, reason, detail, actions, touch }: ReasonCardProps) {
  const location = useLocation();
  const act = (label: string, onClick: () => void, variant: 'primary' | 'outline') => (
    <Button key={label} variant={variant} size="md" disabled={actions.busy} onClick={onClick}>{label}</Button>
  );
  const resume = code === 'no_model' || code === 'no_reviewer' || code === 'quota'
    || (code === 'owner_requested' && uncheckedChecks(reason) === null);
  const controls: Controls = {
    again: act(resume ? 'Resume' : 'Retry', () => void actions.retry(), 'primary'),
    settle: (label, settle, variant) => act(label, () => void actions.resolve({ of: 'failure', settle }), variant),
    location,
    resume,
    reason,
    touch,
  };
  const way = WAYS[code](detail, controls);
  return <Hold code={code} heading={code === 'owner_requested' && uncheckedChecks(reason) ? 'Confirm checks before merging' : plainTitle(reason)} actions={way.controls} touch={touch}>
    {way.body}
    <HoldHints decision={code === 'needs_decision'} resume={resume} />
  </Hold>;
}

const SLOT_REASON = { unconfigured: 'Not set up', signed_out: 'Signed out', unavailable: 'Unavailable', over_quota: 'Over quota' } as const;

/** The gate: approve, or send it back with a note saying what to change (the note is then required). */
function GateCard({ projectId, attachments, worktree, actions, touch }: { readonly projectId: string; readonly attachments: Detail['attachments']; readonly worktree: { readonly path: string } | null; readonly actions: Actions; readonly touch: boolean }) {
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const trimmed = note.trim();
  const changes = () => (trimmed === '' ? setMissing(true) : void actions.resolve({ of: 'gate', approve: false, note: trimmed, revise: true }));
  return (
    <Hold code="waiting_owner" heading="Review the work at its gate" touch={touch} actions={[
      <Button key="approve" variant="primary" size="md" disabled={actions.busy} onClick={() => void actions.resolve({ of: 'gate', approve: true, ...(trimmed === '' ? {} : { note: trimmed }) })}>Approve</Button>,
      <Button key="changes" size="md" disabled={actions.busy} onClick={changes}>Changes needed</Button>,
    ]}>
      <div className="flex flex-col gap-2">
        <QaProofStrip projectId={projectId} attachments={attachments} />
        {worktree !== null && <div className="flex"><PreviewSliceButton projectId={projectId} worktree={worktree} /></div>}
        <Textarea aria-label="Note" invalid={missing && trimmed === ''} rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="What should change" />
      </div>
    </Hold>
  );
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
