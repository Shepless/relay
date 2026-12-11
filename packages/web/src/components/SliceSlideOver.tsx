import { sliceStatusOf, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { settingsHref } from '../layouts/nav';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { SliceStepTrack } from './SliceStepTrack';
import { FailureTail, SliceTabs, type Run, type SliceDep } from './SliceTabs';
import { ConfirmModal } from './AgentEditor';
import { NoteAction } from './WorkReleases';
import { SliceStatusBadge } from '../ui/status-badge';
import { WorkTypeBadge } from '../ui/work-type-badge';
import { messageOf } from '../transport/error';

/**
 * One slice in the contextual slide-over: a header that stays put (where it sits, its title, work type and state, the
 * one way forward its state allows and the rest behind `⋯`), the track of its steps, a card for whatever it waits on the owner for, then its tabs. The
 * `slice` view is followed only while it is open; its plan is read once when it opens, its runs again as it moves.
 */

type Detail = RpcOutput<'pipeline.slice'>;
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

export function SliceSlideOver({ sliceId, onClose, ...body }: SliceSlideOverProps) {
  return (
    <Sheet open={sliceId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent aria-describedby={undefined} className={SHEET}>
        {sliceId !== null && <SliceBody key={sliceId} sliceId={sliceId} onClose={onClose} {...body} />}
      </SheetContent>
    </Sheet>
  );
}

/** About 680px on the right; below 768px the shared bottom sheet, held at a fixed 92% of the screen so it never resizes while closing. */
const SHEET = 'gap-0 max-md:h-[92vh] md:w-[min(680px,92vw)] md:max-w-2xl';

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
  const moved = shown === null ? null : movedKey(shown);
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

/** What changes as the slice moves: its status and hold, its step, and each step's state. */
const movedKey = ({ detail, status }: Shown): string =>
  [status.kind, 'code' in status ? status.code : '', detail.currentStep, detail.steps.map((step) => step.status).join()].join('|');

interface SliceHeaderProps {
  /** Empty until the plan is read. */
  readonly title: string | undefined;
  readonly shown: Shown | null;
  readonly place: string | undefined;
  readonly failed: string | null;
  readonly actions: Actions;
}

/** `M6 · 07k` as its milestone and the slice's code; the code never holds the separator, so the last one splits them. */
function crumbsOf(place: string): readonly [string, string] {
  const at = place.lastIndexOf(' · ');
  return at === -1 ? [place, ''] : [place.slice(0, at), place.slice(at + 3)];
}

/** Stays put while the body scrolls: where the slice sits, its title, then work type, state and actions on one line, and a failure once. */
function SliceHeader({ title, shown, place, failed, actions }: SliceHeaderProps) {
  const crumbs = place === undefined ? null : crumbsOf(place);
  return (
    <header className="flex shrink-0 flex-col gap-2 border-b border-border p-4 pb-3">
      {crumbs !== null && (
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 pr-10 font-mono text-[11px] text-muted-foreground">
          <span className="truncate">{crumbs[0]}</span>
          {crumbs[1] !== '' && <><ChevronRight aria-hidden className="size-3 shrink-0" /><span>{crumbs[1]}</span></>}
        </nav>
      )}
      <SheetTitle className="pr-10 text-base leading-snug font-semibold">{title}</SheetTitle>
      {shown !== null && (
        <div className="flex flex-wrap items-center gap-1.5">
          <WorkTypeBadge slug={shown.detail.workflowSlug} />
          <SliceStatusBadge status={shown.status} />
          <StateActions status={shown.status} actions={actions} />
        </div>
      )}
      {failed !== null && <p role="alert" className="text-xs text-destructive">{failed}</p>}
    </header>
  );
}

function SliceBody({ projectId, sliceId, place, deps = [], queuePosition, onClose, onOpenSlice }: Omit<SliceSlideOverProps, 'sliceId'> & { readonly sliceId: SliceId }) {
  const socket = useTransport();
  const entry = useView({ name: 'slice', projectId, sliceId });
  const detail = useLastReady(entry);
  const item = useRead(() => socket.call('roadmap.item', { target: 'slice', sliceId }, projectId));
  const shown = detail === null ? null : { detail, status: statusOf(detail, queuePosition) };
  const runs = useRuns(projectId, shown);
  const actions = useActions(projectId, sliceId, onOpenSlice, onClose);
  const failed = entry.status === 'error' && detail === null ? entry.message : (item.error ?? actions.error ?? runs.error);
  const milestoneLabel = place === undefined ? undefined : crumbsOf(place)[0];
  return (
    <>
      <SliceHeader title={item.value?.title} shown={shown} place={place} failed={failed} actions={actions} />
      {shown !== null && <SliceStepTrack {...shown} />}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-[13px]">
        {shown !== null ? (
          <>
            <HoldCard {...shown} projectId={projectId} actions={actions} />
            <SliceTabs projectId={projectId} {...shown} plan={planOf(item)} runs={runs.runs} deps={deps} onOpenSlice={onOpenSlice} onError={actions.fail}
              place={place} milestoneLabel={milestoneLabel} />
          </>
        ) : entry.status !== 'error' && <p className="text-muted-foreground">Loading the slice…</p>}
      </div>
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
  const run = useCallback(async (change: () => Promise<unknown>) => {
    setBusy(true);
    fail(null);
    await change().catch((failure: unknown) => fail(messageOf(failure)));
    setBusy(false);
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
type Resolve = { of: 'gate'; approve: boolean; note?: string } | { of: 'failure'; settle: 'retry' | 'accept' | 'putBack' };
type Actions = ReturnType<typeof useActions>;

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

function StateActions({ status, actions }: { readonly status: SliceStatus; readonly actions: Actions }) {
  const [confirming, setConfirming] = useState(false);
  const acts = allowed(status);
  // only a slice that never ran can be deleted; anything with a run keeps its history
  const deletable = status.kind === 'planned';
  const run: Readonly<Record<Exclude<Act, 'Put back'>, () => Promise<void>>> = {
    Build: actions.build, Unqueue: () => actions.stop(true), Stop: () => actions.stop(false), Retry: actions.retry, Revert: actions.revert,
  };
  const forward = acts.find((act): act is Exclude<Act, 'Put back'> => FORWARD.has(act));
  const more = acts.filter((act): act is Exclude<Act, 'Put back'> => act !== forward && act !== 'Put back');
  if (acts.length === 0) return null;
  return (
    <div className="ml-auto flex flex-wrap items-start justify-end gap-1.5 max-md:w-full">
      {forward !== undefined && <Button size="sm" className="cursor-pointer" disabled={actions.busy} onClick={() => void run[forward]()}>{forward}</Button>}
      {acts.includes('Put back') && <NoteAction label="Put back" confirm="Put back" prompt="Why put it back" busy={actions.busy} onSend={(reason) => void actions.putBack(reason)} />}
      {(more.length > 0 || deletable) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="outline" className="size-8 cursor-pointer" aria-label="More actions" disabled={actions.busy}><MoreHorizontal /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {more.map((act) => <DropdownMenuItem key={act} onSelect={() => void run[act]()}>{act}</DropdownMenuItem>)}
            {deletable && <DropdownMenuItem variant="destructive" onSelect={() => setConfirming(true)}>Delete slice</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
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
    </div>
  );
}

function Hold({ heading, children, actions }: { readonly heading: string; readonly children?: ReactNode; readonly actions: ReactNode }) {
  return (
    <section aria-label={heading} className="flex flex-col gap-2 rounded-[var(--radius)] border border-primary/35 bg-primary/6 p-3">
      <h3 className="text-[13px] font-medium">{heading}</h3>{children}<div className="flex flex-wrap items-center gap-1.5">{actions}</div>
    </section>
  );
}

/** What holds the slice, with the way on that resolves it: the gate's own card, else the hold's reason and its controls. */
function HoldCard({ projectId, detail, status, actions }: { readonly projectId: string; readonly detail: Detail; readonly status: SliceStatus; readonly actions: Actions }) {
  if (!('code' in status)) return null;
  const { code } = status;
  if (code === 'waiting_owner') return <GateCard actions={actions} />;
  const found = detail.holdDetail;
  return <ReasonCard projectId={projectId} code={code} reason={status.reason.trim() || status.label} detail={found?.code === code ? found : null} actions={actions} />;
}

const go = (href: string, label: string) => <a key={href} href={href} className="text-xs text-primary underline-offset-2 hover:underline">{label}</a>;
const muted = (text: string) => <p className="text-muted-foreground">{text}</p>;
const of = <C extends HoldDetail['code']>(detail: HoldDetail | null, code: C) => (detail?.code === code ? (detail as Extract<HoldDetail, { code: C }>) : null);

interface ReasonCardProps {
  readonly projectId: string;
  readonly code: CardCode;
  /** The hold's plain words for the owner. */
  readonly reason: string;
  /** What the hold carries beyond its words, when it has any. */
  readonly detail: HoldDetail | null;
  readonly actions: Actions;
}

/** The controls a card can offer: a resolve or resume on the slide-over's actions. */
interface Controls {
  readonly again: (label: 'Resume' | 'Retry') => ReactNode;
  readonly settle: (label: string, settle: 'retry' | 'accept' | 'putBack', variant: 'default' | 'outline') => ReactNode;
  /** The project whose Settings the card's links open. */
  readonly projectId: string;
  /** The card's heading, so its body does not say it again. */
  readonly reason: string;
}
interface Way { readonly body?: ReactNode; readonly controls: ReactNode }

/** A summary beyond the heading: empty when the engine gave the hold the same words. */
const beyond = (text: string | undefined, reason: string): string => (text === undefined || text.trim() === reason ? '' : text);

const decide = (detail: HoldDetail | null, { settle, reason }: Controls): Way => {
  const decision = of(detail, 'needs_decision');
  const summary = beyond(decision?.summary, reason);
  return {
    controls: [settle('Accept as is', 'accept', 'default'), settle('Fix and retry', 'retry', 'outline'), settle('Put back', 'putBack', 'outline')],
    body: decision !== null && (
      <>
        {summary !== '' && <p>{summary}</p>}
        {decision.findings.length > 0 && <ul className="list-disc pl-5 text-muted-foreground">{decision.findings.map((finding, at) => <li key={at}>{finding}</li>)}</ul>}
      </>
    ),
  };
};

const noModel = (detail: HoldDetail | null, { again, projectId }: Controls): Way => {
  const slots = of(detail, 'no_model')?.missingSlots ?? [];
  return {
    controls: [go(settingsHref('subscriptions', projectId), 'Open Subscriptions'), again('Resume')],
    body: slots.length > 0 && (
      <ul className="flex flex-col gap-1">
        {slots.map((slot) => (
          <li key={`${slot.runner}/${slot.model}`} className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs">{slot.model}</span>
            <Badge variant="warning">{SLOT_REASON[slot.reason]}</Badge>
          </li>
        ))}
      </ul>
    ),
  };
};

const noReviewer = (detail: HoldDetail | null, { again, projectId }: Controls): Way => {
  const reviewer = of(detail, 'no_reviewer');
  return { controls: [go(settingsHref('workflows', projectId), 'Edit workflow'), again('Resume')], body: reviewer !== null && muted(`${reviewer.configuredCount} configured, all from the ${reviewer.builderFamily} family.`) };
};

const mergeFailed = (detail: HoldDetail | null, { again }: Controls): Way => {
  const merge = of(detail, 'merge_failed');
  return {
    controls: again('Retry'),
    body: merge !== null && (
      <>
        {merge.files.length > 0 && <span className="flex flex-wrap gap-1">{merge.files.map((file) => <span key={file} className="rounded border border-border px-1 font-mono text-[10.5px] text-muted-foreground">{file}</span>)}</span>}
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
  owner_requested: (_, { again }) => ({ controls: again('Resume') }),
  stopped: (_, { again }) => ({ controls: again('Retry') }),
};

/** Any hold but the gate, and a stop: its plain reason as the heading, what it carries, and the controls that move it on. */
function ReasonCard({ projectId, code, reason, detail, actions }: ReasonCardProps) {
  const act = (label: string, onClick: () => void, variant: 'default' | 'outline') => (
    <Button key={label} size="sm" variant={variant} className="cursor-pointer" disabled={actions.busy} onClick={onClick}>{label}</Button>
  );
  const controls: Controls = {
    again: (label) => act(label, () => void actions.retry(), 'default'),
    settle: (label, settle, variant) => act(label, () => void actions.resolve({ of: 'failure', settle }), variant),
    projectId,
    reason,
  };
  const way = WAYS[code](detail, controls);
  return <Hold heading={reason} actions={way.controls}>{way.body}</Hold>;
}

const SLOT_REASON = { unconfigured: 'Not set up', signed_out: 'Signed out', unavailable: 'Unavailable', over_quota: 'Over quota' } as const;

/** The gate: approve, or send it back with a note saying what to change (the note is then required). */
function GateCard({ actions }: { readonly actions: Actions }) {
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const trimmed = note.trim();
  const changes = () => (trimmed === '' ? setMissing(true) : void actions.resolve({ of: 'gate', approve: false, note: trimmed }));
  return (
    <Hold heading="Review the work at its gate" actions={[
      <Button key="approve" size="sm" className="cursor-pointer" disabled={actions.busy} onClick={() => void actions.resolve({ of: 'gate', approve: true, ...(trimmed === '' ? {} : { note: trimmed }) })}>Approve</Button>,
      <Button key="changes" size="sm" variant="outline" className="cursor-pointer" disabled={actions.busy} onClick={changes}>Changes needed</Button>,
    ]}>
      <Textarea aria-label="Note" aria-invalid={missing && trimmed === ''} rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="What should change" />
    </Hold>
  );
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
