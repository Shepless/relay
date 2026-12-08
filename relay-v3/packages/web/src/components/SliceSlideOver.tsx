import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { SliceStepTrack, type Run } from './SliceStepTrack';
import { SliceTabs, type SliceDep } from './SliceTabs';
import { NoteAction, messageOf } from './WorkReleases';
import { SliceStateBadge, WorkTypeBadge, atGate } from './WorkTypeBadge';

/**
 * One slice in the contextual slide-over: a header that stays put (its title, work type, state, place and the actions
 * that state allows), the track of its steps, a card for whatever it waits on the owner for, then its tabs. The
 * `slice` view is followed only while it is open; its plan is read once when it opens, its runs again as it moves.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type State = Detail['state'];
type HoldReason = NonNullable<Detail['holdReason']>;

interface SliceSlideOverProps {
  readonly projectId: string;
  /** The slice shown, or null when the slide-over is closed. */
  readonly sliceId: SliceId | null;
  /** Where the slice sits on the roadmap (`M6 · 07k`), shown as a mono pill beside its badges. */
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
        {sliceId !== null && <SliceBody key={sliceId} sliceId={sliceId} {...body} />}
      </SheetContent>
    </Sheet>
  );
}

/** About 680px on the right; below 768px a bottom sheet. */
const SHEET = 'w-[min(680px,92vw)] max-w-full gap-0 sm:max-w-2xl max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:h-[92vh] max-md:w-full max-md:rounded-t-[14px] max-md:border-t max-md:border-l-0 max-md:data-[state=open]:slide-in-from-bottom max-md:data-[state=closed]:slide-out-to-bottom';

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

/** The slice's runs, read again whenever it moves (state, step or hold), so the track's timings follow it. */
function useRuns(projectId: string, detail: Detail | null): { readonly runs: readonly Run[] | null; readonly error: string | null } {
  const socket = useTransport();
  const [state, setState] = useState<{ runs: readonly Run[] | null; error: string | null }>({ runs: null, error: null });
  const sliceId = detail?.sliceId;
  const moved = detail === null ? null : [detail.state, detail.currentStep, detail.holdKind, detail.steps.map((step) => step.status).join()].join('|');
  useEffect(() => {
    if (sliceId === undefined || moved === null) return undefined;
    let live = true;
    socket.call('pipeline.runs', { scope: 'list', sliceId }, projectId)
      .then((page) => live && setState({ runs: page.runs, error: null }), (error: unknown) => live && setState((now) => ({ ...now, error: messageOf(error) })));
    return () => void (live = false);
  }, [socket, projectId, sliceId, moved]);
  return state;
}

interface SliceHeaderProps {
  /** Empty until the plan is read. */
  readonly title: string | undefined;
  readonly detail: Detail | null;
  readonly place: string | undefined;
  readonly failed: string | null;
  readonly actions: Actions;
}

/** Stays put while the body scrolls: the title, then work type, state, place and actions on one line, and a failure once. */
function SliceHeader({ title, detail, place, failed, actions }: SliceHeaderProps) {
  return (
    <header className="flex shrink-0 flex-col gap-2 border-b border-border p-4 pb-3">
      <SheetTitle className="pr-10 text-base leading-snug font-semibold">{title}</SheetTitle>
      {detail !== null && (
        <div className="flex flex-wrap items-center gap-1.5">
          <WorkTypeBadge slug={detail.workflowSlug} />
          <SliceStateBadge state={detail.state} holdKind={detail.holdKind} />
          {place !== undefined && <span className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{place}</span>}
          <StateActions detail={detail} actions={actions} />
        </div>
      )}
      {failed !== null && <p role="alert" className="text-xs text-destructive">{failed}</p>}
    </header>
  );
}

function SliceBody({ projectId, sliceId, place, deps = [], queuePosition, onOpenSlice }: Omit<SliceSlideOverProps, 'sliceId' | 'onClose'> & { readonly sliceId: SliceId }) {
  const socket = useTransport();
  const entry = useView({ name: 'slice', projectId, sliceId });
  const detail = useLastReady(entry);
  const item = useRead(() => socket.call('roadmap.item', { target: 'slice', sliceId }, projectId));
  const runs = useRuns(projectId, detail);
  const actions = useActions(projectId, sliceId, onOpenSlice);
  const failed = entry.status === 'error' && detail === null ? entry.message : (item.error ?? actions.error ?? runs.error);
  return (
    <>
      <SliceHeader title={item.value?.title} detail={detail} place={place} failed={failed} actions={actions} />
      {detail !== null && <SliceStepTrack detail={detail} runs={runs.runs} />}
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-[13px]">
        {detail !== null ? (
          <>
            <HoldCard detail={detail} actions={actions} />
            <SliceTabs projectId={projectId} detail={detail} plan={item.error === null ? item.value?.plan : ''} runs={runs.runs} deps={deps} queuePosition={queuePosition} onOpenSlice={onOpenSlice} onError={actions.fail} />
          </>
        ) : entry.status !== 'error' && <p className="text-muted-foreground">Loading the slice…</p>}
      </div>
    </>
  );
}

/** Every change the slide-over makes to its slice: one at a time, a failure said once in its header. */
function useActions(projectId: string, sliceId: SliceId, onOpenSlice: (sliceId: SliceId) => void) {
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
    resolve: (input: Resolve) => run(() => socket.call('pipeline.resolve', { sliceId, ...input }, projectId)),
  };
}
type Resolve = { of: 'gate'; approve: boolean; note?: string } | { of: 'failure'; settle: 'retry' | 'accept' | 'putBack' };
type Actions = ReturnType<typeof useActions>;

/** The hold cards that carry their own way on (a resume or a settle), so the header does not offer it again. */
const carded = (detail: Detail): HoldReason['code'] | 'gate' | null =>
  atGate(detail) ? 'gate' : detail.holdKind === 'owner' ? (detail.holdReason?.code ?? null) : null;

type Act = 'Build' | 'Unqueue' | 'Stop' | 'Retry' | 'Revert' | 'Put back';
const STATE_ACTS: Readonly<Record<State, readonly Act[]>> = {
  planned: ['Build'], queued: ['Unqueue', 'Put back'], active: ['Stop', 'Put back'], awaiting_gate: ['Stop', 'Put back'], completed: ['Revert'], released: [],
};

/** The actions the slice's state allows, each once: a stopped slice is retried, not stopped; a decision card puts back itself. */
function allowed(detail: Detail): readonly Act[] {
  const halted = detail.holdKind === 'stopped' || detail.holdKind === 'retrying';
  const decision = carded(detail) === 'needs_decision';
  return STATE_ACTS[detail.state].flatMap((act) => (act === 'Stop' && halted ? ['Retry' as const] : act === 'Put back' && decision ? [] : [act]));
}

/** The one way forward is filled with the highlight; the others are outlined. */
const FORWARD: ReadonlySet<Act> = new Set(['Build', 'Retry']);

function StateActions({ detail, actions }: { readonly detail: Detail; readonly actions: Actions }) {
  const acts = allowed(detail);
  const run: Readonly<Record<Exclude<Act, 'Put back'>, () => Promise<void>>> = {
    Build: actions.build, Unqueue: () => actions.stop(true), Stop: () => actions.stop(false), Retry: actions.retry, Revert: actions.revert,
  };
  if (acts.length === 0) return null;
  return (
    <div className="ml-auto flex flex-wrap items-start gap-1.5 max-md:w-full">
      {acts.map((act) => act === 'Put back'
        ? <NoteAction key={act} label={act} confirm={act} prompt="Why put it back" busy={actions.busy} onSend={(reason) => void actions.putBack(reason)} />
        : <Button key={act} size="sm" variant={FORWARD.has(act) ? 'default' : 'outline'} className="cursor-pointer" disabled={actions.busy} onClick={() => void run[act]()}>{act}</Button>)}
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

/** What the slice waits on the owner for, with the one way on that resolves it. */
function HoldCard({ detail, actions }: { readonly detail: Detail; readonly actions: Actions }) {
  const card = carded(detail);
  if (card === 'gate') return <GateCard actions={actions} />;
  return card === null || detail.holdReason === null ? null : <ReasonCard reason={detail.holdReason} actions={actions} />;
}

const go = (href: string, label: string) => <a key={href} href={href} className="text-xs text-primary underline-offset-2 hover:underline">{label}</a>;
const muted = (text: string) => <p className="text-muted-foreground">{text}</p>;

function ReasonCard({ reason, actions }: { readonly reason: HoldReason; readonly actions: Actions }) {
  const act = (label: string, onClick: () => void, variant: 'default' | 'outline') => (
    <Button key={label} size="sm" variant={variant} className="cursor-pointer" disabled={actions.busy} onClick={onClick}>{label}</Button>
  );
  const again = (label: 'Resume' | 'Retry') => act(label, () => void actions.retry(), 'default');
  switch (reason.code) {
    case 'needs_decision':
      return (
        <Hold heading="A decision is needed" actions={[
          act('Accept as is', () => void actions.resolve({ of: 'failure', settle: 'accept' }), 'default'),
          act('Fix and retry', () => void actions.resolve({ of: 'failure', settle: 'retry' }), 'outline'),
          act('Put back', () => void actions.resolve({ of: 'failure', settle: 'putBack' }), 'outline'),
        ]}>
          <p>{reason.summary}</p>
          {reason.findings.length > 0 && <ul className="list-disc pl-5 text-muted-foreground">{reason.findings.map((finding, at) => <li key={at}>{finding}</li>)}</ul>}
        </Hold>
      );
    case 'no_available_model':
      return (
        <Hold heading={`No model is available for ${reason.stepName}`} actions={[go('#/subscriptions', 'Open Subscriptions'), again('Resume')]}>
          <ul className="flex flex-col gap-1">
            {reason.missingSlots.map((slot) => (
              <li key={`${slot.runner}/${slot.model}`} className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs">{slot.model}</span>
                <Badge variant="warning">{SLOT_REASON[slot.reason]}</Badge>
              </li>
            ))}
          </ul>
        </Hold>
      );
    case 'no_cross_family_reviewer':
      return <Hold heading={`No reviewer outside the ${reason.builderFamily} family for ${reason.stepName}`} actions={[go('#/workflows', 'Edit workflow'), again('Resume')]}>{muted(`${reason.configuredCount} configured, all from the builder's family.`)}</Hold>;
    case 'escalation_exhausted':
      return <Hold heading={`${reason.stepName} failed after ${reason.attempts} attempts`} actions={again('Retry')}>{muted(reason.lastError)}</Hold>;
    case 'quota_exhausted':
      return <Hold heading={`Out of quota on ${reason.runners.join(', ')}`} actions={again('Resume')}>{reason.earliestResetAt !== null && muted(`Resets ${when(reason.earliestResetAt)}.`)}</Hold>;
    case 'baseline_failing':
      return <Hold heading="The baseline is failing" actions={again('Retry')}>{muted(reason.summary)}</Hold>;
    case 'owner_requested':
      return <Hold heading="Held for you" actions={again('Resume')}><p>{reason.message}</p></Hold>;
  }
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
