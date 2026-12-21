import type { ArchitectureWindowDays, RpcInput } from '@relay-v3/contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArchitecturePartDrill } from '../components/architecture/ArchitecturePartDrill';
import { CodebaseBentoMap } from '../components/architecture/CodebaseBentoMap';
import { HealthStrip } from '../components/architecture/HealthStrip';
import { enqueueLeadDraftHandoff } from '../components/architecture/lead-draft-handoff';
import { PatternsGrid } from '../components/architecture/PatternsGrid';
import { SystemBlueprint } from '../components/architecture/SystemBlueprint';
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
import { cn } from '../ui/cn';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const BELOW_SM = '(max-width: 639.98px)';

const WINDOW_ITEMS = [{ value: '7', label: '7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }] as const;
const SECTIONS = [
  { id: 'blueprint', desktop: 'Blueprint', mobile: 'Blueprint' },
  { id: 'patterns', desktop: 'Patterns', mobile: 'Patterns' },
  { id: 'map', desktop: 'Codebase map', mobile: 'Map' },
  { id: 'fixes', desktop: 'Worth fixing', mobile: 'Fixes' },
] as const;
type SectionId = (typeof SECTIONS)[number]['id'];
type Loaded =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly view: ArchitectureView; readonly windowDays: ArchitectureWindowDays }
  | { readonly status: 'failed'; readonly error: string };
type ArchitectureAction = RpcInput<'architecture.act'>;
type BusyAction = 'scan' | 'analyze' | 'keep' | 'enable' | 'cancel';
type ActionFailure = { readonly message: string; readonly payload: ArchitectureAction };
type LeadState = { readonly phase: 'idle' | 'sending' | 'sent' } | { readonly phase: 'failed'; readonly message: string; readonly text: string };

const POLL_MS = 1_500;
const anchorId = (id: SectionId) => `arch-${id}`;
const parseWindow = (raw: string): ArchitectureWindowDays => (raw === '7' ? 7 : raw === '90' ? 90 : 30);
const formatBlueprintLabel = (n: number) => (n > 0 ? `Update blueprint (${n})` : 'Update blueprint');

/** Architecture v3 (`#/p/<id>/architecture`): summary strip, tiered System Blueprint, Patterns grid, Bento map, Worth fixing, and drill-down. */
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

function SectionJumpNav({ compact, active, onJump }: { readonly compact: boolean; readonly active: SectionId; readonly onJump: (id: SectionId) => void }) {
  return (
    <nav aria-label="Sections" className="flex shrink-0 items-center gap-4 overflow-x-auto border-b border-hairline px-4 scrollbar-none md:gap-5 md:px-6">
      {SECTIONS.map((s) => (
        <button
          key={s.id} type="button" aria-current={s.id === active ? 'true' : undefined} onClick={() => onJump(s.id)}
          className={cn(
            'cursor-pointer py-2.5 text-[13px] whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary',
            s.id === active ? 'font-medium text-foreground shadow-[inset_0_-2px_0_var(--primary)]' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {compact ? s.mobile : s.desktop}
        </button>
      ))}
    </nav>
  );
}

function StepIcon({ status }: { readonly status: 'pending' | 'running' | 'done' | 'failed' | 'checking' }) {
  if (status === 'done') return <Icon name="check" size={14} className="text-success" />;
  if (status === 'running' || status === 'checking') return <Spinner size={14} className="text-primary" />;
  if (status === 'failed') return <Icon name="circle-alert" size={14} className="text-destructive" />;
  return <Icon name="circle-dashed" size={14} className="text-muted-foreground" />;
}

function CheckingCard({ checking, cancelling, onCancel }: { readonly checking: ArchitectureView['checking']; readonly cancelling: boolean; readonly onCancel: () => void }) {
  const steps = checking.steps ?? [];
  const hasSteps = steps.length > 0;
  const pct = checking.progressPct ?? (checking.total > 0 ? Math.min(100, Math.round((checking.done / checking.total) * 100)) : 0);
  const heading = hasSteps ? 'Mapping roles, patterns & trouble spots…' : checking.total === 1 ? 'Checking 1 changed file…' : `Checking ${checking.total} changed files…`;
  return (
    <section aria-label="Mapping progress" aria-live="polite" className="flex flex-col gap-3 rounded-[var(--radius-lg)] border border-edge bg-card p-4 tabular-nums">
      <div className="flex items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-primary/13 text-primary"><Spinner size={16} /></span>
        <h2 className="m-0 min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground">{heading}</h2>
        <span className="text-xs text-muted-foreground">{hasSteps ? `${pct}%` : `${checking.done}/${checking.total}`}</span>
      </div>
      <div role="progressbar" aria-label="Mapping progress" aria-valuenow={hasSteps ? pct : checking.done} aria-valuemin={0} aria-valuemax={hasSteps ? 100 : Math.max(1, checking.total)} className="h-1.5 overflow-hidden rounded-full bg-track">
        <i className="block h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${pct}%` }} />
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 font-mono text-xs text-muted-foreground">
        {hasSteps
          ? steps.map((step) => (
            <li key={step.id} className={cn('flex items-center gap-2', step.status === 'running' && 'text-foreground')}>
              <StepIcon status={step.status} />
              <span className="min-w-0 truncate">{step.label}</span>
              {step.detail && <span className="ml-auto shrink-0 text-foreground/42">{step.detail}</span>}
            </li>
          ))
          : checking.files.slice(0, 6).map((file) => (
            <li key={file.path} className="flex items-center gap-2"><StepIcon status={file.status} /><span className="truncate">{file.name}</span></li>
          ))}
      </ul>
      <div><Button variant="ghost" size="sm" loading={cancelling} onClick={onCancel}>Cancel</Button></div>
    </section>
  );
}

function BlueprintErrorCard({ projectId, view, error, onRetry }: { readonly projectId: string; readonly view: ArchitectureView; readonly error: string; readonly onRetry: () => void }) {
  const activeCount = view.findings.filter((f) => !f.keptAsIs).length;
  const troubleTiles = view.tiles.filter((t) => t.tone === 'trouble').slice(0, 2);
  const lastSha = view.reviewCommitId?.slice(0, 7);
  return (
    <section role="alert" aria-label="Blueprint update failed" className="grid grid-cols-1 gap-4 rounded-[var(--radius-lg)] border border-edge bg-card p-4 tabular-nums md:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-2">
        <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-destructive/12 text-destructive"><Icon name="triangle-alert" size={18} /></span>
        <h2 className="m-0 text-[14px] leading-5 font-semibold text-foreground">Couldn&apos;t finish the blueprint</h2>
        <p className="m-0 text-[12.5px] leading-[18px] text-muted-foreground wrap-anywhere">
          {error}
          {lastSha ? <> The last blueprint from <code className="font-mono text-foreground">{lastSha}</code> stays shown, marked as out of date.</> : null}
        </p>
        <div className="mt-auto flex flex-wrap gap-1.5 pt-1.5">
          <Button variant="primary" size="sm" icon="refresh-cw" onClick={onRetry}>Retry</Button>
          <Button size="sm" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'general' }))}>Use another model</Button>
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-edge bg-background/40 px-3 py-2.5">
        <span className="relay-overline text-muted-foreground">Vital signs · still current</span>
        <div className="flex items-baseline gap-1.5 text-xs text-muted-foreground"><b className="text-[18px] font-semibold text-foreground">{view.healthPct}%</b><span>clean · {activeCount} worth fixing</span></div>
        <div className="flex h-1.5 gap-[3px]" role="img" aria-label={`${view.healthPct}% clean, ${view.watchPct}% worth a look, ${view.troublePct}% slowing builds`}>
          {view.healthPct > 0 && <i className="block rounded-[3px] bg-success" style={{ flexGrow: view.healthPct }} />}
          {view.watchPct > 0 && <i className="block rounded-[3px] bg-warning" style={{ flexGrow: view.watchPct }} />}
          {view.troublePct > 0 && <i className="block rounded-[3px] bg-destructive" style={{ flexGrow: view.troublePct }} />}
        </div>
        {troubleTiles.map((tile) => (
          <div key={tile.id} className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-destructive" />
            <span className="truncate font-mono font-medium text-foreground">{tile.label}</span>
            <span className="shrink-0 whitespace-nowrap">{tile.subtitle}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function HeaderMeta({ view }: { readonly view: ArchitectureView | null }) {
  if (!view || !view.hasSnapshot || view.scannedAt === null) return null;
  const changed = view.changedFilesSinceReview > 0 ? view.changedFilesSinceReview : view.changedFiles;
  const sha = (view.reviewCommitId ?? view.commitSha)?.slice(0, 7);
  const changeLabel = changed > 0 ? ` · ${changed} ${changed === 1 ? 'file' : 'files'} changed` : '';
  return (
    <>
      <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', view.checking.error ? 'bg-warning' : 'bg-success')} />
      <span className="truncate tabular-nums">
        {sha ? <>Mapped at <code className="font-mono text-[11.5px] text-foreground">{sha}</code></> : <>Updated {ago(view.scannedAt)}</>}
        {changeLabel}
      </span>
    </>
  );
}

function headerFlags(activeView: ArchitectureView | null, scanningBusy: boolean, checkingBusy: boolean) {
  const enabled = activeView?.enabled === true;
  const hasSnapshot = enabled && activeView.hasSnapshot;
  const changedCount = activeView?.changedFilesSinceReview ?? 0;
  const disabled = checkingBusy || scanningBusy || !enabled;
  return { hasSnapshot, changedCount, disabled, updateDisabled: disabled || !hasSnapshot || (changedCount === 0 && Boolean(activeView?.reviewCommitId)) };
}

function ArchitectureHeader(props: {
  readonly phone: boolean; readonly compact: boolean; readonly windowDays: ArchitectureWindowDays;
  readonly activeView: ArchitectureView | null; readonly scanningBusy: boolean; readonly checkingBusy: boolean;
  readonly activeSection: SectionId; readonly showJumpNav: boolean; readonly onJump: (id: SectionId) => void;
  readonly onWindow: (days: ArchitectureWindowDays) => void; readonly onAnalyze: () => void; readonly onScan: () => void;
}) {
  const { hasSnapshot, changedCount, disabled, updateDisabled } = headerFlags(props.activeView, props.scanningBusy, props.checkingBusy);
  const range = <SegmentedControl size="sm" block={props.phone} pressedButtons aria-label="Time range" items={WINDOW_ITEMS} value={String(props.windowDays)} onValueChange={(next) => props.onWindow(parseWindow(next))} />;
  const updateButton = <Button size="sm" icon="sparkles" loading={props.checkingBusy} disabled={updateDisabled} onClick={props.onAnalyze}>{formatBlueprintLabel(changedCount)}</Button>;
  const refreshButton = <IconButton icon="refresh-cw" label="Refresh vital signs" variant="ghost" size="sm" disabled={disabled} onClick={props.onScan} />;
  const meta = hasSnapshot ? <HeaderMeta view={props.activeView} /> : undefined;
  return (
    <>
      {props.phone ? (
        <>
          <PageHeader title="Architecture" actions={refreshButton} />
          <div className="flex shrink-0 flex-col gap-2 border-b border-hairline px-4 py-2.5">
            {meta && <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{meta}</div>}
            <div className="flex items-center gap-2"><div className="min-w-0 flex-1">{range}</div>{updateButton}</div>
          </div>
        </>
      ) : (
        <PageHeader title="Architecture" meta={meta} actions={<ButtonGroup>{range}{updateButton}{refreshButton}</ButtonGroup>} />
      )}
      {props.showJumpNav && <SectionJumpNav compact={props.compact} active={props.activeSection} onJump={props.onJump} />}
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

function findDrilledPart(view: ArchitectureView | null, partParam: string | null, roleParam: string | null): ArchitecturePart | null {
  if (view === null || !view.enabled || !view.hasSnapshot) return null;
  if (partParam !== null) return view.parts.find((part) => part.id === partParam) ?? null;
  if (roleParam === null) return null;
  const candidate = view.roles?.find((entry) => entry.id === roleParam)?.partId ?? roleParam;
  return view.parts.find((part) => part.id === candidate) ?? null;
}

function ArchitectureBody(props: {
  readonly projectId: string; readonly loaded: Loaded; readonly activeView: ArchitectureView | null;
  readonly selectedRoleId: string | null; readonly busyAction: BusyAction | null;
  readonly onRetryLoad: () => void; readonly onEnable: () => void; readonly onScan: () => void;
  readonly onAnalyze: () => void; readonly onCancel: () => void; readonly onAskLead: (text: string) => void;
  readonly onFixWithLead: (tile: ArchitectureTile, finding: ArchitectureFinding | null) => void;
  readonly onKeepAsIs: (finding: ArchitectureFinding) => void;
}) {
  const { projectId, loaded, activeView, busyAction } = props;
  if (loaded.status === 'loading') return <ArchitectureLoading />;
  if (loaded.status === 'failed') {
    return (
      <EmptyState
        tone="error" icon="triangle-alert" title="Couldn't read the code" description={loaded.error}
        action={<ButtonGroup><Button icon="refresh-cw" onClick={props.onRetryLoad}>Try again</Button><Button variant="ghost" onClick={() => props.onAskLead('The Architecture page failed to load. Please inspect why.')}>Ask Lead</Button></ButtonGroup>}
      />
    );
  }
  if (activeView === null) return <ArchitectureLoading />;
  if (!activeView.enabled) {
    return (
      <EmptyState
        icon="network" title="Architecture map is off"
        description="Turn it on to map roles, patterns and trouble spots. The first map reads the whole codebase once; later updates read only changed files."
        action={<ButtonGroup><Button variant="primary" icon="network" loading={busyAction === 'enable'} onClick={props.onEnable}>Enable architecture map</Button><Button variant="ghost" onClick={() => navigate(projectHref(projectId, 'settings', { tab: 'general' }))}>Open settings</Button></ButtonGroup>}
      />
    );
  }
  if (!activeView.hasSnapshot) {
    if (activeView.checking.active) return <CheckingCard checking={activeView.checking} cancelling={busyAction === 'cancel'} onCancel={props.onCancel} />;
    return (
      <EmptyState
        icon="map" title="See how your project fits together" description="Relay reads your code once and draws a simple map. Takes about a minute."
        action={<Button variant="primary" icon="map" loading={busyAction === 'scan'} onClick={props.onScan}>Map this project</Button>}
      />
    );
  }
  return (
    <div className="flex flex-col gap-10 pb-8">
      {activeView.checking.active && <CheckingCard checking={activeView.checking} cancelling={busyAction === 'cancel'} onCancel={props.onCancel} />}
      {!activeView.checking.active && busyAction === null && activeView.checking.error && (
        <BlueprintErrorCard projectId={projectId} view={activeView} error={activeView.checking.error} onRetry={props.onAnalyze} />
      )}
      <HealthStrip view={activeView} />
      <SystemBlueprint view={activeView} selectedRoleId={props.selectedRoleId} onSelectRole={(roleId) => navigate(projectHref(projectId, 'architecture', { role: roleId }))} />
      <PatternsGrid projectId={projectId} patterns={activeView.patterns ?? []} />
      <div id="arch-map" className="scroll-mt-4">
        <CodebaseBentoMap parts={activeView.parts} tiles={activeView.tiles} findings={activeView.findings} busyAction={busyAction !== null} onFixWithLead={props.onFixWithLead} onKeepAsIs={props.onKeepAsIs} />
      </div>
      <div id="arch-fixes" className="scroll-mt-4">
        <WorthFixingList projectId={projectId} findings={activeView.findings} busyAction={busyAction !== null} onKeepAsIs={props.onKeepAsIs} />
      </div>
    </div>
  );
}

function useSectionTracking(enabled: boolean) {
  const [activeSection, setActiveSection] = useState<SectionId>('blueprint');
  const scrollingRef = useRef(false);
  const onJump = useCallback((id: SectionId) => {
    setActiveSection(id);
    scrollingRef.current = true;
    const target = document.getElementById(anchorId(id));
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    globalThis.setTimeout(() => { scrollingRef.current = false; }, 400);
  }, []);
  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === 'undefined') return;
    const nodes = SECTIONS.map((s) => document.getElementById(anchorId(s.id))).filter((el): el is HTMLElement => el !== null);
    if (nodes.length === 0) return;
    const observer = new IntersectionObserver((entries) => {
      if (scrollingRef.current) return;
      const topId = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]?.target.id.replace(/^arch-/, '') as SectionId | undefined;
      if (topId !== undefined && SECTIONS.some((s) => s.id === topId)) setActiveSection(topId);
    }, { rootMargin: '-15% 0px -65% 0px', threshold: 0 });
    for (const node of nodes) observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return { activeSection, onJump };
}

function ArchitectureNotices({ projectId, actionError, fallbackError, lead, onRetryAct, onRetryLead }: {
  readonly projectId: string; readonly actionError: ActionFailure | null; readonly fallbackError: string | null;
  readonly lead: LeadState; readonly onRetryAct: ((payload: ArchitectureAction) => void) | undefined;
  readonly onRetryLead: ((text: string) => void) | undefined;
}) {
  return (
    <>
      {actionError ? <FailureNotice message={actionError.message} onRetry={onRetryAct && (() => onRetryAct(actionError.payload))} />
        : fallbackError && <FailureNotice message={fallbackError} onRetry={onRetryAct && (() => onRetryAct({ op: 'analyze' }))} />}
      {lead.phase === 'failed' && <FailureNotice message={lead.message} onRetry={onRetryLead && (() => onRetryLead(lead.text))} />}
      {lead.phase === 'sent' && <p role="status" className="m-0 text-xs text-muted-foreground">Sent to Lead · <a className="text-foreground underline underline-offset-4" href={projectHref(projectId, 'lead')}>Open Lead chat</a></p>}
    </>
  );
}

function useArchitectureData(projectId: string, windowDays: ArchitectureWindowDays) {
  const socket = useTransport();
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

  useEffect(() => { loadView(windowDays); }, [loadView, windowDays]);

  const activeView = loaded.status === 'ready' && loaded.windowDays === windowDays ? loaded.view : null;
  const isChecking = activeView?.checking.active === true;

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
      (error: unknown) => setActionError({ message: messageOf(error), payload }),
    ).finally(() => setBusyAction(null));
  }, [socket, projectId, windowDays]);

  const askLead = useCallback((text: string) => {
    if (lead.phase === 'sending') return;
    setLead({ phase: 'sending' });
    socket.call('chat.open', { kind: 'lead' }, projectId)
      .then(({ sessionId }) => socket.call('chat.send', { kind: 'message', sessionId, text }, projectId))
      .then(() => setLead({ phase: 'sent' }))
      .catch((error: unknown) => setLead({ phase: 'failed', message: messageOf(error), text }));
  }, [socket, projectId, lead.phase]);

  const handleKeepAsIs = useCallback(
    (finding: ArchitectureFinding) => runAct({ op: 'keepAsIs', findingKey: finding.key, keptAsIs: !finding.keptAsIs, note: finding.note ?? null }),
    [runAct],
  );
  const scanningBusy = busyAction === 'scan' || busyAction === 'keep' || busyAction === 'enable' || loaded.status === 'loading';
  const checkingBusy = isChecking || busyAction === 'analyze';
  const fallbackError = busyAction === null && activeView !== null && !activeView.hasSnapshot ? activeView.checking.error : null;

  return { loaded, activeView, isChecking, busyAction, scanningBusy, checkingBusy, fallbackError, actionError, lead, loadView, runAct, askLead, handleKeepAsIs };
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const compact = useMediaQuery(BELOW_SM);
  const params = useLocation().params;
  const partParam = params.get('part');
  const roleParam = params.get('role');
  const [windowDays, setWindowDays] = useState<ArchitectureWindowDays>(30);
  const data = useArchitectureData(projectId, windowDays);
  const drilledPart = findDrilledPart(data.activeView, partParam, roleParam);
  const showJumpNav = Boolean(data.activeView?.enabled && data.activeView.hasSnapshot && !drilledPart);
  const { activeSection, onJump } = useSectionTracking(showJumpNav);

  const notices = (
    <ArchitectureNotices
      projectId={projectId} actionError={data.actionError} lead={data.lead} fallbackError={data.fallbackError}
      onRetryAct={data.activeView ? data.runAct : undefined} onRetryLead={data.loaded.status === 'failed' ? undefined : data.askLead}
    />
  );

  if (phone && data.activeView && drilledPart) {
    return <ArchitecturePartDrill projectId={projectId} view={data.activeView} part={drilledPart} phone notices={notices} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />;
  }

  return (
    <>
      <ArchitectureHeader
        phone={phone} compact={compact} windowDays={windowDays} activeView={data.activeView}
        scanningBusy={data.scanningBusy} checkingBusy={data.checkingBusy} activeSection={activeSection} showJumpNav={showJumpNav}
        onJump={onJump} onWindow={setWindowDays} onAnalyze={() => data.runAct({ op: 'analyze' })} onScan={() => data.runAct({ op: 'scan' })}
      />
      <Page gap={6}>
        {notices}
        {data.activeView && drilledPart ? (
          <ArchitecturePartDrill projectId={projectId} view={data.activeView} part={drilledPart} phone={false} busyAction={data.busyAction !== null} onKeepAsIs={data.handleKeepAsIs} />
        ) : (
          <ArchitectureBody
            projectId={projectId} loaded={data.loaded} activeView={data.activeView} selectedRoleId={roleParam ?? partParam}
            busyAction={data.busyAction} onRetryLoad={() => data.loadView(windowDays)} onEnable={() => data.runAct({ op: 'setEnabled', enabled: true })}
            onScan={() => data.runAct({ op: 'scan' })} onAnalyze={() => data.runAct({ op: 'analyze' })} onCancel={() => data.runAct({ op: 'cancel' })}
            onAskLead={data.askLead} onFixWithLead={(tile, finding) => enqueueLeadDraftHandoff(projectId, buildTileBrief(tile, finding))} onKeepAsIs={data.handleKeepAsIs}
          />
        )}
      </Page>
    </>
  );
}
