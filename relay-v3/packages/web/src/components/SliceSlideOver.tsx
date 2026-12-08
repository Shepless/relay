import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { Check, Circle, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { optimistic } from '../transport/rpc';
import { useLastReady, useTransport, useView } from '../transport/react';
import { Badge, type BadgeVariant } from '../ui/badge';
import { Button } from '../ui/button';
import { ButtonGroup } from '../ui/button-group';
import { Checkbox } from '../ui/checkbox';
import { cn } from '../ui/cn';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { Textarea } from '../ui/textarea';
import { STATE_WORD, atGate } from './RoadmapGraph';
import { NoteAction, StepBar, messageOf } from './WorkReleases';

/**
 * One slice in the contextual slide-over: its title, state and the actions that state allows; a card for whatever it
 * waits on the owner for; then its plan, its runs and evidence, and its events. `pipeline.slice` is followed as the
 * `slice` view only while it is open, and its plan is read once when it opens.
 */

type Detail = RpcOutput<'pipeline.slice'>;
type State = Detail['state'];
type HoldReason = NonNullable<Detail['holdReason']>;

interface SliceSlideOverProps {
  readonly projectId: string;
  /** The slice shown, or null when the slide-over is closed. */
  readonly sliceId: SliceId | null;
  /** Where the slice sits on the roadmap (`M6 · 07k`), shown muted beside its badges. */
  readonly place?: string | undefined;
  readonly onClose: () => void;
  /** Shows another slice: the one a revert made. */
  readonly onOpenSlice: (sliceId: SliceId) => void;
}

export function SliceSlideOver({ projectId, sliceId, place, onClose, onOpenSlice }: SliceSlideOverProps) {
  return (
    <Sheet open={sliceId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent aria-describedby={undefined} className={SHEET}>
        {sliceId !== null && <SliceBody key={sliceId} projectId={projectId} sliceId={sliceId} place={place} onOpenSlice={onOpenSlice} />}
      </SheetContent>
    </Sheet>
  );
}

/** 480px on the right; below 768px a bottom sheet. */
const SHEET = 'w-[480px] max-w-full gap-0 sm:max-w-[480px] max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:h-[92vh] max-md:w-full max-md:rounded-t-[14px] max-md:border-t max-md:border-l-0 max-md:data-[state=open]:slide-in-from-bottom max-md:data-[state=closed]:slide-out-to-bottom';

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

type Tab = 'plan' | 'runs' | 'events';
const TABS = [{ value: 'plan', label: 'Plan' }, { value: 'runs', label: 'Runs & Evidence' }, { value: 'events', label: 'Events' }] as const;

function SliceBody({ projectId, sliceId, place, onOpenSlice }: Omit<SliceSlideOverProps, 'sliceId' | 'onClose'> & { readonly sliceId: SliceId }) {
  const socket = useTransport();
  const entry = useView({ name: 'slice', projectId, sliceId });
  const detail = useLastReady(entry);
  const item = useRead(() => socket.call('roadmap.item', { target: 'slice', sliceId }, projectId));
  const actions = useActions(projectId, sliceId, onOpenSlice);
  const failed = entry.status === 'error' && detail === null ? entry.message : (item.error ?? actions.error);
  return (
    <>
      <header className="flex flex-col gap-2 border-b border-border p-4 pr-10">
        <SheetTitle className="text-base leading-snug">{item.value?.title ?? ''}</SheetTitle>
        {detail !== null && <SliceFacts detail={detail} place={place} actions={actions} />}
        {failed !== null && <p role="alert" className="text-xs text-destructive">{failed}</p>}
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 text-[13px]">
        {detail !== null ? <SliceTabs projectId={projectId} detail={detail} plan={item.value?.plan ?? null} actions={actions} />
          : entry.status !== 'error' && <p className="text-muted-foreground">Loading the slice…</p>}
      </div>
    </>
  );
}

function SliceFacts({ detail, place, actions }: { readonly detail: Detail; readonly place: string | undefined; readonly actions: Actions }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={STATE_BADGE[detail.state]}>{STATE_WORD[detail.state]}</Badge>
        <Badge variant="outline" className="font-mono">{detail.workflowSlug}</Badge>
        {place !== undefined && <span className="text-xs text-muted-foreground">{place}</span>}
      </div>
      <StateActions detail={detail} actions={actions} />
    </>
  );
}

function SliceTabs({ projectId, detail, plan, actions }: { readonly projectId: string; readonly detail: Detail; readonly plan: string | null; readonly actions: Actions }) {
  const [tab, setTab] = useState<Tab>('plan');
  return (
    <>
      <HoldCard detail={detail} actions={actions} />
      <ButtonGroup label="Slice section" options={TABS} value={tab} onChange={setTab} />
      {tab === 'plan' && <PlanTab projectId={projectId} detail={detail} plan={plan} onError={actions.fail} />}
      {tab === 'runs' && <RunsTab projectId={projectId} detail={detail} />}
      {tab === 'events' && <EventsTab projectId={projectId} detail={detail} />}
    </>
  );
}

const STATE_BADGE: Readonly<Record<State, BadgeVariant>> = {
  planned: 'outline', queued: 'info', active: 'highlight', awaiting_gate: 'warning', completed: 'success', released: 'success',
};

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

function StateActions({ detail, actions }: { readonly detail: Detail; readonly actions: Actions }) {
  const acts = allowed(detail);
  const run: Readonly<Record<Exclude<Act, 'Put back'>, () => Promise<void>>> = {
    Build: actions.build, Unqueue: () => actions.stop(true), Stop: () => actions.stop(false), Retry: actions.retry, Revert: actions.revert,
  };
  if (acts.length === 0) return null;
  return (
    <div className="flex flex-wrap items-start gap-1.5">
      {acts.map((act) => act === 'Put back'
        ? <NoteAction key={act} label={act} confirm={act} prompt="Why put it back" busy={actions.busy} onSend={(reason) => void actions.putBack(reason)} />
        : <Button key={act} size="sm" variant="outline" disabled={actions.busy} onClick={() => void run[act]()}>{act}</Button>)}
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
    <Button key={label} size="sm" variant={variant} disabled={actions.busy} onClick={onClick}>{label}</Button>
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
      <Button key="approve" size="sm" disabled={actions.busy} onClick={() => void actions.resolve({ of: 'gate', approve: true, ...(trimmed === '' ? {} : { note: trimmed }) })}>Approve</Button>,
      <Button key="changes" size="sm" variant="outline" disabled={actions.busy} onClick={changes}>Changes needed</Button>,
    ]}>
      <Textarea aria-label="Note" aria-invalid={missing && trimmed === ''} rows={3} value={note} onChange={(event) => setNote(event.target.value)} placeholder="What should change" />
    </Hold>
  );
}

const when = (at: number): string => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** A labelled part of a tab, drawn only when it has something to show. */
const Section = ({ label, shown = true, children }: { readonly label: string; readonly shown?: boolean; readonly children: ReactNode }) =>
  shown && <section className="flex flex-col gap-1.5"><h3 className="text-xs tracking-[.02em] text-muted-foreground uppercase">{label}</h3>{children}</section>;

/** A plan's sections by heading: `## Outcome` prose (else what precedes any heading), and each list item of `## Acceptance` and `## Tasks`. */
function readPlan(plan: string): { outcome: string; checks: Map<string, string>; tasks: string[] } {
  const preamble: string[] = [];
  const sections = new Map<string, string[]>();
  let current = preamble;
  for (const line of plan.split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) sections.set(heading[1]?.toLowerCase() ?? '', (current = []));
    else current.push(line);
  }
  const items = (name: string) => (sections.get(name) ?? []).flatMap((line) => /^\s*- \[[ xX]\] (.+)$/.exec(line)?.[1] ?? []);
  const checks = new Map(items('acceptance').flatMap((text) => {
    const parts = /^(.*?)\s*\(proof: [^|]*\| id: ([^)]+)\)$/.exec(text);
    return parts?.[1] !== undefined && parts[2] !== undefined ? [[parts[2].trim(), parts[1]] as const] : [];
  }));
  return { outcome: (sections.get('outcome') ?? preamble).join('\n').trim(), checks, tasks: items('tasks') };
}

const CHECK_ICON = {
  met: <Check aria-label="Met" className="size-3.5 text-success" />,
  'not-met': <X aria-label="Not met" className="size-3.5 text-destructive" />,
  unknown: <Circle aria-label="Not ruled" className="size-3.5 text-muted-foreground" />,
} as const;

function PlanTab({ projectId, detail, plan, onError }: { readonly projectId: string; readonly detail: Detail; readonly plan: string | null; readonly onError: (message: string) => void }) {
  const socket = useTransport();
  const [ticks, setTicks] = useState<{ readonly basis: readonly number[]; readonly over: ReadonlyMap<number, boolean> }>({ basis: detail.tasksDone, over: new Map() });
  // a new ticked list from the view is the truth: what was ticked here has either landed in it or been overtaken
  if (ticks.basis !== detail.tasksDone) setTicks({ basis: detail.tasksDone, over: new Map() });
  if (plan === null) return <p className="text-muted-foreground">Loading the plan…</p>;
  const { outcome, checks, tasks } = readPlan(plan);
  const ticked = (task: number) => ticks.over.get(task) ?? detail.tasksDone.includes(task);
  const set = (task: number, done: boolean) => setTicks((now) => ({ ...now, over: new Map(now.over).set(task, done) }));
  const tick = (task: number, done: boolean) =>
    void optimistic({ apply: () => set(task, done), rollback: () => set(task, !done), commit: () => socket.call('roadmap.tick', { sliceId: detail.sliceId, task, done }, projectId) })
      .catch((error: unknown) => onError(messageOf(error)));
  return (
    <div className="flex flex-col gap-4">
      <Section label="Outcome" shown={outcome !== ''}><p className="whitespace-pre-wrap">{outcome}</p></Section>
      <Section label="Acceptance" shown={detail.checks.length > 0}>
        <ul className="flex flex-col gap-2">
          {detail.checks.map((check) => (
            <li key={check.checkId} data-check={check.checkId} className="flex gap-2">
              <span className="mt-0.5 shrink-0">{CHECK_ICON[check.status]}</span>
              <span className="flex min-w-0 flex-col">
                <span>{checks.get(check.checkId) ?? check.checkId}</span>
                {check.reason !== null && <span className="text-xs text-muted-foreground">{check.reason}</span>}
              </span>
            </li>
          ))}
        </ul>
      </Section>
      <Section label="Tasks" shown={tasks.length > 0}>
        <ul className="flex flex-col gap-2">
          {tasks.map((task, at) => (
            <li key={at} className="flex items-start gap-2">
              <Checkbox aria-label={task} className="mt-0.5" checked={ticked(at)} onCheckedChange={(done) => tick(at, done)} />
              <span className={cn(ticked(at) && 'text-muted-foreground line-through')}>{task}</span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

const OUTCOME = { approved: ['Approved', 'success'], approved_with_fixes: ['Approved with fixes', 'success'], changes: ['Changes', 'warning'], needs_decision: ['Needs decision', 'warning'] } as const;
const RESULT_BADGE = { passed: 'success', failed: 'destructive', unknown: 'secondary' } as const;
const RUN_BADGE = { running: 'highlight', succeeded: 'success', failed: 'destructive', stopped: 'secondary' } as const;

function RunsTab({ projectId, detail }: { readonly projectId: string; readonly detail: Detail }) {
  const socket = useTransport();
  const runs = useRead(() => socket.call('pipeline.runs', { scope: 'list', sliceId: detail.sliceId }, projectId));
  return (
    <div className="flex flex-col gap-4">
      <StepBar steps={detail.steps} />
      <Section label="Runs">
        {runs.error !== null && <p className="text-destructive">{runs.error}</p>}
        {runs.value === null ? runs.error === null && <p className="text-muted-foreground">Loading runs…</p> : runs.value.runs.length === 0 ? <p className="text-muted-foreground">No runs yet.</p> : (
          <ul className="flex flex-col gap-1">
            {runs.value.runs.map((each) => (
              <li key={each.runId} className="flex items-center gap-2">
                <Badge variant={RUN_BADGE[each.status]}>{each.status}</Badge>
                {each.step !== null && <span className="truncate">{each.step}</span>}
                <span className="ml-auto font-mono text-[11px] text-muted-foreground">{when(each.startedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section label="Revisions" shown={detail.revisions.length > 0}>
        <ul className="flex flex-col gap-1">
          {detail.revisions.map((revision) => (
            <li key={revision.n} className="flex items-center gap-2">
              <span className="font-mono text-xs">{[`rev ${revision.n}`, ...(revision.commit === null ? [] : [revision.commit.slice(0, 7)]), `${revision.met}/${revision.total}`].join(' · ')}</span>
              {revision.outcome !== null ? <Badge variant={OUTCOME[revision.outcome][1]} title={revision.outcomeText ?? undefined}>{OUTCOME[revision.outcome][0]}</Badge> : revision.current && <Badge variant="outline">Open</Badge>}
            </li>
          ))}
        </ul>
      </Section>
      <Section label="Evidence" shown={detail.evidence.length > 0}>
        <ul className="flex flex-col gap-2">
          {detail.evidence.map((each) => (
            <li key={each.id} className="flex flex-col gap-0.5">
              <span className="flex items-start gap-2"><Badge variant={RESULT_BADGE[each.result]}>{each.kind}</Badge><span className="min-w-0 break-words">{each.text}</span></span>
              {each.files.length > 0 && <span className="font-mono text-[11px] break-all text-muted-foreground">{each.files.join('  ')}</span>}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function EventsTab({ projectId, detail }: { readonly projectId: string; readonly detail: Detail }) {
  const socket = useTransport();
  const [older, setOlder] = useState<{ readonly events: Detail['events']; readonly more: boolean } | null>(null);
  const [load, setLoad] = useState<{ readonly busy: boolean; readonly error: string | null }>({ busy: false, error: null });
  const events = [...detail.events, ...(older?.events ?? [])];
  const more = older === null ? detail.more : older.more;
  // the view holds the newest page; older pages are read from the oldest event shown, one page at a time
  const loadOlder = () => {
    setLoad({ busy: true, error: null });
    void socket.call('pipeline.slice', { sliceId: detail.sliceId, before: events.at(-1)?.at ?? 0 }, projectId).then((page) => {
      setOlder((now) => ({ events: [...(now?.events ?? []), ...page.events], more: page.more })); setLoad({ busy: false, error: null });
    }, (failure: unknown) => setLoad({ busy: false, error: messageOf(failure) }));
  };
  if (events.length === 0) return <p className="text-muted-foreground">No events yet.</p>;
  return (
    <div className="flex flex-col gap-2">
      <ol className="flex flex-col gap-1.5">
        {events.map((event, at) => (
          <li key={`${event.at}-${at}`} className="flex items-start gap-2">
            <span aria-hidden className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', at === 0 ? 'bg-primary' : 'bg-muted')} />
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{when(event.at)}</span>
            <span className="min-w-0 break-words"><span className="font-medium">{event.kind}</span> {event.detail}</span>
          </li>
        ))}
      </ol>
      {load.error !== null && <p className="text-destructive">{load.error}</p>}
      {more && <Button size="sm" variant="ghost" className="self-start" disabled={load.busy} onClick={loadOlder}>Load older</Button>}
    </div>
  );
}
