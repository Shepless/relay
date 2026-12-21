import type { ArchitectureWindowDays, RpcInput } from '@relay-v3/contract';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ArchitecturePartDrill } from '../components/architecture/ArchitecturePartDrill';
import { CodebaseBentoMap } from '../components/architecture/CodebaseBentoMap';
import { HealthStrip } from '../components/architecture/HealthStrip';
import { enqueueLeadDraftHandoff } from '../components/architecture/lead-draft-handoff';
import { SystemFlowMap } from '../components/architecture/SystemFlowMap';
import type { ArchitectureFinding, ArchitecturePart, ArchitectureTile, ArchitectureView } from '../components/architecture/tone';
import { buildTileBrief, WorthFixingList } from '../components/architecture/WorthFixingList';
import { Button, ButtonGroup, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Icon, Spinner } from '../components/relay/Icon';
import { EmptyState } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { Page } from '../components/relay/Templates';
import { ago } from '../components/work-index';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { messageOf } from '../transport/error';
import { useTransport } from '../transport/react';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const WINDOW_ITEMS = [
  { value: '7', label: '7d' },
  { value: '30', label: '30d' },
  { value: '90', label: '90d' },
] as const;

const POLL_MS = 1_500;

type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: ArchitectureView; readonly windowDays: ArchitectureWindowDays }
  | { readonly status: 'failed'; readonly error: string };

type ArchitectureAction = RpcInput<'architecture.act'>;
type BusyAction = 'scan' | 'analyze' | 'keep' | 'enable' | 'cancel';
type ActionFailure = { readonly message: string; readonly payload: ArchitectureAction };
type LeadState =
  | { readonly phase: 'idle' | 'sending' | 'sent' }
  | { readonly phase: 'failed'; readonly message: string; readonly text: string };

function parseWindow(raw: string): ArchitectureWindowDays {
  if (raw === '7') return 7;
  if (raw === '90') return 90;
  return 30;
}

/**
 * Architecture (`#/p/<id>/architecture`): plain-English codebase health strip, smooth Bezier
 * system flow map, proportional Bento Heatmap, plain-English Worth Fixing actions, and `?part=` drill-down.
 */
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
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-8 w-20" />
            <Skeleton className="h-2.5 w-full" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-edge bg-card p-4">
        <Skeleton className="h-4 w-44" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="hidden h-24 w-full md:block" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Skeleton className="col-span-2 row-span-2 h-36 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    </div>
  );
}

function CheckingCard({ checking }: { readonly checking: ArchitectureView['checking'] }) {
  const heading = checking.total === 1
    ? 'Checking 1 changed file…'
    : `Checking ${checking.total} changed files…`;
  const pct = checking.total > 0 ? Math.min(100, Math.round((checking.done / checking.total) * 100)) : 0;
  return (
    <section
      aria-label="Checking changes"
      className="flex flex-col gap-2.5 rounded-[var(--radius-lg)] border border-edge bg-card px-4 py-4 tabular-nums"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="m-0 text-[14px] leading-5 font-semibold text-foreground">{heading}</h2>
        <span className="text-xs text-muted-foreground">{checking.done}/{checking.total}</span>
      </div>
      <div
        role="progressbar"
        aria-valuenow={checking.done}
        aria-valuemin={0}
        aria-valuemax={Math.max(1, checking.total)}
        className="h-1.5 overflow-hidden rounded-full bg-track"
      >
        <i className="block h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
      {checking.files.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-xs text-muted-foreground">
          {checking.files.slice(0, 6).map((file) => (
            <li key={file.path} className="flex items-center gap-2">
              {file.status === 'done' && <Icon name="check" size={12} className="text-success" />}
              {file.status === 'checking' && <Spinner size={12} className="text-primary" />}
              {file.status === 'failed' && <Icon name="circle-alert" size={12} className="text-destructive" />}
              {file.status === 'pending' && <span aria-hidden="true" className="size-3 shrink-0" />}
              <span className="truncate">{file.name}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function HeaderMeta({ view }: { readonly view: ArchitectureView | null }) {
  if (!view || !view.hasSnapshot || view.scannedAt === null) return null;
  const changed = view.changedFilesSinceReview > 0 ? view.changedFilesSinceReview : view.changedFiles;
  const changeLabel = changed > 0 ? ` · ${changed} ${changed === 1 ? 'file' : 'files'} changed` : '';
  return (
    <>
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
      <span className="truncate">Updated {ago(view.scannedAt)}{changeLabel}</span>
    </>
  );
}

interface HeaderProps {
  readonly phone: boolean;
  readonly windowDays: ArchitectureWindowDays;
  readonly activeView: ArchitectureView | null;
  readonly scanningBusy: boolean;
  readonly checkingBusy: boolean;
  readonly onWindow: (days: ArchitectureWindowDays) => void;
  readonly onAnalyze: () => void;
  readonly onScan: () => void;
}

function formatCheckLabel(changedCount: number): string {
  if (changedCount <= 0) return 'Check changes';
  return `Check ${changedCount} ${changedCount === 1 ? 'change' : 'changes'}`;
}

function headerFlags(activeView: ArchitectureView | null, scanningBusy: boolean, checkingBusy: boolean) {
  const enabled = activeView?.enabled === true;
  const hasSnapshot = enabled && activeView?.hasSnapshot === true;
  const changedCount = activeView?.changedFilesSinceReview ?? 0;
  const disabled = checkingBusy || scanningBusy || !enabled;
  return { hasSnapshot, changedCount, disabled, checkDisabled: disabled || !hasSnapshot || changedCount === 0 };
}

function ArchitectureHeader({ phone, windowDays, activeView, scanningBusy, checkingBusy, onWindow, onAnalyze, onScan }: HeaderProps) {
  const { hasSnapshot, changedCount, disabled, checkDisabled } = headerFlags(activeView, scanningBusy, checkingBusy);
  const range = (
    <SegmentedControl
      size="sm"
      block={phone}
      pressedButtons
      aria-label="Time range"
      items={WINDOW_ITEMS}
      value={String(windowDays)}
      onValueChange={(next) => onWindow(parseWindow(next))}
    />
  );
  const checkButton = (
    <Button size="sm" icon="scan" loading={checkingBusy} disabled={checkDisabled} onClick={onAnalyze}>
      {formatCheckLabel(changedCount)}
    </Button>
  );
  const refreshButton = <IconButton icon="refresh-cw" label="Refresh" variant="ghost" size="sm" disabled={disabled} onClick={onScan} />;
  const meta = hasSnapshot ? <HeaderMeta view={activeView} /> : undefined;
  return phone ? (
    <>
      <PageHeader title="Architecture" actions={refreshButton} />
      <div className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-2.5">
        {meta && <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{meta}</div>}
        <div className="flex items-center gap-2"><div className="min-w-0 flex-1">{range}</div>{checkButton}</div>
      </div>
    </>
  ) : <PageHeader title="Architecture" meta={meta} actions={<ButtonGroup>{range}{checkButton}{refreshButton}</ButtonGroup>} />;
}

function DisabledArchitectureView({ projectId, enabling, onEnable }: {
  readonly projectId: string;
  readonly enabling: boolean;
  readonly onEnable: () => void;
}) {
  return (
    <EmptyState
      icon="network"
      title="Architecture map is off"
      description="Turn it on to map roles, patterns and trouble spots. The first map reads the whole codebase once; later updates read only changed files."
      action={(
        <ButtonGroup>
          <Button variant="primary" icon="network" loading={enabling} onClick={onEnable}>
            Enable architecture map
          </Button>
          <Button variant="ghost" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'general' }))}>
            Open settings
          </Button>
        </ButtonGroup>
      )}
    />
  );
}

function EmptySnapshotView({ view, scanning, onScan }: {
  readonly view: ArchitectureView;
  readonly scanning: boolean;
  readonly onScan: () => void;
}) {
  if (view.checking.active) return <CheckingCard checking={view.checking} />;
  return (
    <EmptyState
      icon="map"
      title="See how your project fits together"
      description="Relay reads your code once and draws a simple map. Takes about a minute."
      action={(
        <Button variant="primary" icon="map" loading={scanning} onClick={onScan}>
          Map this project
        </Button>
      )}
    />
  );
}

interface BodyProps {
  readonly projectId: string;
  readonly loaded: Loaded;
  readonly activeView: ArchitectureView | null;
  readonly selectedPartId: string | null;
  readonly busyAction: BusyAction | null;
  readonly onRetryLoad: () => void;
  readonly onEnable: () => void;
  readonly onScan: () => void;
  readonly onAskLead: (text: string) => void;
  readonly onFixWithLead: (tile: ArchitectureTile, finding: ArchitectureFinding | null) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

function ArchitectureBody({ projectId, loaded, activeView, selectedPartId, busyAction, onRetryLoad, onEnable, onScan, onAskLead, onFixWithLead, onKeepAsIs }: BodyProps) {
  if (loaded.status === 'loading') return <ArchitectureLoading />;
  if (loaded.status === 'failed') {
    return (
      <EmptyState
        tone="error"
        icon="triangle-alert"
        title="Couldn't read the code"
        description={loaded.error}
        action={(
          <ButtonGroup>
            <Button icon="refresh-cw" onClick={onRetryLoad}>Try again</Button>
            <Button variant="ghost" onClick={() => onAskLead('The Architecture page failed to load. Please inspect why.')}>Ask Lead</Button>
          </ButtonGroup>
        )}
      />
    );
  }
  if (activeView === null) return <ArchitectureLoading />;
  if (!activeView.enabled) {
    return <DisabledArchitectureView projectId={projectId} enabling={busyAction === 'enable'} onEnable={onEnable} />;
  }
  if (!activeView.hasSnapshot) {
    return <EmptySnapshotView view={activeView} scanning={busyAction === 'scan'} onScan={onScan} />;
  }
  return (
    <div className="flex flex-col gap-10 pb-8">
      {activeView.checking.active && <CheckingCard checking={activeView.checking} />}
      <HealthStrip view={activeView} />
      <SystemFlowMap
        parts={activeView.parts}
        links={activeView.links}
        systemSummary={activeView.systemSummary}
        selectedPartId={selectedPartId}
        onSelectPart={(partId) => navigate(projectHref(projectId, 'architecture', { part: partId }))}
      />
      <CodebaseBentoMap
        parts={activeView.parts}
        tiles={activeView.tiles}
        findings={activeView.findings}
        busyAction={busyAction !== null}
        onFixWithLead={onFixWithLead}
        onKeepAsIs={onKeepAsIs}
      />
      <WorthFixingList
        projectId={projectId}
        findings={activeView.findings}
        busyAction={busyAction !== null}
        onKeepAsIs={onKeepAsIs}
      />
    </div>
  );
}

function FailureNotice({ message, onRetry }: { readonly message: string; readonly onRetry: (() => void) | undefined }) {
  return (
    <div role="alert" className="flex items-center gap-2 rounded-[var(--radius-md)] border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
      <Icon name="triangle-alert" size={14} />
      <span className="min-w-0 flex-1 wrap-anywhere">{message}</span>
      {onRetry && <Button variant="ghost" size="sm" onClick={onRetry}>Try again</Button>}
    </div>
  );
}

function ArchitectureNotices({ projectId, actionError, checkingError, lead, runAct, retryLead }: {
  readonly projectId: string;
  readonly actionError: ActionFailure | null;
  readonly checkingError: string | null;
  readonly lead: LeadState;
  readonly runAct: ((payload: ArchitectureAction) => void) | undefined;
  readonly retryLead: ((text: string) => void) | undefined;
}) {
  return (
    <>
      {actionError ? (
        <FailureNotice message={actionError.message} onRetry={runAct && (() => runAct(actionError.payload))} />
      ) : checkingError && (
        <FailureNotice message={checkingError} onRetry={runAct && (() => runAct({ op: 'analyze' }))} />
      )}
      {lead.phase === 'failed' && (
        <FailureNotice message={lead.message} onRetry={retryLead && (() => retryLead(lead.text))} />
      )}
      {lead.phase === 'sent' && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a>
        </p>
      )}
    </>
  );
}

function findDrilledPart(view: ArchitectureView | null, partId: string | null): ArchitecturePart | null {
  if (view === null || !view.enabled || !view.hasSnapshot || partId === null) return null;
  return view.parts.find((part) => part.id === partId) ?? null;
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const socket = useTransport();
  const phone = useMediaQuery(BELOW_MD);
  const selectedPartId = useLocation().params.get('part');
  const [windowDays, setWindowDays] = useState<ArchitectureWindowDays>(30);
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [actionError, setActionError] = useState<ActionFailure | null>(null);
  const [lead, setLead] = useState<LeadState>({ phase: 'idle' });
  const requestSeq = useRef(0);

  const loadView = useCallback((days: ArchitectureWindowDays, silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) setLoaded({ status: 'loading' });
    socket.call('architecture.get', { windowDays: days }, projectId).then(
      (view) => { if (seq === requestSeq.current) setLoaded({ status: 'ready', view, windowDays: days }); },
      (error: unknown) => { if (seq === requestSeq.current && !silent) setLoaded({ status: 'failed', error: messageOf(error) }); },
    );
  }, [socket, projectId]);

  useEffect(() => {
    loadView(windowDays);
  }, [loadView, windowDays]);

  const activeView = loaded.status === 'ready' && loaded.windowDays === windowDays ? loaded.view : null;
  const isChecking = activeView?.checking.active === true;
  const drilledPart = findDrilledPart(activeView, selectedPartId);

  useEffect(() => {
    if (!isChecking) return;
    const timer = globalThis.setInterval(() => loadView(windowDays, true), POLL_MS);
    return () => globalThis.clearInterval(timer);
  }, [isChecking, loadView, windowDays]);

  const runAct = useCallback((payload: ArchitectureAction) => {
    setBusyAction(payload.op === 'keepAsIs' ? 'keep' : payload.op === 'setEnabled' ? 'enable' : payload.op);
    setActionError(null);
    const seq = ++requestSeq.current;
    socket.call('architecture.act', { ...payload, windowDays }, projectId).then(
      (view) => { if (seq === requestSeq.current) setLoaded({ status: 'ready', view, windowDays }); },
      // A newer poll can supersede a view, but cannot settle the user's action.
      (error: unknown) => setActionError({ message: messageOf(error), payload }),
    ).finally(() => setBusyAction(null));
  }, [socket, projectId, windowDays]);

  const askLead = useCallback((text: string) => {
    if (lead.phase === 'sending') return;
    setLead({ phase: 'sending' });
    socket
      .call('chat.open', { kind: 'lead' }, projectId)
      .then(({ sessionId }) => socket.call('chat.send', { kind: 'message', sessionId, text }, projectId))
      .then(() => setLead({ phase: 'sent' }))
      .catch((error: unknown) => setLead({ phase: 'failed', message: messageOf(error), text }));
  }, [socket, projectId, lead.phase]);

  const handleKeepAsIs = useCallback(
    (finding: ArchitectureFinding) => runAct({ op: 'keepAsIs', findingKey: finding.key, keptAsIs: !finding.keptAsIs, note: finding.note ?? null }),
    [runAct],
  );

  // one notices element for both layouts, so a failed Keep as-is / Undo in the phone drill is never silent
  const notices = (
    <ArchitectureNotices
      projectId={projectId}
      actionError={actionError}
      checkingError={busyAction === null ? activeView?.checking.error ?? null : null}
      lead={lead}
      runAct={activeView ? runAct : undefined}
      retryLead={loaded.status === 'failed' ? undefined : askLead}
    />
  );

  if (phone && activeView !== null && drilledPart !== null) {
    return (
      <ArchitecturePartDrill
        projectId={projectId}
        view={activeView}
        part={drilledPart}
        phone
        notices={notices}
        busyAction={busyAction !== null}
        onKeepAsIs={handleKeepAsIs}
      />
    );
  }

  return (
    <DesktopArchitectureShell
      projectId={projectId}
      phone={phone}
      windowDays={windowDays}
      loaded={loaded}
      activeView={activeView}
      drilledPart={drilledPart}
      selectedPartId={selectedPartId}
      busyAction={busyAction}
      isChecking={isChecking}
      notices={notices}
      onWindow={setWindowDays}
      onRunAct={runAct}
      onRetryLoad={() => loadView(windowDays)}
      onAskLead={askLead}
      onKeepAsIs={handleKeepAsIs}
    />
  );
}

interface DesktopShellProps {
  readonly projectId: string;
  readonly phone: boolean;
  readonly windowDays: ArchitectureWindowDays;
  readonly loaded: Loaded;
  readonly activeView: ArchitectureView | null;
  readonly drilledPart: ArchitecturePart | null;
  readonly selectedPartId: string | null;
  readonly busyAction: BusyAction | null;
  readonly isChecking: boolean;
  readonly notices: ReactNode;
  readonly onWindow: (days: ArchitectureWindowDays) => void;
  readonly onRunAct: (payload: ArchitectureAction) => void;
  readonly onRetryLoad: () => void;
  readonly onAskLead: (text: string) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}

function DesktopArchitectureShell(props: DesktopShellProps) {
  const { activeView, drilledPart, busyAction, loaded, isChecking, onRunAct } = props;
  return (
    <>
      <ArchitectureHeader
        phone={props.phone}
        windowDays={props.windowDays}
        activeView={activeView}
        scanningBusy={busyAction === 'scan' || busyAction === 'keep' || busyAction === 'enable' || loaded.status === 'loading'}
        checkingBusy={isChecking || busyAction === 'analyze'}
        onWindow={props.onWindow}
        onAnalyze={() => onRunAct({ op: 'analyze' })}
        onScan={() => onRunAct({ op: 'scan' })}
      />

      <Page gap={6}>
        {props.notices}
        {activeView !== null && drilledPart !== null ? (
          <ArchitecturePartDrill
            projectId={props.projectId}
            view={activeView}
            part={drilledPart}
            phone={false}
            busyAction={busyAction !== null}
            onKeepAsIs={props.onKeepAsIs}
          />
        ) : (
          <ArchitectureBody
            projectId={props.projectId}
            loaded={loaded}
            activeView={activeView}
            selectedPartId={props.selectedPartId}
            busyAction={busyAction}
            onRetryLoad={props.onRetryLoad}
            onEnable={() => onRunAct({ op: 'setEnabled', enabled: true })}
            onScan={() => onRunAct({ op: 'scan' })}
            onAskLead={props.onAskLead}
            onFixWithLead={(tile, finding) => enqueueLeadDraftHandoff(props.projectId, buildTileBrief(tile, finding))}
            onKeepAsIs={props.onKeepAsIs}
          />
        )}
      </Page>
    </>
  );
}
