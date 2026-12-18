import { isDone, sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { followLink, settingsOverlayHref, useLocation, type AppLocation } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { messageOf } from '../transport/error';
import { ConfirmModal } from '../ui/modal';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';
import { ActionMenu } from './relay/Menu';
import { Button, ButtonGroup } from './relay/Button';
import { plainTitle } from './display-subject';
import { Callout, Chip, Skeleton } from './relay/Extras';
import { Textarea } from './relay/Form';
import type { IconName } from './relay/Icon';
import { Panel, PanelRow } from './relay/Panel';
import { SliceStatusDot, StatusBadge, WorkTypeLabel, workTypeFromSlug } from './relay/Status';
import { Sheet } from './relay/Templates';
import { Tabs } from './relay/Tabs';
import { PrBadge } from './PrBadge';
import { NoteForm } from './release-parts';
import { SliceChangesTab, useSliceDiff, type SliceDiff } from './diff/SliceChangesTab';
import type { ReviewMode } from './diff/ReviewFooter';
import { lookItemsOf } from './diff/LookClosely';
import { PreviewSliceButton, QaProofStrip } from './diff/QaProofStrip';
import { AgentTranscriptSlideOver } from './AgentTranscriptSlideOver';
import { SliceStepTrack, stepTranscriptOf, type TranscriptStep } from './SliceStepTrack';
import { FailureTail, SliceTabPanel, sliceTabItems, type Run, type SliceDep, type SliceTab } from './SliceTabs';

/**
 * One slice in the inspector sheet: a header that stays put (where it sits, its title, the actions its state allows),
 * its work type and state, the track of its steps and its tab row, then the body: the selected tab. The footer pins owner decisions. Below `md` the actions move to the sheet's sticky footer. The `slice` view is
 * followed only while it is open; its plan is read once when it opens, its runs again as it moves.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type PlanSlice = RpcOutput<'roadmap.get'>['milestones'][number]['slices'][number];
type HoldDetail = NonNullable<Detail['holdDetail']>;
/** Every hold with a reason card: all but the gate, which has its own. */
type CardCode = Exclude<Extract<SliceStatus, { readonly code: string }>['code'], 'waiting_owner'>;

interface SliceSlideOverProps {
  readonly projectId: string;
  /** The slice shown, or null when the slide-over is closed. */
  readonly sliceId: SliceId | null;
  /** Where the slice sits on the roadmap (`M6 · 07k`), shown as the breadcrumb over its title. */
  readonly place?: string | undefined;
  /** The slices it waits on, each opened from its pill. */
  readonly deps?: readonly SliceDep[] | undefined;
  /** Its place in the build queue, while queued. */
  readonly queuePosition?: number | undefined;
  readonly onClose: () => void;
  /** Shows another slice: one it depends on, or the one a revert made. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

export function SliceSlideOver({ sliceId, ...body }: SliceSlideOverProps) {
  // System settings take the screen: this sheet's scrim would otherwise cover the Settings Dock and its modal focus trap would
  // keep the dock from being used. The page keeps the slice, so the sheet returns when settings close.
  const settingsOpen = useLocation().settings !== null;
  return sliceId === null || settingsOpen ? null : <SliceBody key={sliceId} sliceId={sliceId} {...body} />;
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

/** The slice's runs, read again whenever it moves (status, hold, step), so its timing and activity follow it. */
function useRuns(projectId: string, shown: Shown | null): { readonly runs: readonly Run[] | null; readonly error: string | null } {
  const socket = useTransport();
  const [state, setState] = useState<{ runs: readonly Run[] | null; error: string | null }>({ runs: null, error: null });
  const sliceId = shown?.detail.sliceId;
  const moved = movedKey(shown);
  useEffect(() => {
    if (sliceId === undefined || moved === null) return undefined;
    let live = true;
    socket.call('pipeline.runs', { scope: 'list', sliceId }, projectId)
      .then((page) => live && setState({ runs: page.runs, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: messageOf(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, moved]);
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

/** `M6 › 07k`: the milestone, then the slice's code; none when its place is not known. */
const breadcrumbOf = (place: string | undefined): string | undefined =>
  place === undefined ? undefined : crumbsOf(place).filter((part) => part !== '').join(' › ');

const tabOf = (value: string): SliceTab => (value === 'plan' || value === 'checks' || value === 'changes' || value === 'timeline' ? value : 'overview');

const sliceTitle = (item: { readonly title: string } | null) => plainTitle(item?.title ?? '') || 'Slice';

function SliceBody({ projectId, sliceId, place, deps, queuePosition, onClose, onOpenSlice }: Omit<SliceSlideOverProps, 'sliceId'> & { readonly sliceId: SliceId }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const [tab, setTab] = useState<SliceTab>('overview');
  const [putting, setPutting] = useState(false);
  const [opened, setOpened] = useState<TranscriptStep | null>(null);
  const entry = useView({ name: 'slice', projectId, sliceId });
  const detail = useLastReady(entry);
  const item = useRead(() => socket.call('roadmap.item', { target: 'slice', sliceId }, projectId));
  const shown = detail === null ? null : { detail, status: statusOf(detail, queuePosition) };
  const runs = useRuns(projectId, shown);
  const changes = useSliceDiff(projectId, sliceId, movedKey(shown));
  const { slice: pr, code } = usePlanSlice(projectId, sliceId);
  const actions = useActions(projectId, sliceId, onOpenSlice, onClose);
  const failed = entry.status === 'error' && detail === null ? entry.message : firstError(item.error, actions.error, runs.error);
  // a slice that moved on (put back, built) no longer offers the note it was asked for
  const note = putting && shown !== null && allowed(shown.status).includes('Put back') ? (
    <NoteForm confirm="Put back" prompt="Why put it back" busy={actions.busy} touch={phone} onCancel={() => setPutting(false)}
      onSend={(reason) => { setPutting(false); void actions.putBack(reason); }} />
  ) : null;
  const controls = shown === null ? null : <SliceActions status={shown.status} actions={actions} touch={phone} onPutBack={() => setPutting(true)} />;
  const title = sliceTitle(item.value);
  const hold = holdOf({ tab, shown, projectId, actions, phone, changes });
  return (
    <>
    <Sheet open onOpenChange={(open) => !open && onClose()} kind="inspector" className="max-md:h-[92vh]"
      breadcrumb={breadcrumbOf(place)} wrapTitle title={title}
      badges={shown === null ? undefined : <SliceBadges {...shown} pr={pr} />}
      {...placeActions(phone, controls, note, hold)}
      below={<SliceBelow failed={failed} shown={shown} phone={phone} tab={tab} onTab={setTab} diff={changes.diff} onOpenTranscript={setOpened} />}>
      <div className="flex flex-col gap-4 px-4 py-4 text-[13px] md:px-6">
        {shown !== null ? (
          <SliceContent projectId={projectId} sliceId={sliceId} changes={changes} shown={shown} tab={tab} onTab={setTab} phone={phone} note={note} plan={planOf(item)} runs={runs.runs} deps={deps}
            place={place} actions={actions} onOpenSlice={onOpenSlice} onOpenTranscript={setOpened} />
        ) : entry.status !== 'error' && <div aria-busy="true" aria-label="Loading slice"><Skeleton className="shimmer h-24" /></div>}
      </div>
    </Sheet>
    <AgentTranscriptSlideOver projectId={projectId} agent={stepTranscriptOf(code ?? title, liveStepOf(opened, detail))} onClose={() => setOpened(null)} />
    </>
  );
}

/** The rail's compact code uses the one-based rank among all siblings, even when Work is filtered. */
function usePlanSlice(projectId: string, sliceId: SliceId) {
  const plan = useLastReady(useView({ name: 'plan', projectId }));
  return useMemo(() => {
    for (const { code, slices } of plan?.milestones ?? []) {
      const index = slices.findIndex((slice) => slice.sliceId === sliceId);
      if (index !== -1) return { slice: slices[index], code: code === null ? null : `${code}-${index + 1}` };
    }
    return { slice: undefined, code: null };
  }, [plan, sliceId]);
}

/** The opened step as the slice view now has it, so a step that finishes while its transcript is open shows it ended. */
const liveStepOf = (opened: TranscriptStep | null, detail: Detail | null): TranscriptStep | null =>
  opened === null ? null : detail?.steps.find((step) => step.sessionId === opened.sessionId) ?? opened;

/** The first failure of the slice's reads and changes, said once. */
const firstError = (...errors: readonly (string | null)[]): string | null => errors.find((error) => error !== null) ?? null;

interface SliceContentProps {
  readonly projectId: string;
  readonly sliceId: SliceId;
  readonly changes: SliceDiff;
  readonly shown: Shown;
  readonly tab: SliceTab;
  readonly onTab: (tab: SliceTab) => void;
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
function SliceContent({ projectId, sliceId, changes, shown, tab, onTab, phone, note, plan, runs, deps = [], place, actions, onOpenSlice, onOpenTranscript }: SliceContentProps) {
  return (
    <>
      {note !== null && !phone && <Panel title="Put back"><PanelRow top>{note}</PanelRow></Panel>}
      {tab === 'changes' && (
        <SliceChangesTab projectId={projectId} sliceId={sliceId} changes={changes} review={reviewOf(shown.status)} busy={actions.busy} looks={lookItemsOf(shown.detail.evidence)} attachments={shown.detail.attachments}
          onReview={(approve, note) => actions.resolve(resolveReview(shown.status, approve, note))} />
      )}
      <SliceTabPanel projectId={projectId} tab={tab} onTab={onTab} {...shown} plan={plan} runs={runs} deps={deps} onOpenSlice={onOpenSlice} onError={actions.fail} onOpenTranscript={onOpenTranscript}
        place={place} milestoneLabel={place === undefined ? undefined : crumbsOf(place)[0]} />
    </>
  );
}

/** Its work type, its one status, then its pull request when it has one. */
const SliceBadges = ({ detail, status, pr }: Shown & { readonly pr: PlanSlice | undefined }) => (
  <>
    <WorkTypeLabel type={workTypeFromSlug(detail.workflowSlug)} /> ·
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums"><SliceStatusDot status={status} />{status.label}</span>
    {pr?.prUrl ? <PrBadge url={pr.prUrl} number={pr.prNumber} state={pr.prState} /> : null}
  </>
);

/**
 * Where the slice's actions sit: the header's group on desktop, the sticky footer below `md`, where the put-back note
 * (when asked for) takes their place.
 */
function placeActions(phone: boolean, controls: ReactNode, note: ReactNode, hold: ReactNode): { readonly actions?: ReactNode; readonly footer?: ReactNode } {
  if (controls === null) return {};
  if (!phone) return { actions: <ButtonGroup>{controls}</ButtonGroup>, footer: hold };
  // Keep the gate mounted so canceling Put back restores its draft.
  return {
    footer: (
      <>
        {hold !== null && <div className="w-full" hidden={note !== null}>{hold}</div>}
        {note ?? controls}
      </>
    ),
  };
}

interface SliceBelowProps {
  readonly failed: string | null;
  readonly shown: Shown | null;
  readonly phone: boolean;
  readonly tab: SliceTab;
  readonly onTab: (tab: SliceTab) => void;
  readonly diff: SliceDiff['diff'];
  readonly onOpenTranscript: (step: TranscriptStep) => void;
}

/** Under the sheet's header: a failure said once, then the step track and the tab row. */
function SliceBelow({ failed, shown, phone, tab, onTab, diff, onOpenTranscript }: SliceBelowProps) {
  return (
    <>
      {failed !== null && <p role="alert" className="px-4 pb-2 text-xs text-destructive md:px-6">{failed}</p>}
      {shown !== null && (
        <>
          <SliceStepTrack {...shown} onOpenTranscript={onOpenTranscript} />
          <Tabs variant={phone ? 'equal' : 'row'} value={tab} onValueChange={(value) => onTab(tabOf(value))} items={sliceTabItems(shown.detail, phone, diff)} />
        </>
      )}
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
 * header does not offer it again: a stopped slice is retried from its card, a decision puts itself back.
 */
const STATUS_ACTS: Readonly<Record<SliceStatus['kind'], readonly Act[]>> = {
  planned: ['Build'], queued: ['Unqueue', 'Put back'], building: ['Stop', 'Put back'], retrying: ['Retry', 'Stop', 'Put back'],
  waiting_owner: ['Stop', 'Put back'], held: ['Stop', 'Put back'], stopped: ['Put back'], merged: ['Revert'], released: ['Revert'],
};

/** A hold met before the build started (a preflight hold) leaves the slice queued, with nothing running to stop: it is unqueued. */
const allowed = (status: SliceStatus): readonly Act[] => {
  const acts = status.kind === 'waiting_owner' && status.code === 'needs_decision' ? ['Stop' as const] : STATUS_ACTS[status.kind];
  return 'queued' in status && status.queued ? acts.map((act) => (act === 'Stop' ? 'Unqueue' : act)) : acts;
};

/**
 * The one way forward is the filled button; Put back asks why in place, so it stays a button of its own; the others
 * wait behind the `⋯` menu.
 */
const FORWARD: ReadonlySet<Act> = new Set<Act>(['Build', 'Retry']);
const FORWARD_ICON: Readonly<Record<'Build' | 'Retry', IconName>> = { Build: 'Wrench', Retry: 'ArrowCounterClockwise' };

interface SliceActionsProps {
  readonly status: SliceStatus;
  readonly actions: Actions;
  /** The sticky phone footer: 44px buttons sharing its width. */
  readonly touch: boolean;
  readonly onPutBack: () => void;
}

/** The slice's actions as buttons for the header's group or the footer: the sheet shows them in one place, never both. */
function SliceActions({ status, actions, touch, onPutBack }: SliceActionsProps) {
  const [confirming, setConfirming] = useState(false);
  const acts = allowed(status);
  // only a slice that never ran can be deleted; anything with a run keeps its history
  const deletable = status.kind === 'planned';
  const run: Readonly<Record<Exclude<Act, 'Put back'>, () => Promise<boolean>>> = {
    Build: actions.build, Unqueue: () => actions.stop(true), Stop: () => actions.stop(false), Retry: actions.retry, Revert: actions.revert,
  };
  const forward = acts.find((act): act is Exclude<Act, 'Put back'> => FORWARD.has(act));
  const more = acts.filter((act): act is Exclude<Act, 'Put back'> => act !== forward && act !== 'Put back');
  if (acts.length === 0) return null;
  const size = touch ? 'touch' : 'md';
  return (
    <>
      {forward !== undefined && (
        <Button variant="primary" size={size} block={touch} icon={FORWARD_ICON[forward as keyof typeof FORWARD_ICON]} disabled={actions.busy} onClick={() => void run[forward]()}>{forward}</Button>
      )}
      {acts.includes('Put back') && <Button size={size} block={touch} disabled={actions.busy} onClick={onPutBack}>Put back</Button>}
      {(more.length > 0 || deletable) && (
        <ActionMenu label="Slice actions" size={size} items={[
          ...more.map((act) => ({ id: act, label: act, disabled: actions.busy, onSelect: () => void run[act]() })),
          ...(deletable ? [{ id: 'delete', label: 'Delete slice', icon: 'trash-2' as const, destructive: true, disabled: actions.busy, onSelect: () => setConfirming(true) }] : []),
        ]} />
      )}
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
  waiting_owner: 'WarningCircle', needs_decision: 'WarningCircle', owner_requested: 'WarningCircle', no_model: 'PlugsConnected', no_reviewer: 'PlugsConnected', escalation_exhausted: 'WarningCircle',
  check_did_not_run: 'WarningCircle', merge_failed: 'GitMerge', quota: 'Clock', baseline_failing: 'WarningCircle', stopped: 'Stop',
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
  if (tab !== 'overview' || shown === null || !('code' in shown.status)) return null;
  const { detail, status } = shown;
  const { code } = status;
  if (code === 'waiting_owner') return <GateCard projectId={projectId} attachments={detail.attachments} worktree={changes.diff?.worktree ?? null} actions={actions} touch={touch} />;
  const found = detail.holdDetail;
  return <ReasonCard code={code} reason={status.reason.trim() || status.label} detail={found?.code === code ? found : null} actions={actions} touch={touch} />;
}

const go = (href: string, label: string) => <a key={href} href={href} onClick={followLink} className="inline-flex items-center text-xs text-primary underline-offset-2 hover:underline max-md:min-h-11">{label}</a>;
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
  readonly again: (label: 'Resume' | 'Retry') => ReactNode;
  readonly settle: (label: string, settle: 'retry' | 'accept' | 'putBack', variant: 'primary' | 'outline') => ReactNode;
  /** Where the card's Settings links open over. */
  readonly location: AppLocation;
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
  const settles = [settle('Accept as is', 'accept', 'primary'), settle('Fix and retry', 'retry', 'outline'), settle('Put back', 'putBack', 'outline')];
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
    controls: [go(settingsOverlayHref(location, 'subscriptions'), 'Open Subscriptions'), again('Resume')],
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
  return { controls: [go(settingsOverlayHref(location, 'workflows'), 'Edit workflow'), again('Resume')], body: reviewer !== null && muted(`${reviewer.configuredCount} configured, all from the ${reviewer.builderFamily} family.`) };
};

const mergeFailed = (detail: HoldDetail | null, { again }: Controls): Way => {
  const merge = of(detail, 'merge_failed');
  return {
    controls: again('Retry'),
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
  return { controls: again('Resume'), body: resetAt !== null && muted(`Resets ${when(resetAt)}.`) };
};

/** A failure's output, when the hold carries one. */
const failure = (text: string | undefined): ReactNode => <FailureTail text={text ?? ''} />;

/** Each hold's way on: what its card shows beyond the reason, and the controls that move the slice on. */
const WAYS: Readonly<Record<CardCode, (detail: HoldDetail | null, controls: Controls) => Way>> = {
  needs_decision: decide,
  no_model: noModel,
  no_reviewer: noReviewer,
  escalation_exhausted: (detail, { again }) => ({ controls: again('Retry'), body: failure(of(detail, 'escalation_exhausted')?.lastError) }),
  check_did_not_run: (detail, { again }) => ({ controls: again('Retry'), body: failure(of(detail, 'check_did_not_run')?.lastError) }),
  merge_failed: mergeFailed,
  quota,
  baseline_failing: (detail, { again, reason }) => ({ controls: again('Retry'), body: failure(beyond(of(detail, 'baseline_failing')?.summary, reason)) }),
  // Unruled checks only wait for the owner's sign-off: approving rules them met, so Resume would only hold on them again.
  owner_requested: (_, { again, settle, reason }) => ({ controls: reason.startsWith('Checks not ruled:') ? [settle('Approve checks', 'accept', 'primary'), again('Retry')] : again('Resume') }),
  stopped: (_, { again }) => ({ controls: again('Retry') }),
};

/** Any hold but the gate, and a stop: its plain reason as the heading, what it carries, and the controls that move it on. */
function ReasonCard({ code, reason, detail, actions, touch }: ReasonCardProps) {
  const location = useLocation();
  const act = (label: string, onClick: () => void, variant: 'primary' | 'outline') => (
    <Button key={label} variant={variant} size={touch ? 'touch' : 'md'} disabled={actions.busy} onClick={onClick}>{label}</Button>
  );
  const controls: Controls = {
    again: (label) => act(label, () => void actions.retry(), 'primary'),
    settle: (label, settle, variant) => act(label, () => void actions.resolve({ of: 'failure', settle }), variant),
    location,
    reason,
    touch,
  };
  const way = WAYS[code](detail, controls);
  return <Hold code={code} heading={reason} actions={way.controls} touch={touch}>{way.body}</Hold>;
}

const SLOT_REASON = { unconfigured: 'Not set up', signed_out: 'Signed out', unavailable: 'Unavailable', over_quota: 'Over quota' } as const;

/** The gate: approve, or send it back with a note saying what to change (the note is then required). */
function GateCard({ projectId, attachments, worktree, actions, touch }: { readonly projectId: string; readonly attachments: Detail['attachments']; readonly worktree: { readonly path: string } | null; readonly actions: Actions; readonly touch: boolean }) {
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const trimmed = note.trim();
  const size = touch ? 'touch' : 'md';
  const changes = () => (trimmed === '' ? setMissing(true) : void actions.resolve({ of: 'gate', approve: false, note: trimmed, revise: true }));
  return (
    <Hold code="waiting_owner" heading="Review the work at its gate" touch={touch} actions={[
      <Button key="approve" variant="primary" size={size} disabled={actions.busy} onClick={() => void actions.resolve({ of: 'gate', approve: true, ...(trimmed === '' ? {} : { note: trimmed }) })}>Approve</Button>,
      <Button key="changes" size={size} disabled={actions.busy} onClick={changes}>Changes needed</Button>,
    ]}>
      <div className="flex flex-col gap-2">
        <QaProofStrip projectId={projectId} attachments={attachments} />
        {worktree !== null && <div className="flex"><PreviewSliceButton projectId={projectId} worktree={worktree} size={size} /></div>}
        <Textarea aria-label="Note" invalid={missing && trimmed === ''} rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="What should change" />
      </div>
    </Hold>
  );
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
