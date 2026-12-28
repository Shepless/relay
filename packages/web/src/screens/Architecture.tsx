import { rawTextOf } from '../transport/error';
import type { RpcInput } from '@relay-v3/contract';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArchitectureBar } from '../components/architecture/ArchitectureBar';
import { ArchitectureNoticesButton, NoticeList, type ArchitectureNotice } from '../components/architecture/ArchitectureNotices';
import { DeepAuditPlan, useDeepPlan, type DeepPlanState } from '../components/architecture/DeepAuditPlan';
import { CheckingCard, isPartialAudit, reviewErrorCopy, UpdateProgress } from '../components/architecture/MapStatus';
import { IssuesTab } from '../components/architecture/IssuesTab';
import { PartDetailsPanel } from '../components/architecture/PartDetailsPanel';
import type { OpenFile } from '../components/architecture/PathLink';
import { PatternsTab } from '../components/architecture/PatternsTab';
import { resolveMapData } from '../components/architecture/system-map-data';
import { SystemMapCanvas } from '../components/architecture/SystemMapCanvas';
import { hasStaleFlags, openAreaCounts, type ArchitectureFinding, type ArchitectureView } from '../components/architecture/tone';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Menu } from '../components/relay/Menu';
import { EmptyState } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Tabs, TabViewport } from '../components/relay/Tabs';
import { CanvasPage, Page } from '../components/relay/Templates';
import { SourceWorkspace } from '../components/code/SourceWorkspace';
import { navigate, openSettings, projectHref, useLocation } from '../layouts/nav';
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

/** Code (`#/p/<id>/architecture`): the architecture map with its patterns and issues, and the source files behind it. */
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

const mappedOf = (view: ArchitectureView | null): ArchitectureView | null => (view?.enabled && view.hasSnapshot ? view : null);

function tabItems(phone: boolean, openCount: number) {
  return [
    { value: 'map', label: phone ? 'Map' : 'System Map' },
    { value: 'patterns', label: phone ? 'Patterns' : 'Design & Patterns' },
    { value: 'issues', label: 'Issues', count: openCount },
  ];
}

const menuLabel = (title: string, hint: string) => (
  <span className="flex flex-col">
    <span>{title}</span>
    <span className="text-xs text-muted-foreground">{hint}</span>
  </span>
);
const FAST_LABEL = menuLabel('Fast update', 'Checks only what changed.');
const DEEP_AUDIT_LABEL = menuLabel('Deep audit', 'Reads every source file. Takes longer and uses more AI.');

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
        items={[
          { id: 'fast', label: FAST_LABEL, icon: 'refresh-cw', onSelect: () => onUpdate('fast') },
          { id: 'deep', label: DEEP_AUDIT_LABEL, icon: 'search', onSelect: () => onUpdate('deep') },
          'separator',
          { id: 'models', label: <span className="text-muted-foreground">Change audit models…</span>, onSelect: () => openSettings('general', 'lead') },
        ]}
        trigger={<IconButton icon="chevron-down" label="Update options" size="sm" disabled={disabled} />}
      />
    </ButtonGroup>
  );
}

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

/** The mode, tab, part and file the URL names, and the ways to change them. */
function useWorkspaceLocation(projectId: string) {
  const { params } = useLocation();
  const raw = params.get('tab');
  const tab: ArchitectureTab = TAB_ORDER.find((each) => each === raw) ?? 'map';
  const part = params.get('part');
  const asked = params.get('mode');
  // An Architecture-only link (a part or a tab) opens Architecture without saying so.
  const deepLink = part !== null || raw !== null;
  const line = Number(params.get('line'));
  const [focus, setFocus] = useState<Focus | null>(null);
  useScrollTo(focus, tab);
  // The default tab stays out of the URL, so the page the sidebar opens and the one a closed part returns to are one entry.
  const tabParam = (next: ArchitectureTab) => (next === 'map' ? undefined : next);
  const href = (next: ArchitectureTab, nextPart: string | null) => projectHref(projectId, 'architecture', { mode: 'architecture', tab: tabParam(next), part: nextPart ?? undefined });
  return {
    asked, deepLink, tab, part, focus,
    file: params.get('file') ?? undefined,
    line: Number.isInteger(line) && line > 0 ? line : undefined,
    openTab: (next: string, to: Focus | null = null) => {
      setFocus(to);
      navigate(href(TAB_ORDER.find((each) => each === next) ?? 'map', part), { replace: true });
    },
    selectPart: (id: string | null) => navigate(href('map', id)),
    /** Source is the default, so it drops the mode and the Architecture-only tab, which would otherwise reopen Architecture. */
    openMode: (mode: string) => navigate(
      mode === 'source' ? projectHref(projectId, 'architecture') : projectHref(projectId, 'architecture', { mode: 'architecture', tab: tabParam(tab) }),
      { replace: true },
    ),
    openFile: ((path, atLine) => navigate(projectHref(projectId, 'architecture', {
      mode: 'source', tab: tabParam(tab), file: path, line: atLine === undefined ? undefined : String(atLine),
    }))) satisfies OpenFile,
  };
}

type Workspace = ReturnType<typeof useWorkspaceLocation>;

/** The part `?part=` names, by its own id or the scanned folder's. */
function roleNamed({ roles }: ReturnType<typeof resolveMapData>, id: string | null) {
  if (id === null) return null;
  return roles.find((each) => each.id === id) ?? roles.find((each) => each.partId === id) ?? null;
}

function MapTab({ projectId, view, location }: { readonly projectId: string; readonly view: ArchitectureView; readonly location: Workspace }) {
  const data = useMemo(() => resolveMapData(view), [view]);
  const role = roleNamed(data, location.part);
  const phone = useMediaQuery(BELOW_MD);
  const details = (shown: NonNullable<typeof role>) => (
    <PartDetailsPanel
      projectId={projectId} view={view} data={data} role={shown} onSelectPart={location.selectPart} onClose={() => location.selectPart(null)}
      onOpenPattern={(id) => location.openTab('patterns', { attribute: 'patternId', value: id })}
      onInspect={(key) => location.openTab('issues', { attribute: 'findingKey', value: key })} onOpenFile={location.openFile}
    />
  );
  return (
    <CanvasPage>
      <div className="relative flex h-full min-h-0 flex-col md:flex-row">
        <SystemMapCanvas data={data} selectedId={role?.id ?? null} onSelect={location.selectPart} />
        {phone ? <ExitPresence value={role}>{details}</ExitPresence> : role && details(role)}
      </div>
    </CanvasPage>
  );
}

function WorkspaceTab(props: {
  readonly projectId: string; readonly view: ArchitectureView; readonly location: Workspace;
  readonly busyAction: boolean; readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const { projectId, view, location } = props;
  if (location.tab === 'map') return <MapTab projectId={projectId} view={view} location={location} />;
  const focused = (attribute: Focus['attribute']) => (location.focus?.attribute === attribute ? location.focus.value : null);
  return (
    <Page>
      {location.tab === 'issues' ? (
        <IssuesTab
          projectId={projectId} view={view} busyAction={props.busyAction} onKeepAsIs={props.onKeepAsIs}
          initialExpandedKey={focused('findingKey')} onOpenFile={location.openFile}
        />
      ) : (
        <PatternsTab
          projectId={projectId} patterns={view.patterns ?? []} changedPaths={view.review ? view.changedPathsSinceReview : []}
          highlightedId={focused('patternId')} onOpenFile={location.openFile}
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
  /** The review on show when a run starts, to tell a lost reply's outcome apart. */
  const shownReviewAt = useRef<number | null>(null);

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
    shownReviewAt.current = view.review?.reviewedAt ?? null;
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

  /** The free half of a Fast update: the review on show after it, or nothing once cancelled. */
  const scanFirst = useCallback(async (depth: Depth): Promise<{ readonly reviewedAt: number | null } | null> => {
    const scanned = await act({ op: 'scan' });
    // The scan's answer still names the last review's depth.
    lastDepth.current = depth;
    return cancelRequested.current ? null : { reviewedAt: scanned.review?.reviewedAt ?? null };
  }, [act]);

  const updateFailed = useCallback((error: unknown, phase: Updating, reviewedAt: number | null, retry: () => void) => {
    const review = phase === 'analyze';
    // Once the engine has reported progress, its status determines the outcome even if the action reply is lost.
    if (review && reviewObserved.current) return;
    const message = review ? reviewErrorCopy(rawTextOf(error)) : ACTION_ERRORS.scan;
    const failure: ActionFailure = { message, update: true, review, retry };
    // The engine may be running a review it never reported: stay active until a status read says.
    if (review) {
      unsettled.current = { failure, reviewedAt };
      setReconciling(true);
    } else setActionError((earlier) => earlier ?? failure);
    void loadView(true);
  }, [loadView]);

  /** A Fast update scans and then reviews; a Deep audit reviews the plan `planId` names. Answers a refused plan. */
  const run = useCallback(async (depth: Depth, planId: string | undefined, retry: () => void) => {
    lastDepth.current = depth;
    cancelRequested.current = false;
    reviewObserved.current = false;
    setActionError(null);
    let phase: Updating = planId === undefined ? 'scan' : 'analyze';
    let reviewedAt = shownReviewAt.current;
    setUpdating(phase);
    try {
      if (planId === undefined) {
        const scanned = await scanFirst(depth);
        if (!scanned) return null;
        reviewedAt = scanned.reviewedAt;
        phase = 'analyze';
        setUpdating(phase);
      }
      const view = await act(planId === undefined ? { op: 'analyze' } : { op: 'analyze', depth: 'deep', planId });
      // The engine answers with a plan only when it refused to start the audit, such as one that changed since it was shown.
      return planId === undefined ? null : view.deepPlan ?? null;
    } catch (error) {
      updateFailed(error, phase, reviewedAt, retry);
      return null;
    } finally {
      setUpdating(null);
    }
  }, [act, scanFirst, updateFailed]);

  const retryRef = useRef<() => void>(() => undefined);
  const showRefused = useRef<(plan: DeepPlanState) => void>(() => undefined);
  const startDeep = useCallback((planId: string) => {
    void run('deep', planId, () => retryRef.current()).then((plan) => {
      if (plan) showRefused.current({ status: 'shown', plan });
    });
  }, [run]);
  const { plan: deepPlan, setPlan, request: planDeep, close: closePlan } = useDeepPlan(act, startDeep);
  showRefused.current = setPlan;

  /** Every Deep audit, a retry included, is planned before anything is spent. */
  const updateMap = useCallback(function update(depth: Depth = lastDepth.current) {
    lastDepth.current = depth;
    if (depth === 'deep') {
      setActionError(null);
      planDeep();
    } else void run('fast', undefined, () => update());
  }, [run, planDeep]);
  retryRef.current = () => updateMap();

  const confirmDeep = useCallback((planId: string) => {
    closePlan();
    startDeep(planId);
  }, [closePlan, startDeep]);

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

  return { loaded: shown, activeView, active, reviewError, retryPoll, busyAction, actionError, lead, loadView, runAct, updateMap, cancel, askLead, handleKeepAsIs, deepPlan, planDeep, confirmDeep, closePlan };
}

/** Failures other than an update's, which has its own card over the map. */
function failureOf(data: ReturnType<typeof useArchitectureData>, mapped: boolean) {
  const { actionError, activeView, reviewError } = data;
  if (actionError) return actionError.update && mapped ? null : { message: actionError.message, retry: activeView ? actionError.retry : undefined };
  if (reviewError !== null && activeView && !mapped) return { message: reviewErrorCopy(reviewError), retry: () => data.updateMap() };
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

/** A failed or partly finished update over a map that is still good: what stopped it, and the two ways on. */
function updateFailedNotice({ cause, partial }: { readonly cause: string; readonly partial: boolean }, onRetry: () => void): ArchitectureNotice {
  return {
    id: 'update', tone: 'error', label: 'Update failed',
    title: partial ? 'Deep audit partly finished' : "Couldn't finish the update",
    detail: partial ? cause : `${cause} You're seeing the last good map.`,
    actions: [
      { label: 'Retry', icon: 'refresh-cw', onSelect: onRetry },
      { label: 'Use another model', quiet: true, onSelect: () => openSettings('general', 'lead') },
    ],
  };
}

/** Newer commits may have reached something flagged (every file is listed when the reviewed commit is gone): one click
 *  re-checks just that. */
const staleNotice = (onRecheck: () => void): ArchitectureNotice => ({
  id: 'stale', tone: 'warning', label: 'Review out of date', title: 'Flagged code may have changed', detail: 'Some items may already be fixed.',
  actions: [{ label: 'Re-check changed', icon: 'refresh-cw', onSelect: onRecheck }],
});

const failureNotice = (id: string, title: string, onRetry: (() => void) | undefined): ArchitectureNotice =>
  ({ id, tone: 'error', title, ...(onRetry && { actions: [{ label: 'Try again', onSelect: onRetry }] }) });

function leadNotice(projectId: string, data: ReturnType<typeof useArchitectureData>): ArchitectureNotice | null {
  const { lead } = data;
  if (lead.phase === 'failed') return failureNotice('lead', "Couldn't send that to Lead.", data.loaded.status === 'failed' ? undefined : () => data.askLead(lead.text));
  if (lead.phase !== 'sent') return null;
  return { id: 'lead', tone: 'info', title: 'Sent to Lead', link: { label: 'Open Lead chat', href: projectHref(projectId, 'lead') } };
}

function noticesOf(projectId: string, data: ReturnType<typeof useArchitectureData>, mapped: boolean): readonly ArchitectureNotice[] {
  const actionFailure = failureOf(data, mapped);
  const updateFailure = mapped ? updateFailureOf(data) : null;
  return [
    updateFailure && updateFailedNotice(updateFailure, () => data.updateMap()),
    isStale(data, mapped) ? staleNotice(() => data.updateMap('fast')) : null,
    data.retryPoll && failureNotice('poll', "Couldn't follow the update's progress.", data.retryPoll),
    actionFailure && failureNotice('action', actionFailure.message, actionFailure.retry),
    leadNotice(projectId, data),
  ].filter((notice): notice is ArchitectureNotice => notice !== null);
}

const MODES = [{ value: 'source', label: 'Source' }, { value: 'architecture', label: 'Architecture' }];
/** A phone's header has the switch and the action alone. */
const TITLE = <h1 className="title m-0 shrink-0 max-md:sr-only">Code</h1>;

/** Code opens on Source unless Architecture was asked for, by mode or by an Architecture-only link. */
const modeOf = (asked: string | null, deepLink: boolean): 'source' | 'architecture' =>
  asked === 'architecture' || (asked !== 'source' && deepLink) ? 'architecture' : 'source';

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const location = useWorkspaceLocation(projectId);
  const data = useArchitectureData(projectId);
  const mapped = mappedOf(data.activeView);
  const mode = modeOf(location.asked, location.deepLink);
  const modes = <SegmentedControl aria-label="Code view" size={phone ? 'touch' : 'md'} items={MODES} value={mode} onValueChange={(next) => location.openMode(next)} />;
  if (mode === 'source') return <SourceWorkspace projectId={projectId} path={location.file} line={location.line} title={TITLE} tabs={modes} />;
  const notices = noticesOf(projectId, data, mapped !== null);
  return (
    <>
      <PageHeader
        title={TITLE} tabs={modes}
        actions={(
          <>
            {mapped && <ArchitectureNoticesButton notices={notices} />}
            <HeaderButton
              phone={phone} active={data.active} disabled={mapped === null || data.busyAction !== null} cancelling={data.busyAction === 'cancel'}
              onUpdate={data.updateMap} onCancel={data.cancel}
            />
          </>
        )}
      />
      {mapped && (
        <ArchitectureBar
          view={mapped} active={data.active}
          tabs={<Tabs items={tabItems(phone, openAreaCounts(mapped).all)} value={location.tab} onValueChange={(tab) => location.openTab(tab)} variant={phone ? 'touch' : 'bar'} />}
        />
      )}
      {mapped && data.active && <UpdateProgress checking={mapped.checking} />}
      {mapped ? (
        <TabViewport order={TAB_ORDER} value={location.tab} className="flex min-h-0 flex-1 flex-col">
          <WorkspaceTab projectId={projectId} view={mapped} location={location} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />
        </TabViewport>
      ) : (
        <Page>
          {notices.length > 0 && <NoticeList notices={notices} className="rounded-lg border border-hairline bg-card" />}
          <ArchitectureStart
            projectId={projectId} loaded={data.loaded} busyAction={data.busyAction}
            onRetryLoad={() => void data.loadView()} onEnable={() => data.runAct({ op: 'setEnabled', enabled: true })}
            onScan={() => data.runAct({ op: 'scan' })} onAskLead={data.askLead}
          />
        </Page>
      )}
      <DeepAuditPlan state={data.deepPlan} onStart={data.confirmDeep} onRetry={data.planDeep} onClose={data.closePlan} />
    </>
  );
}
