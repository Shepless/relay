import type { RpcInput } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CheckingCard, CheckingModel, isPartialAudit, ReviewedModel, reviewErrorCopy, StaleReviewBanner, UpdateFailedCard } from '../components/architecture/MapStatus';
import { IssuesTab } from '../components/architecture/IssuesTab';
import { PartDetailsPanel } from '../components/architecture/PartDetailsPanel';
import { PatternsTab } from '../components/architecture/PatternsTab';
import { resolveMapData } from '../components/architecture/system-map-layout';
import { SystemMapCanvas } from '../components/architecture/SystemMapCanvas';
import { hasStaleFlags, openAreaCounts, type ArchitectureFinding, type ArchitectureView } from '../components/architecture/tone';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Icon, Spinner } from '../components/relay/Icon';
import { Menu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { PageHeader } from '../components/relay/Shell';
import { MobileTabBar, Tabs, TabViewport } from '../components/relay/Tabs';
import { CanvasPage, Page } from '../components/relay/Templates';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { useTransport } from '../transport/react';
import { ExitPresence } from '../ui/presence';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: ArchitectureView }
  | { readonly status: 'failed' };
type ArchitectureAction = RpcInput<'architecture.act'>;
type SingleAction = Extract<ArchitectureAction, { readonly op: 'scan' | 'cancel' | 'keepAsIs' | 'setEnabled' }>;
type BusyAction = 'scan' | 'keep' | 'enable' | 'cancel';
type Depth = NonNullable<Extract<ArchitectureAction, { readonly op: 'analyze' }>['depth']>;
/** The two halves of `Update`: the free scan, then the AI review. */
type Updating = 'scan' | 'analyze';
/** `update` failures are shown over the last good map; `review` ones are settled by the next status read. */
type ActionFailure = { readonly message: string; readonly update: boolean; readonly review: boolean; readonly retry: () => void };
/** An AI review whose reply was lost or refused before its outcome was known. */
type Unsettled = { readonly failure: ActionFailure; readonly reviewedAt: number | null };
type LeadState = { readonly phase: 'idle' | 'sending' | 'sent' } | { readonly phase: 'failed'; readonly text: string };

const POLL_MS = 1_500;
/** Failed progress reads in a row, each waiting twice as long as the last, before the page stops and offers a retry. */
const MAX_POLL_FAILURES = 5;
const TAB_ORDER = ['map', 'patterns', 'issues'] as const;
type ArchitectureTab = (typeof TAB_ORDER)[number];
const busyNameOf = (op: SingleAction['op']): BusyAction => (op === 'keepAsIs' ? 'keep' : op === 'setEnabled' ? 'enable' : op);
const ACTION_ERRORS: Readonly<Record<SingleAction['op'], string>> = {
  scan: "Couldn't update the map.",
  cancel: "Couldn't cancel the update.",
  keepAsIs: "Couldn't save that choice.",
  setEnabled: "Couldn't turn on the architecture map.",
};

/** Architecture (`#/p/<id>/architecture`): the system map, the patterns spotted in the code and the issues worth fixing. */
export function Architecture({ projectId }: { readonly projectId: string }) {
  return <ProjectArchitecture key={projectId} projectId={projectId} />;
}

function ArchitectureLoading() {
  return (
    <div aria-busy="true" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 p-4">
      <span role="status" className="sr-only">Loading architecture map…</span>
      <Skeleton className="h-16 w-72" />
      <Skeleton className="h-28 w-72" />
      <div className="flex gap-3"><Skeleton className="h-14 w-36" /><Skeleton className="h-14 w-36" /></div>
    </div>
  );
}

/** How much of the code the last AI review opened, and all reviews together; nothing for reviews from before this was recorded. */
function coverageOf({ review, fileCount }: ArchitectureView): string | null {
  if (!review || review.filesRead === undefined) return null;
  const latest = `${review.depth === 'deep' ? 'Deep audit' : 'Fast'} · ${review.filesRead}/${fileCount} files read`;
  const total = review.filesAudited ?? 0;
  return total > review.filesRead ? `${latest} · ${total} in all` : latest;
}

/** When the map was last refreshed. The count is of files the next review covers, not files changed: when the reviewed
 *  commit is gone, the engine lists every file. */
function freshnessOf(view: ArchitectureView, scannedAt: number): string {
  const facts = [`Updated ${ago(scannedAt)}`];
  const toReview = view.review ? view.changedFilesSinceReview : 0;
  if (toReview > 0) facts.push(`${toReview} ${toReview === 1 ? 'file' : 'files'} to review`);
  return facts.join(' · ');
}

/** Design issues leave Health % alone, so their open count stands beside it, except on a phone, where it would clip the title. */
function healthOf(view: ArchitectureView, phone: boolean): string {
  const { structure } = openAreaCounts(view);
  const health = `${view.healthPct}% healthy`;
  return phone || structure === 0 ? health : `${health} · ${structure} structure ${structure === 1 ? 'issue' : 'issues'}`;
}

const mappedOf = (view: ArchitectureView | null): ArchitectureView | null => (view?.enabled && view.hasSnapshot ? view : null);

function tabItems(phone: boolean, openCount: number) {
  return [
    { value: 'map', label: phone ? 'Map' : 'System Map' },
    { value: 'patterns', label: phone ? 'Patterns' : 'Design & Patterns' },
    { value: 'issues', label: 'Issues', count: openCount },
  ];
}

/** The running update: its mode, and the model once the engine reports which one the review is on. */
function activeMeta(checking: ArchitectureView['checking'], phone: boolean): ReactNode {
  const named = checking.active && Boolean(checking.model);
  const updating = named && phone ? 'Updating' : 'Updating map & patterns…';
  return (
    <>
      <Spinner size={14} className="shrink-0 text-primary" />
      <span className={named ? 'shrink-0 text-foreground' : 'truncate text-foreground'}>{checking.active && checking.depth === 'deep' ? 'Deep audit' : updating}</span>
      {named && <><span aria-hidden>·</span><CheckingModel checking={checking} compact={phone} /></>}
    </>
  );
}

function headerMeta(mapped: ArchitectureView | null, active: boolean, phone: boolean): ReactNode {
  if (active && mapped) return activeMeta(mapped.checking, phone);
  if (!mapped || mapped.scannedAt === null) return undefined;
  // A phone header has room for the health alone; the review's coverage and age would only be cut off after it.
  const rest = phone ? [] : [coverageOf(mapped), freshnessOf(mapped, mapped.scannedAt)];
  const facts = [healthOf(mapped, phone), ...rest].filter(Boolean).join(' · ');
  const model = phone ? null : mapped.review?.model;
  return (
    <>
      {model && <><ReviewedModel stored={model} /><span aria-hidden>·</span></>}
      <span className="truncate tabular-nums">{facts}</span>
    </>
  );
}

const DEEP_AUDIT_LABEL = (
  <span className="flex flex-col">
    <span>Deep audit</span>
    <span className="text-xs text-muted-foreground">Reads each major part in turn. Takes longer and uses more AI.</span>
  </span>
);

function HeaderButton({ phone, active, disabled, cancelling, onUpdate, onCancel }: {
  readonly phone: boolean; readonly active: boolean; readonly disabled: boolean; readonly cancelling: boolean;
  readonly onUpdate: (depth: Depth) => void; readonly onCancel: () => void;
}) {
  if (active) return <Button size="sm" loading={cancelling} onClick={onCancel}>Cancel</Button>;
  return (
    <ButtonGroup className="flex-nowrap gap-1">
      {phone
        ? <IconButton icon="refresh-cw" label="Update" disabled={disabled} onClick={() => onUpdate('fast')} />
        : <Button size="sm" icon="refresh-cw" disabled={disabled} onClick={() => onUpdate('fast')}>Update</Button>}
      <Menu
        items={[{ id: 'deep', label: DEEP_AUDIT_LABEL, icon: 'search', onSelect: () => onUpdate('deep') }]}
        trigger={<IconButton icon="chevron-down" label="Update options" size="sm" disabled={disabled} />}
      />
    </ButtonGroup>
  );
}

/** A thin bar under the header while the map updates; the tabs beneath stay usable. */
function UpdateProgress({ checking }: { readonly checking: ArchitectureView['checking'] }) {
  // The scan reports no progress of its own, so it shows a short stub until the review does.
  const pct = checking.progressPct ?? (checking.total > 0 ? Math.round((checking.done / checking.total) * 100) : 10);
  return (
    <div role="progressbar" aria-label="Update progress" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} className="h-0.5 shrink-0 bg-track">
      <i className="block h-full bg-primary transition-[width] duration-200" style={{ width: `${Math.min(100, pct)}%` }} />
    </div>
  );
}

const FailureNotice = ({ message, onRetry }: { readonly message: string; readonly onRetry: (() => void) | undefined }) => (
  <div role="alert" className="flex items-center gap-2 rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
    <Icon name="triangle-alert" size={14} />
    <span className="min-w-0 flex-1 wrap-anywhere">{message}</span>
    {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>Try again</Button>}
  </div>
);

/** What stands in for the workspace until there is a map. */
function ArchitectureStart({ projectId, loaded, busyAction, onRetryLoad, onEnable, onScan, onAskLead }: {
  readonly projectId: string; readonly loaded: Loaded; readonly busyAction: BusyAction | null;
  readonly onRetryLoad: () => void; readonly onEnable: () => void; readonly onScan: () => void; readonly onAskLead: (text: string) => void;
}) {
  if (loaded.status === 'loading') return <ArchitectureLoading />;
  if (loaded.status === 'failed') {
    return (
      <EmptyState
        tone="error" icon="triangle-alert" title="Couldn't read the code" description="Relay couldn't load the map for this project. Try again, or ask Lead to look into it."
        action={<ButtonGroup><Button icon="refresh-cw" onClick={onRetryLoad}>Try again</Button><Button variant="ghost" onClick={() => onAskLead('The Architecture page failed to load. Please inspect why.')}>Ask Lead</Button></ButtonGroup>}
      />
    );
  }
  const { view } = loaded;
  if (!view.enabled) {
    return (
      <EmptyState
        icon="network" title="Architecture map is off"
        description="Turn it on to see your project's parts, the patterns in its code and the spots worth fixing."
        action={<ButtonGroup><Button variant="primary" icon="network" loading={busyAction === 'enable'} onClick={onEnable}>Enable architecture map</Button><Button variant="ghost" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'general' }))}>Open settings</Button></ButtonGroup>}
      />
    );
  }
  if (view.checking.active) return <CheckingCard checking={view.checking} />;
  return (
    <EmptyState
      icon="network" title="No map yet" description="Relay reads the code and draws its parts, patterns and issues. Nothing in the project changes."
      action={<Button variant="primary" loading={busyAction === 'scan'} onClick={onScan}>Map this codebase</Button>}
    />
  );
}

/** A row to scroll to once the tab holding it is drawn. */
type Focus = { readonly attribute: 'findingKey' | 'patternId'; readonly value: string };

function useScrollTo(focus: Focus | null, tab: ArchitectureTab) {
  useEffect(() => {
    if (!focus) return;
    const name = focus.attribute === 'findingKey' ? 'data-finding-key' : 'data-pattern-id';
    const row = Array.from(document.querySelectorAll<HTMLElement>(`[${name}]`)).find((each) => each.dataset[focus.attribute] === focus.value);
    row?.scrollIntoView?.({ block: 'center' });
    // Only a pattern card takes focus itself; a finding row is opened instead.
    row?.focus({ preventScroll: true });
  }, [focus, tab]);
}

/** The tab and part the URL names, and the ways to change them. */
function useWorkspaceLocation(projectId: string) {
  const { params } = useLocation();
  const raw = params.get('tab');
  const tab: ArchitectureTab = TAB_ORDER.find((each) => each === raw) ?? 'map';
  const part = params.get('part');
  const [focus, setFocus] = useState<Focus | null>(null);
  useScrollTo(focus, tab);
  // The default tab stays out of the URL, so the page the sidebar opens and the one a closed part returns to are one entry.
  const href = (next: ArchitectureTab, nextPart: string | null) => projectHref(projectId, 'architecture', { ...(next === 'map' ? {} : { tab: next }), ...(nextPart ? { part: nextPart } : {}) });
  return {
    tab, part, focus,
    openTab: (next: string, to: Focus | null = null) => {
      setFocus(to);
      navigate(href(TAB_ORDER.find((each) => each === next) ?? 'map', part), { replace: true });
    },
    selectPart: (id: string | null) => navigate(href('map', id)),
  };
}

type Workspace = ReturnType<typeof useWorkspaceLocation>;

/** The part `?part=` names, by its own id or the scanned folder's. */
function roleNamed({ roles }: ReturnType<typeof resolveMapData>, id: string | null) {
  if (id === null) return null;
  return roles.find((each) => each.id === id) ?? roles.find((each) => each.partId === id) ?? null;
}

function MapTab({ projectId, view, location, notices }: { readonly projectId: string; readonly view: ArchitectureView; readonly location: Workspace; readonly notices: ReactNode }) {
  const data = useMemo(() => resolveMapData(view), [view]);
  const role = roleNamed(data, location.part);
  const phone = useMediaQuery(BELOW_MD);
  const details = (shown: NonNullable<typeof role>) => (
    <PartDetailsPanel
      projectId={projectId} view={view} data={data} role={shown} onSelectPart={location.selectPart} onClose={() => location.selectPart(null)}
      onOpenPattern={(id) => location.openTab('patterns', { attribute: 'patternId', value: id })}
      onInspect={(key) => location.openTab('issues', { attribute: 'findingKey', value: key })}
    />
  );
  return (
    <CanvasPage toolbar={notices}>
      <div className="relative flex h-full min-h-0 flex-col md:flex-row">
        <SystemMapCanvas data={data} selectedId={role?.id ?? null} onSelect={location.selectPart} />
        {phone ? <ExitPresence value={role}>{details}</ExitPresence> : role && details(role)}
      </div>
    </CanvasPage>
  );
}

function WorkspaceTab(props: {
  readonly projectId: string; readonly view: ArchitectureView; readonly location: Workspace; readonly notices: ReactNode;
  readonly busyAction: boolean; readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const { projectId, view, location, notices } = props;
  if (location.tab === 'map') return <MapTab projectId={projectId} view={view} location={location} notices={notices} />;
  const focused = (attribute: Focus['attribute']) => (location.focus?.attribute === attribute ? location.focus.value : null);
  return (
    <Page>
      {notices}
      {location.tab === 'issues' ? (
        <IssuesTab
          projectId={projectId} view={view} busyAction={props.busyAction} onKeepAsIs={props.onKeepAsIs}
          initialExpandedKey={focused('findingKey')}
        />
      ) : (
        <PatternsTab
          projectId={projectId} patterns={view.patterns ?? []} changedPaths={view.review ? view.changedPathsSinceReview : []}
          highlightedId={focused('patternId')}
        />
      )}
    </Page>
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
  /** A retry repeats the depth that was asked for. */
  const lastDepth = useRef<Depth>('fast');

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
    // A review seen running or failed, perhaps before a reload, is the one a Retry repeats.
    const { active, error, depth } = view.checking;
    if (depth && (active || error)) lastDepth.current = depth;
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
      .catch(() => setActionError({ message: ACTION_ERRORS[payload.op], update: payload.op === 'scan', review: false, retry: () => run(payload, onDone) }))
      .finally(() => setBusyAction(null));
  }, [act]);

  const updateMap = useCallback(async function update(depth: Depth = lastDepth.current) {
    lastDepth.current = depth;
    cancelRequested.current = false;
    reviewObserved.current = false;
    setActionError(null);
    let phase: Updating = 'scan';
    let reviewedAt: number | null = null;
    setUpdating(phase);
    try {
      const scanned = await act({ op: 'scan' });
      // The scan's answer still names the last review's depth.
      lastDepth.current = depth;
      reviewedAt = scanned.review?.reviewedAt ?? null;
      if (cancelRequested.current) return;
      phase = 'analyze';
      setUpdating(phase);
      await act(depth === 'deep' ? { op: 'analyze', depth } : { op: 'analyze' });
    } catch (error) {
      const review = phase === 'analyze';
      // Once the engine has reported progress, its status determines the outcome even if the action reply is lost.
      if (review && reviewObserved.current) return;
      const message = review ? reviewErrorCopy(error instanceof Error ? error.message : '') : ACTION_ERRORS.scan;
      const failure: ActionFailure = { message, update: true, review, retry: () => void update() };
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

/** Failures other than an update's, which has its own card over the map. */
function failureOf(data: ReturnType<typeof useArchitectureData>, mapped: boolean) {
  const { actionError, activeView, reviewError } = data;
  if (actionError) return actionError.update && mapped ? null : { message: actionError.message, retry: activeView ? actionError.retry : undefined };
  if (reviewError !== null && activeView && !mapped) return { message: reviewErrorCopy(reviewError), retry: () => void data.updateMap() };
  return null;
}

/** Why the last update of a map that is still shown failed, or null. */
function updateFailureOf({ actionError, reviewError, active }: ReturnType<typeof useArchitectureData>): { readonly cause: string; readonly partial: boolean } | null {
  if (active) return null;
  if (actionError?.update) return { cause: actionError.message, partial: false };
  return reviewError === null ? null : { cause: reviewErrorCopy(reviewError), partial: isPartialAudit(reviewError) };
}

/** Whether a shown map with no failed or running update has flagged items worth re-checking. */
function isStale(data: ReturnType<typeof useArchitectureData>, mapped: boolean): boolean {
  return mapped && !data.active && updateFailureOf(data) === null && data.activeView !== null && hasStaleFlags(data.activeView);
}

function noticesOf(projectId: string, data: ReturnType<typeof useArchitectureData>, mapped: boolean): ReactNode {
  const failure = failureOf(data, mapped);
  const updateFailure = mapped ? updateFailureOf(data) : null;
  const { retryPoll, lead } = data;
  const quiet = lead.phase === 'idle' || lead.phase === 'sending';
  const stale = isStale(data, mapped);
  if (![failure, updateFailure, retryPoll, stale].some(Boolean) && quiet) return null;
  return (
    <div className="flex shrink-0 flex-col gap-2 has-[+*]:px-4 has-[+*]:pt-3">
      {updateFailure !== null && <UpdateFailedCard {...updateFailure} onRetry={() => void data.updateMap()} />}
      {stale && <StaleReviewBanner onRecheck={() => void data.updateMap('fast')} />}
      {retryPoll && <FailureNotice message="Couldn't follow the update's progress." onRetry={retryPoll} />}
      {failure && <FailureNotice message={failure.message} onRetry={failure.retry} />}
      {lead.phase === 'failed' && <FailureNotice message="Couldn't send that to Lead." onRetry={data.loaded.status === 'failed' ? undefined : () => data.askLead(lead.text)} />}
      {lead.phase === 'sent' && <p role="status" className="m-0 text-xs text-muted-foreground">Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a></p>}
    </div>
  );
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const location = useWorkspaceLocation(projectId);
  const data = useArchitectureData(projectId);
  const mapped = mappedOf(data.activeView);
  const tabs = mapped && <Tabs items={tabItems(phone, openAreaCounts(mapped).all)} value={location.tab} onValueChange={(tab) => location.openTab(tab)} variant={phone ? 'touch' : 'bar'} />;
  const notices = noticesOf(projectId, data, mapped !== null);
  return (
    <>
      <PageHeader
        title="Architecture" tabs={phone ? undefined : tabs} meta={headerMeta(mapped, data.active, phone)}
        actions={(
          <HeaderButton
            phone={phone} active={data.active} disabled={mapped === null || data.busyAction !== null} cancelling={data.busyAction === 'cancel'}
            onUpdate={(depth) => void data.updateMap(depth)} onCancel={data.cancel}
          />
        )}
      />
      {phone && tabs && <MobileTabBar>{tabs}</MobileTabBar>}
      {mapped && data.active && <UpdateProgress checking={mapped.checking} />}
      {mapped ? (
        <TabViewport order={TAB_ORDER} value={location.tab} className="flex min-h-0 flex-1 flex-col">
          <WorkspaceTab projectId={projectId} view={mapped} location={location} notices={notices} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />
        </TabViewport>
      ) : (
        <Page>
          {notices}
          <ArchitectureStart
            projectId={projectId} loaded={data.loaded} busyAction={data.busyAction}
            onRetryLoad={() => void data.loadView()} onEnable={() => data.runAct({ op: 'setEnabled', enabled: true })}
            onScan={() => data.runAct({ op: 'scan' })} onAskLead={data.askLead}
          />
        </Page>
      )}
    </>
  );
}
