import type { RpcInput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArchitecturePartDrill, resolveDrillTarget } from '../components/architecture/ArchitecturePartDrill';
import { HealthStrip } from '../components/architecture/HealthStrip';
import { CheckingCard, CoverageNotice, ReviewErrorCard, reviewErrorCopy } from '../components/architecture/MapStatus';
import { PatternsGrid } from '../components/architecture/PatternsGrid';
import { SystemBlueprint } from '../components/architecture/SystemBlueprint';
import type { ArchitectureFinding, ArchitectureView } from '../components/architecture/tone';
import { WorthFixingList } from '../components/architecture/WorthFixingList';
import { Button, ButtonGroup } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const SECTIONS = [
  { id: 'fixes', label: 'Fixes' },
  { id: 'blueprint', label: 'Parts' },
  { id: 'patterns', label: 'Conventions' },
] as const;
type Section = (typeof SECTIONS)[number];
type SectionId = Section['id'];
type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: ArchitectureView }
  | { readonly status: 'failed' };
type ArchitectureAction = RpcInput<'architecture.act'>;
type SingleAction = Extract<ArchitectureAction, { readonly op: 'scan' | 'cancel' | 'keepAsIs' | 'setEnabled' }>;
type BusyAction = 'scan' | 'keep' | 'enable' | 'cancel';
/** The two halves of `Update map`: the free scan, then the AI review. */
type Updating = 'scan' | 'analyze';
type ActionFailure = { readonly message: string; readonly review: boolean; readonly retry: () => void };
/** An AI review whose reply was lost or refused before its outcome was known. */
type Unsettled = { readonly failure: ActionFailure; readonly reviewedAt: number | null };
type LeadState = { readonly phase: 'idle' | 'sending' | 'sent' } | { readonly phase: 'failed'; readonly text: string };

const POLL_MS = 1_500;
/** Failed progress reads in a row, each waiting twice as long as the last, before the page stops and offers a retry. */
const MAX_POLL_FAILURES = 5;
const anchorId = (id: SectionId) => `arch-${id}`;
const busyNameOf = (op: SingleAction['op']): BusyAction => (op === 'keepAsIs' ? 'keep' : op === 'setEnabled' ? 'enable' : op);
const ACTION_ERRORS: Readonly<Record<SingleAction['op'], string>> = {
  scan: "Couldn't update the map.",
  cancel: "Couldn't cancel the update.",
  keepAsIs: "Couldn't save that choice.",
  setEnabled: "Couldn't turn on the architecture map.",
};

/** Architecture (`#/p/<id>/architecture`): verdict and top fixes, how the parts fit together, conventions spotted in code, and drill-down. */
export function Architecture({ projectId }: { readonly projectId: string }) {
  return <ProjectArchitecture key={projectId} projectId={projectId} />;
}

function ArchitectureLoading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-6 tabular-nums">
      <span role="status" className="sr-only">Loading architecture map…</span>
      <div className="grid grid-cols-1 overflow-hidden rounded-[var(--radius-lg)] border border-edge bg-card md:grid-cols-[1.15fr_1fr_1fr]">
        {[0, 1, 2].map((cell) => (
          <div key={cell} className={cell > 0 ? 'flex flex-col gap-2.5 border-t border-hairline px-5 py-4 md:border-t-0 md:border-l' : 'flex flex-col gap-2.5 px-5 py-4'}>
            <Skeleton className="h-3 w-24" /><Skeleton className="h-8 w-20" /><Skeleton className="h-2.5 w-full" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-edge bg-card p-4">
        <Skeleton className="h-4 w-44" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /><Skeleton className="hidden h-24 w-full md:block" />
        </div>
      </div>
    </div>
  );
}

function SectionJumpNav({ sections, active, onJump }: { readonly sections: readonly Section[]; readonly active: SectionId; readonly onJump: (id: SectionId) => void }) {
  return (
    <nav aria-label="Sections" className="flex shrink-0 items-center gap-4 overflow-x-auto border-b border-hairline px-4 scrollbar-none md:gap-5 md:px-6">
      {sections.map((s) => (
        <button
          key={s.id} type="button" aria-current={s.id === active ? 'true' : undefined} onClick={() => onJump(s.id)}
          className={cn(
            'cursor-pointer py-2.5 text-[13px] whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
            s.id === active ? 'font-medium text-foreground shadow-[inset_0_-2px_0_var(--primary)]' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {s.label}
        </button>
      ))}
    </nav>
  );
}

/** When the map was last refreshed; the summary says when the AI last checked quality. The count is of files the next
 *  review covers, not files changed: when the reviewed commit is gone, the engine lists every file. */
function freshnessOf(view: ArchitectureView, scannedAt: number): string {
  const facts = [`Updated ${ago(scannedAt)}`];
  const toReview = view.review ? view.changedFilesSinceReview : 0;
  if (toReview > 0) facts.push(`${toReview} ${toReview === 1 ? 'file' : 'files'} to review`);
  return facts.join(' · ');
}

function HeaderMeta({ view, scannedAt }: { readonly view: ArchitectureView; readonly scannedAt: number }) {
  return (
    <>
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', view.checking.error ? 'bg-warning' : 'bg-success')} />
      <span className="truncate tabular-nums">{freshnessOf(view, scannedAt)}</span>
    </>
  );
}

function ArchitectureHeader(props: {
  readonly phone: boolean; readonly view: ArchitectureView | null; readonly active: boolean; readonly busyAction: BusyAction | null;
  readonly sections: readonly Section[] | null; readonly activeSection: SectionId; readonly onJump: (id: SectionId) => void;
  readonly onUpdate: () => void; readonly onCancel: () => void;
}) {
  const { view, busyAction } = props;
  const mapped = view?.enabled && view.hasSnapshot ? view : null;
  const button = props.active
    ? <Button size="sm" icon="x" loading={busyAction === 'cancel'} onClick={props.onCancel}>Cancel</Button>
    : <Button size="sm" icon="refresh-cw" disabled={mapped === null || busyAction !== null} onClick={props.onUpdate}>Update map</Button>;
  const meta = mapped && mapped.scannedAt !== null ? <HeaderMeta view={mapped} scannedAt={mapped.scannedAt} /> : undefined;
  return (
    <>
      {props.phone ? (
        <>
          <PageHeader title="Architecture" actions={button} />
          {meta && <div className="flex shrink-0 items-center gap-1.5 border-b border-hairline px-4 py-2.5 text-xs text-muted-foreground">{meta}</div>}
        </>
      ) : (
        <PageHeader title="Architecture" meta={meta} actions={button} />
      )}
      {props.sections && <SectionJumpNav sections={props.sections} active={props.activeSection} onJump={props.onJump} />}
    </>
  );
}

const FailureNotice = ({ message, onRetry }: { readonly message: string; readonly onRetry: (() => void) | undefined }) => (
  <div role="alert" className="flex items-center gap-2 rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
    <Icon name="triangle-alert" size={14} />
    <span className="min-w-0 flex-1 wrap-anywhere">{message}</span>
    {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>Try again</Button>}
  </div>
);

function ArchitectureBody(props: {
  readonly projectId: string; readonly loaded: Loaded; readonly selectedPartId: string | null;
  readonly busyAction: BusyAction | null; readonly reviewError: string | null;
  readonly onRetryLoad: () => void; readonly onEnable: () => void; readonly onScan: () => void;
  readonly onUpdate: () => void; readonly onAskLead: (text: string) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const { projectId, loaded, busyAction } = props;
  if (loaded.status === 'loading') return <ArchitectureLoading />;
  if (loaded.status === 'failed') {
    return (
      <EmptyState
        tone="error" icon="triangle-alert" title="Couldn't read the code" description="Relay couldn't load the map for this project. Try again, or ask Lead to look into it."
        action={<ButtonGroup><Button icon="refresh-cw" onClick={props.onRetryLoad}>Try again</Button><Button variant="ghost" onClick={() => props.onAskLead('The Architecture page failed to load. Please inspect why.')}>Ask Lead</Button></ButtonGroup>}
      />
    );
  }
  const { view } = loaded;
  if (!view.enabled) {
    return (
      <EmptyState
        icon="network" title="Architecture map is off"
        description="Turn it on to see your project's parts, the conventions in its code and the spots worth fixing."
        action={<ButtonGroup><Button variant="primary" icon="network" loading={busyAction === 'enable'} onClick={props.onEnable}>Enable architecture map</Button><Button variant="ghost" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'general' }))}>Open settings</Button></ButtonGroup>}
      />
    );
  }
  if (!view.hasSnapshot) {
    if (view.checking.active) return <CheckingCard checking={view.checking} />;
    return (
      <EmptyState
        icon="map" title="See how your project fits together" description="Relay reads your code and draws a simple map of its parts."
        action={<Button variant="primary" icon="map" loading={busyAction === 'scan'} onClick={props.onScan}>Map this project</Button>}
      />
    );
  }
  return (
    <div className="flex flex-col gap-10 pb-8">
      {view.checking.active && <CheckingCard checking={view.checking} />}
      {props.reviewError !== null && <ReviewErrorCard error={props.reviewError} onRetry={props.onUpdate} />}
      <div id="arch-fixes" className="flex scroll-mt-4 flex-col gap-4">
        <HealthStrip view={view} />
        <CoverageNotice view={view} />
        <WorthFixingList projectId={projectId} findings={view.findings} busyAction={busyAction !== null} onKeepAsIs={props.onKeepAsIs} />
      </div>
      <SystemBlueprint view={view} selectedRoleId={props.selectedPartId} onSelectRole={(part) => navigate(projectHref(projectId, 'architecture', { part }))} />
      <PatternsGrid projectId={projectId} patterns={view.patterns ?? []} />
    </div>
  );
}

function useSectionTracking(sections: readonly Section[] | null) {
  const [activeSection, setActiveSection] = useState<SectionId>('fixes');
  const scrollingRef = useRef(false);
  const count = sections?.length ?? 0;
  const onJump = useCallback((id: SectionId) => {
    setActiveSection(id);
    scrollingRef.current = true;
    const target = document.getElementById(anchorId(id));
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    globalThis.setTimeout(() => { scrollingRef.current = false; }, 400);
  }, []);
  useEffect(() => {
    if (count === 0 || typeof IntersectionObserver === 'undefined') return;
    const nodes = SECTIONS.map((s) => document.getElementById(anchorId(s.id))).filter((el): el is HTMLElement => el !== null);
    if (nodes.length === 0) return;
    const observer = new IntersectionObserver((entries) => {
      if (scrollingRef.current) return;
      const topId = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]?.target.id.replace(/^arch-/, '') as SectionId | undefined;
      if (topId !== undefined && SECTIONS.some((s) => s.id === topId)) setActiveSection(topId);
    }, { rootMargin: '-15% 0px -65% 0px', threshold: 0 });
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [count]);
  return { activeSection, onJump };
}

function ArchitectureNotices({ projectId, failure, retryPoll, lead, onRetryLead }: {
  readonly projectId: string; readonly failure: { readonly message: string; readonly retry: (() => void) | undefined } | null;
  readonly retryPoll: (() => void) | null;
  readonly lead: LeadState; readonly onRetryLead: ((text: string) => void) | undefined;
}) {
  return (
    <>
      {retryPoll && <FailureNotice message="Couldn't follow the update's progress." onRetry={retryPoll} />}
      {failure && <FailureNotice message={failure.message} onRetry={failure.retry} />}
      {lead.phase === 'failed' && <FailureNotice message="Couldn't send that to Lead." onRetry={onRetryLead && (() => onRetryLead(lead.text))} />}
      {lead.phase === 'sent' && <p role="status" className="m-0 text-xs text-muted-foreground">Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a></p>}
    </>
  );
}

/** A capped map can leave a just-kept finding out of its reply; it is listed again so its Undo stays. */
function withKept(view: ArchitectureView, kept: readonly ArchitectureFinding[]): ArchitectureView {
  if (!view.truncated) return view;
  const listed = new Set(view.findings.map((finding) => finding.key));
  const omitted = kept.filter((finding) => !listed.has(finding.key));
  return omitted.length === 0 ? view : { ...view, findings: [...view.findings, ...omitted] };
}

/** What was kept belongs to one scan and one review: a newer one of either lists the findings afresh. */
const resultOf = (view: ArchitectureView): string => `${view.scannedAt}:${view.review?.reviewedAt}`;

/** `Keep as-is` and its Undo, with the view that lists what was kept on this visit. */
function useKeepAsIs(loaded: Loaded, runAct: (payload: SingleAction, onDone: (view: ArchitectureView) => void) => void) {
  const [kept, setKept] = useState<{ readonly result: string; readonly findings: readonly ArchitectureFinding[] }>({ result: '', findings: [] });
  const shown: Loaded = loaded.status === 'ready'
    ? { status: 'ready', view: withKept(loaded.view, kept.result === resultOf(loaded.view) ? kept.findings : []) }
    : loaded;
  const handleKeepAsIs = useCallback((finding: ArchitectureFinding) => {
    const keptAsIs = !finding.keptAsIs;
    runAct({ op: 'keepAsIs', findingKey: finding.key, keptAsIs, note: finding.note ?? null }, (view) => setKept((earlier) => {
      const result = resultOf(view);
      const others = (earlier.result === result ? earlier.findings : []).filter((each) => each.key !== finding.key);
      return { result, findings: keptAsIs ? [...others, { ...finding, keptAsIs }] : others };
    }));
  }, [runAct]);
  return { shown, activeView: shown.status === 'ready' ? shown.view : null, handleKeepAsIs };
}

const reviewErrorOf = (view: ArchitectureView | null, busy: boolean): string | null =>
  busy ? null : (view?.checking.error ?? null);

function useArchitectureData(projectId: string) {
  const socket = useTransport();
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [updating, setUpdating] = useState<Updating | null>(null);
  const [pollLost, setPollLost] = useState(false);
  const [actionError, setActionError] = useState<ActionFailure | null>(null);
  const [lead, setLead] = useState<LeadState>({ phase: 'idle' });
  const [reconciling, setReconciling] = useState(false);
  const unsettled = useRef<Unsettled | null>(null);
  const requestSeq = useRef(0);
  const cancelRequested = useRef(false);
  const reviewObserved = useRef(false);

  const accept = useCallback((view: ArchitectureView) => {
    // Any answer carries the review's status, so it settles one whose own reply never came.
    const pending = unsettled.current;
    unsettled.current = null;
    setReconciling(false);
    if (view.checking.active) {
      reviewObserved.current = true;
      setActionError((failure) => failure?.review ? null : failure);
    } else if (pending && !cancelRequested.current && (view.review?.reviewedAt ?? null) === pending.reviewedAt) {
      setActionError((failure) => failure ?? pending.failure);
    }
    setLoaded({ status: 'ready', view });
    setPollLost(false);
  }, []);

  /** Reads the view and says whether an answer came; one overtaken by a newer read or action is not shown. */
  const loadView = useCallback(async (silent = false): Promise<boolean> => {
    const seq = ++requestSeq.current;
    if (!silent) setLoaded({ status: 'loading' });
    try {
      const view = await socket.call('architecture.get', {}, projectId);
      if (seq === requestSeq.current) accept(view);
      return true;
    } catch {
      if (seq === requestSeq.current && !silent) setLoaded({ status: 'failed' });
      return false;
    }
  }, [socket, projectId, accept]);

  useEffect(() => { void loadView(); }, [loadView]);

  const isChecking = loaded.status === 'ready' && loaded.view.checking.active;
  // The AI review's progress only shows in reads made while it runs.
  const following = isChecking || updating === 'analyze' || reconciling;
  const polling = following && !pollLost;

  // The next read is booked once the last one settles, so a slow engine is never asked twice at once and its answer always counts.
  useEffect(() => {
    if (!polling) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    let failures = 0;
    const book = () => { timer = globalThis.setTimeout(() => void poll(), POLL_MS * 2 ** failures); };
    const poll = async () => {
      failures = (await loadView(true)) ? 0 : failures + 1;
      if (stopped) return;
      if (failures < MAX_POLL_FAILURES) book();
      else setPollLost(true);
    };
    book();
    return () => { stopped = true; globalThis.clearTimeout(timer); };
  }, [polling, loadView]);

  const act = useCallback(async (payload: ArchitectureAction) => {
    const view = await socket.call('architecture.act', payload, projectId);
    // An action's answer is newer than any read still in flight.
    requestSeq.current += 1;
    accept(view);
    return view;
  }, [socket, projectId, accept]);

  const runAct = useCallback(function run(payload: SingleAction, onDone?: (view: ArchitectureView) => void) {
    setBusyAction(busyNameOf(payload.op));
    setActionError(null);
    act(payload)
      .then((view) => onDone?.(view))
      .catch(() => setActionError({ message: ACTION_ERRORS[payload.op], review: false, retry: () => run(payload, onDone) }))
      .finally(() => setBusyAction(null));
  }, [act]);

  const updateMap = useCallback(async function update() {
    cancelRequested.current = false;
    reviewObserved.current = false;
    setActionError(null);
    let phase: Updating = 'scan';
    let reviewedAt: number | null = null;
    setUpdating(phase);
    try {
      const scanned = await act({ op: 'scan' });
      reviewedAt = scanned.review?.reviewedAt ?? null;
      if (cancelRequested.current) return;
      phase = 'analyze';
      setUpdating(phase);
      await act({ op: 'analyze' });
    } catch (error) {
      const review = phase === 'analyze';
      // Once the engine has reported progress, its status determines the outcome even if the action reply is lost.
      if (review && reviewObserved.current) return;
      const message = review ? reviewErrorCopy(error instanceof Error ? error.message : '') : ACTION_ERRORS.scan;
      const failure: ActionFailure = { message, review, retry: () => void update() };
      // The engine may be running a review it never reported: stay active until a status read says.
      if (review) {
        unsettled.current = { failure, reviewedAt };
        setReconciling(true);
      } else setActionError((earlier) => earlier ?? failure);
      void loadView(true);
    } finally {
      setUpdating(null);
    }
  }, [act, loadView]);

  const cancel = useCallback(() => {
    cancelRequested.current = true;
    runAct({ op: 'cancel' });
  }, [runAct]);

  const askLead = useCallback((text: string) => {
    if (lead.phase === 'sending') return;
    setLead({ phase: 'sending' });
    socket.call('chat.open', { kind: 'lead' }, projectId)
      .then(({ sessionId }) => socket.call('chat.send', { kind: 'message', sessionId, text }, projectId))
      .then(() => setLead({ phase: 'sent' }))
      .catch(() => setLead({ phase: 'failed', text }));
  }, [socket, projectId, lead.phase]);

  const { shown, activeView, handleKeepAsIs } = useKeepAsIs(loaded, runAct);

  const active = updating !== null || reconciling || isChecking;
  const reviewError = reviewErrorOf(activeView, active || busyAction !== null);

  const retryPoll = following && pollLost ? () => setPollLost(false) : null;

  return { loaded: shown, activeView, active, reviewError, retryPoll, busyAction, actionError, lead, loadView, runAct, updateMap, cancel, askLead, handleKeepAsIs };
}

/** On the overview a failed AI review has its own card. */
function failureOf(data: ReturnType<typeof useArchitectureData>, hasReviewCard: boolean) {
  const { actionError, activeView, reviewError } = data;
  if (actionError && !(actionError.review && hasReviewCard)) return { message: actionError.message, retry: activeView ? actionError.retry : undefined };
  if (!actionError && reviewError !== null && activeView && !activeView.hasSnapshot) return { message: reviewErrorCopy(reviewError), retry: () => void data.updateMap() };
  return null;
}

/** The overview's jump-nav entries, or none while it shows no map. */
function sectionsOf(view: ArchitectureView | null): readonly Section[] | null {
  if (!view?.enabled || !view.hasSnapshot) return null;
  return SECTIONS.filter((s) => s.id !== 'patterns' || (view.patterns ?? []).length > 0);
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const partParam = useLocation().params.get('part');
  const data = useArchitectureData(projectId);
  const { activeView } = data;
  const drilledTarget = resolveDrillTarget(activeView, partParam);
  const sections = drilledTarget ? null : sectionsOf(activeView);
  const { activeSection, onJump } = useSectionTracking(sections);

  const notices = (
    <ArchitectureNotices
      projectId={projectId} failure={failureOf(data, sections !== null && data.reviewError !== null)} retryPoll={data.retryPoll} lead={data.lead}
      onRetryLead={data.loaded.status === 'failed' ? undefined : data.askLead}
    />
  );

  if (phone && activeView && drilledTarget) {
    return <ArchitecturePartDrill projectId={projectId} view={activeView} target={drilledTarget} phone notices={notices} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />;
  }

  return (
    <>
      <ArchitectureHeader
        phone={phone} view={activeView} active={data.active} busyAction={data.busyAction}
        sections={sections} activeSection={activeSection} onJump={onJump}
        onUpdate={() => void data.updateMap()} onCancel={data.cancel}
      />
      <Page gap={6}>
        {notices}
        {activeView && drilledTarget ? (
          <ArchitecturePartDrill projectId={projectId} view={activeView} target={drilledTarget} phone={false} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />
        ) : (
          <ArchitectureBody
            projectId={projectId} loaded={data.loaded} selectedPartId={partParam}
            busyAction={data.busyAction} reviewError={data.reviewError}
            onRetryLoad={() => void data.loadView()} onEnable={() => data.runAct({ op: 'setEnabled', enabled: true })}
            onScan={() => data.runAct({ op: 'scan' })} onUpdate={() => void data.updateMap()}
            onAskLead={data.askLead} onKeepAsIs={data.handleKeepAsIs}
          />
        )}
      </Page>
    </>
  );
}
