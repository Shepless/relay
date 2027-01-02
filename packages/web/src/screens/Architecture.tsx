import type { ArchifyConcernView, ArchifyFinding, ArchifyStage2Progress, ArchifyTargetRef } from '@relay-v3/contract';
import { useCallback, useState, type ReactNode } from 'react';
import { ArchifyCanvas, type OverlayFilter, type ScopeCrumb } from '../components/architecture/ArchifyCanvas';
import { ArchifyInspector } from '../components/architecture/ArchifyInspector';
import { ArchitectureExplainer, ExplainerSkeleton } from '../components/architecture/ArchitectureExplainer';
import { ArchitectureModelPicker } from '../components/architecture/ArchitectureModelPicker';
import { type OpenFile } from '../components/architecture/PathLink';
import { SCAN_PHASE_LABELS, ScanProgressStrip } from '../components/architecture/ScanProgressStrip';
import { useArchifyDiagram, useArchifyExplainer } from '../components/architecture/use-archify';
import { SourceWorkspace } from '../components/code/SourceWorkspace';
import { SourceDiffSheet, useLoadFullFile, type DiffRef } from '../components/diff/SourceDiffSheet';
import { enqueueLeadDraftHandoff } from '../components/lead-draft-handoff';
import { enqueueOwnerDraft } from '../components/owner-draft-handoff';
import { Button, IconButton } from '../components/relay/Button';
import { Skeleton } from '../components/relay/Extras';
import { Icon } from '../components/relay/Icon';
import { OwnerSurface } from '../components/relay/OwnerSurface';
import { CenteredPanel, EmptyState, IconTile, PanelToolbar, SidePanel } from '../components/relay/Panel';
import { SegmentedControl } from '../components/relay/SegmentedControl';
import { PageHeader } from '../components/relay/Shell';
import { StatusIcon } from '../components/relay/Status';
import { CanvasPage } from '../components/relay/Templates';
import { navigate, projectHref, useLocation } from '../layouts/nav';
import { Sheet, SheetContent, SheetTitle } from '../ui/sheet';
import { BELOW_MD, useMediaQuery } from '../ui/use-media-query';

const TITLE = 'Code';
const WORKING_DIFF: DiffRef = { target: 'working' };
const MODES = [
  { value: 'source', label: 'Files' },
  { value: 'architecture', label: 'Architecture' },
] as const;

type Updates = Readonly<Record<string, string | null>>;

/** Code (`#/p/<id>/architecture`): source file browser and Archify-powered System Architecture & Q&A Explainer. */
export function Architecture({ projectId }: { readonly projectId: string }) {
  return <ProjectArchitecture key={projectId} projectId={projectId} />;
}

function ProjectArchitecture({ projectId }: { readonly projectId: string }) {
  const phone = useMediaQuery(BELOW_MD);
  const { params } = useLocation();
  const mode = params.get('mode') === 'architecture' ? 'architecture' : 'source';

  const setParams = useCallback((updates: Updates) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries({ mode: 'architecture', file: null, line: null, ...updates })) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    navigate(projectHref(projectId, 'architecture', Object.fromEntries(next.entries())));
  }, [params, projectId]);

  const modes = (
    <SegmentedControl
      aria-label="Code view"
      size={phone ? 'touch' : 'sm'}
      items={MODES}
      value={mode}
      onValueChange={(next) => setParams({ mode: next })}
    />
  );

  if (mode === 'source') {
    const file = params.get('file');
    const line = params.get('line') ?? '';
    return (
      <SourceWorkspace
        projectId={projectId}
        {...(file ? { path: file } : {})}
        {...(/^\d+$/.test(line) ? { line: Number(line) } : {})}
        title={TITLE}
        tabs={modes}
      />
    );
  }

  return <ArchifyWorkspace projectId={projectId} phone={phone} tabs={modes} />;
}

function AskBar({
  question,
  setQuestion,
  loading,
  onSubmit,
}: {
  readonly question: string;
  readonly setQuestion: (value: string) => void;
  readonly loading: boolean;
  readonly onSubmit: (q: string, target?: ArchifyTargetRef | null) => void;
}) {
  return (
    <PanelToolbar className="py-2.5">
      <form
        className="flex w-full items-center gap-2 rounded-md border border-edge bg-composer py-1 pl-3 pr-1.5 transition-colors focus-within:border-primary/55 focus-within:ring-2 focus-within:ring-primary/15"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = question.trim();
          if (!trimmed || loading) return;
          setQuestion('');
          onSubmit(trimmed, null);
        }}
      >
        <Icon name="sparkles" size={14} className="shrink-0 text-primary" />
        <input
          type="text"
          aria-label="Ask about this architecture"
          placeholder="Ask how this codebase is structured or how a flow works…"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          className="h-8 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none max-md:text-base"
        />
        <Button type="submit" size="sm" variant="primary" icon="send" loading={loading} disabled={!question.trim()}>
          Ask
        </Button>
      </form>
    </PanelToolbar>
  );
}

function WorkspaceStatus({
  projectId,
  state,
}: {
  readonly projectId: string;
  readonly state: ReturnType<typeof useArchifyDiagram>;
}) {
  const diagram = state.diagram;
  if (state.head && !state.head.enabled) {
    return (
      <EmptyState
        size="page"
        icon="map"
        title="System Architecture is turned off"
        description="Enable System Architecture to map this codebase locally. Opening the map costs nothing; clicking Rescan runs an AI review."
        action={<Button variant="primary" icon="play" loading={state.scanning} onClick={() => void state.enable()}>Enable architecture</Button>}
      />
    );
  }
  if (!diagram && state.loading) {
    return (
      <div aria-busy="true" className="flex flex-1 flex-col gap-3 p-4">
        <span role="status" className="sr-only">Loading system architecture…</span>
        <Skeleton className="h-10 w-full" />
        <Skeleton className="min-h-80 flex-1 w-full" />
      </div>
    );
  }
  if (!diagram || diagram.status === 'scanning' || state.scanning) {
    return (
      <CenteredPanel>
        <div role="status" className="flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <IconTile icon={<StatusIcon tone="building" size={18} />} size="lg" />
            <div className="flex min-w-0 flex-col">
              <span className="title">Scanning codebase</span>
              <span className="small text-muted-foreground">Mapping packages, dependencies, and complex functions locally.</span>
            </div>
          </div>
          <div className="flex flex-col gap-2" aria-hidden="true">
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
          </div>
        </div>
      </CenteredPanel>
    );
  }
  if (diagram.status === 'error') {
    return (
      <CenteredPanel width="lg">
        <OwnerSurface
          surface={{ code: 'audit.static_failed', ...(diagram.error ? { detail: diagram.error } : {}) }}
          projectId={projectId}
          onRetry={() => void state.scan()}
        />
      </CenteredPanel>
    );
  }
  return (
    <EmptyState
      size="page"
      icon="map"
      title="No architecture map yet"
      description="Scan this repository locally to map its packages, dependencies, and complex functions."
      action={<Button variant="primary" icon="refresh-cw" onClick={() => void state.scan()}>Scan codebase</Button>}
    />
  );
}

function sheetHeading(
  selectedFinding: ArchifyFinding | null,
  selectedConcern: ArchifyConcernView | null,
  selectedBox: { readonly label: string } | null,
  selectedEdge: { readonly from: string; readonly to: string } | null,
): string {
  if (selectedFinding) return selectedFinding.title;
  if (selectedConcern) return selectedConcern.label;
  if (selectedBox) return selectedBox.label;
  if (selectedEdge) return `${selectedEdge.from} → ${selectedEdge.to}`;
  return 'Architecture details';
}

function ReadyWorkspace({
  projectId,
  diagram,
  scopeId,
  scopeLabel,
  scopeTrail,
  driftMode,
  state,
  isCompact,
  overlayFilter,
  setOverlayFilter,
  setDriftMode,
  onDrillInto,
  onNavigateScope,
  setFocusId,
  openFile,
  askLead,
  protectArea,
  askQuestion,
}: {
  readonly projectId: string;
  readonly diagram: NonNullable<ReturnType<typeof useArchifyDiagram>['diagram']>;
  readonly scopeId: string | null;
  readonly scopeLabel: string | null;
  readonly scopeTrail: readonly ScopeCrumb[];
  readonly driftMode: boolean;
  readonly state: ReturnType<typeof useArchifyDiagram>;
  readonly isCompact: boolean;
  readonly overlayFilter: OverlayFilter;
  readonly setOverlayFilter: (next: OverlayFilter) => void;
  readonly setDriftMode: (next: boolean) => void;
  readonly onDrillInto: (box: NonNullable<ReturnType<typeof useArchifyDiagram>['diagram']>['boxes'][number]) => void;
  readonly onNavigateScope: (index: number | null) => void;
  readonly setFocusId: (id: string | null) => void;
  readonly openFile: OpenFile;
  readonly askLead: (draft: string) => void;
  readonly protectArea: (job: string, path: string) => void;
  readonly askQuestion: (q: string, target?: ArchifyTargetRef | null) => void;
}) {
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [selectedFinding, setSelectedFinding] = useState<ArchifyFinding | null>(null);
  const [selectedConcernId, setSelectedConcernId] = useState<string | null>(null);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);

  const selectedBox = diagram.boxes.find((b) => b.id === selectedBoxId) ?? null;
  const selectedEdge = diagram.routes.find((r) => r.id === selectedEdgeId) ?? null;
  const selectedConcern = (diagram.concerns ?? []).find((c) => c.id === selectedConcernId) ?? null;
  const clearSelection = () => { setSelectedBoxId(null); setSelectedEdgeId(null); setSelectedFinding(null); setSelectedConcernId(null); };
  const handleDrill = (box: typeof diagram.boxes[number]) => {
    clearSelection();
    setMobileSheetOpen(false);
    onDrillInto(box);
  };

  const inspectorProps = {
    projectId,
    diagram,
    scopeId,
    scopeLabel,
    revision: state.revision,
    explainDisabled: state.scanning || diagram.stage2?.state === 'running',
    selectedBox,
    selectedEdge,
    selectedFinding,
    selectedConcern,
    overlayFilter,
    onOverlayFilter: setOverlayFilter,
    onSelectBox: (box: typeof diagram.boxes[number]) => { setSelectedBoxId(box.id); setSelectedEdgeId(null); setSelectedFinding(null); setSelectedConcernId(null); },
    onDrillInto: handleDrill,
    onSelectEdge: (route: typeof diagram.routes[number]) => { setSelectedEdgeId(route.id); setSelectedBoxId(null); setSelectedFinding(null); setSelectedConcernId(null); },
    onSelectFinding: setSelectedFinding,
    onSelectConcern: (concern: ArchifyConcernView | null) => { setSelectedConcernId(concern?.id ?? null); if (concern) { setSelectedBoxId(null); setSelectedEdgeId(null); setSelectedFinding(null); } },
    onShowArea: (id: string) => { clearSelection(); setSelectedBoxId(id); setFocusId(id); setMobileSheetOpen(false); },
    onFocusBox: (id: string) => { setFocusId(id); setMobileSheetOpen(false); },
    onClearSelection: clearSelection,
    onOpenFile: openFile,
    onExplain: (q: string, target: ArchifyTargetRef) => { setMobileSheetOpen(false); askQuestion(q, target); },
    onAskLead: askLead,
    onProtect: protectArea,
    onIgnoreFinding: state.ignoreFinding,
    onReopenFinding: state.reopenFinding,
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <ArchifyCanvas
          diagram={diagram}
          scopeId={scopeId}
          scopeTrail={scopeTrail}
          selectedBoxId={selectedBox?.id ?? null}
          selectedEdgeId={selectedEdgeId}
          activeConcern={selectedConcern}
          overlayFilter={overlayFilter}
          driftMode={driftMode}
          loading={state.loading}
          onSelectBox={(box) => { inspectorProps.onSelectBox(box); if (isCompact) setMobileSheetOpen(true); }}
          onDrillInto={handleDrill}
          onNavigateScope={(idx) => { clearSelection(); onNavigateScope(idx); }}
          onSelectEdge={(route) => { inspectorProps.onSelectEdge(route); if (isCompact) setMobileSheetOpen(true); }}
          onClearSelection={clearSelection}
          onClearFocus={() => setFocusId(null)}
          onDriftMode={setDriftMode}
          onOpenMobileInspector={() => setMobileSheetOpen(true)}
        />
        <SidePanel aria-label="Details" flush className="hidden lg:flex lg:w-96 lg:shrink-0" bodyClassName="p-0">
          <ArchifyInspector {...inspectorProps} />
        </SidePanel>
      </div>
      {isCompact && (
        <Sheet open={mobileSheetOpen} onOpenChange={setMobileSheetOpen}>
          <SheetContent side="bottom" className="bg-background p-0">
            <div className="flex items-center justify-between border-b border-edge px-4 py-3">
              <SheetTitle className="text-sm">{sheetHeading(selectedFinding, selectedConcern, selectedBox, selectedEdge)}</SheetTitle>
              <IconButton icon="x" label="Close details" size="sm" onClick={() => setMobileSheetOpen(false)} />
            </div>
            <ArchifyInspector {...inspectorProps} />
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

function WorkspaceNotices({
  projectId,
  explainer,
  state,
}: {
  readonly projectId: string;
  readonly explainer: ReturnType<typeof useArchifyExplainer>;
  readonly state: ReturnType<typeof useArchifyDiagram>;
}) {
  return (
    <>
      {state.error && (
        <div className="px-4 pt-2">
          <OwnerSurface variant="banner" surface={state.error} projectId={projectId} onRetry={() => void state.refresh()} />
        </div>
      )}
      {state.diagram?.status === 'ready' && state.diagram.error && (
        <div className="px-4 pt-2">
          <OwnerSurface
            variant="banner"
            surface={{ code: 'audit.static_failed', detail: state.diagram.error }}
            projectId={projectId}
            onRetry={() => void state.scan()}
          />
        </div>
      )}
      {explainer.failed && (
        <div className="px-4 pt-2">
          <OwnerSurface
            variant="banner"
            surface={explainer.failed.surface}
            projectId={projectId}
            onRetry={explainer.retry}
            onDismiss={explainer.close}
          />
        </div>
      )}
    </>
  );
}

function ExplainerStage({
  projectId,
  explainer,
  onAsk,
  onOpenFile,
  onAskLead,
  codeDrawer,
}: {
  readonly projectId: string;
  readonly explainer: ReturnType<typeof useArchifyExplainer>;
  readonly onAsk: (q: string, target?: ArchifyTargetRef | null) => void;
  readonly onOpenFile: OpenFile;
  readonly onAskLead: (draft: string) => void;
  readonly codeDrawer: ReactNode;
}) {
  const trailProps = {
    items: explainer.items,
    index: explainer.index,
    canBack: explainer.canBack,
    canForward: explainer.canForward,
    onBack: explainer.back,
    onForward: explainer.forward,
    onGoTo: explainer.goTo,
    onClose: explainer.close,
  };
  return (
    <CanvasPage>
      <div className="flex h-full min-h-0 flex-col">
        {explainer.items.length === 0 && explainer.pendingQuestion ? (
          <ExplainerSkeleton question={explainer.pendingQuestion} {...trailProps} />
        ) : explainer.current ? (
          <ArchitectureExplainer
            explainer={explainer.current}
            {...trailProps}
            loading={explainer.loading}
            pendingQuestion={explainer.pendingQuestion}
            failed={explainer.failed}
            projectId={projectId}
            onRetry={explainer.retry}
            onAsk={onAsk}
            onOpenFile={onOpenFile}
            onAskLead={onAskLead}
          />
        ) : null}
        {codeDrawer}
      </div>
    </CanvasPage>
  );
}

function isDiagramReady(diagram: ReturnType<typeof useArchifyDiagram>['diagram']): diagram is NonNullable<ReturnType<typeof useArchifyDiagram>['diagram']> {
  return Boolean(diagram && diagram.status === 'ready' && diagram.boxes.length > 0);
}

function scanButtonLabel(scanning: boolean, stage2: ArchifyStage2Progress | null | undefined): string {
  if (scanning) return 'Scanning…';
  if (stage2?.state === 'paused') return 'Start fresh';
  if (stage2?.state !== 'running') return 'Rescan';
  const phase = stage2.phase;
  const p = phase && stage2.phases ? stage2.phases[phase] : null;
  if (phase && p?.total != null) return `${SCAN_PHASE_LABELS[phase]} ${p.done}/${p.total}`;
  return 'Scanning…';
}

function ArchitecturePageHeader({
  projectId,
  phone,
  tabs,
  enabled,
  scanning,
  stage2,
  onRescan,
  onResume,
}: {
  readonly projectId: string;
  readonly phone: boolean;
  readonly tabs: ReactNode;
  readonly enabled: boolean;
  readonly scanning: boolean;
  readonly stage2: ArchifyStage2Progress | null | undefined;
  readonly onRescan: () => void;
  readonly onResume: () => void;
}) {
  const manageModules = () => navigate(projectHref(projectId, 'settings', { tab: 'standards' }));
  const isBusy = scanning || stage2?.state === 'running';
  const isPaused = !scanning && stage2?.state === 'paused';
  const label = scanButtonLabel(scanning, stage2);

  return (
    <PageHeader
      title={TITLE}
      tabs={tabs}
      actions={phone ? (
        <>
          <ArchitectureModelPicker />
          {enabled && isPaused && <IconButton icon="play" label="Resume scan" size="sm" onClick={onResume} />}
          {enabled && <IconButton icon="refresh-cw" label={label} size="sm" onClick={onRescan} />}
          <IconButton icon="settings" label="Manage modules" size="sm" onClick={manageModules} />
        </>
      ) : (
        <>
          <ArchitectureModelPicker />
          {enabled && isPaused && <Button size="sm" variant="ghost" icon="play" onClick={onResume}>Resume scan</Button>}
          {enabled && (
            <Button size="sm" variant="ghost" icon="refresh-cw" loading={isBusy} onClick={onRescan}>
              {label}
            </Button>
          )}
          <Button size="sm" variant="ghost" icon="settings" onClick={manageModules}>Manage modules</Button>
        </>
      )}
    />
  );
}

function WorkspaceTopBar({
  enabled,
  scanActive,
  question,
  setQuestion,
  explainerLoading,
  state,
  onAsk,
}: {
  readonly enabled: boolean;
  readonly scanActive: boolean;
  readonly question: string;
  readonly setQuestion: (next: string) => void;
  readonly explainerLoading: boolean;
  readonly state: ReturnType<typeof useArchifyDiagram>;
  readonly onAsk: (q: string) => void;
}) {
  return (
    <>
      {enabled && !scanActive && <AskBar question={question} setQuestion={setQuestion} loading={explainerLoading} onSubmit={onAsk} />}
      <ScanProgressStrip
        diagram={state.diagram}
        scanning={state.scanning}
        onPause={() => void state.pauseEnrich()}
        onResume={() => void state.resumeEnrich()}
        onRescan={() => void state.runFullReview()}
      />
    </>
  );
}

function isScanActive(scanning: boolean, diagram: ReturnType<typeof useArchifyDiagram>['diagram']): boolean {
  return scanning || diagram?.stage2?.state === 'running';
}

function ArchifyWorkspace({
  projectId,
  phone,
  tabs,
}: {
  readonly projectId: string;
  readonly phone: boolean;
  readonly tabs: ReactNode;
}) {
  const isCompact = useMediaQuery('(max-width: 1023.98px)');
  const [scopeTrail, setScopeTrail] = useState<readonly ScopeCrumb[]>([]);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [overlayFilter, setOverlayFilter] = useState<OverlayFilter>('all');
  const [driftMode, setDriftMode] = useState(false);
  const [question, setQuestion] = useState('');
  const [openedFile, setOpenedFile] = useState<{ readonly path: string; readonly line?: number | undefined } | null>(null);

  const currentScope = scopeTrail[scopeTrail.length - 1];
  const scopeId = currentScope ? currentScope.id : null;
  const scopeLabel = currentScope ? currentScope.label : null;
  const loadFullFile = useLoadFullFile(projectId, WORKING_DIFF);
  const state = useArchifyDiagram(projectId, scopeId, focusId, true, driftMode);
  const explainer = useArchifyExplainer(projectId);

  const enabled = state.head ? state.head.enabled : true;
  const openFile: OpenFile = (path, line) => setOpenedFile({ path, line });
  const askLead = (draft: string) => enqueueLeadDraftHandoff(projectId, draft);
  const protectArea = (job: string, path: string) => {
    enqueueOwnerDraft(projectId, `archify:${path}`, {
      ownerId: null,
      job,
      path,
      pattern: null,
      base: state.head?.ownerBase ?? state.diagram?.commitSha ?? '0'.repeat(40),
      ownersRev: state.head?.ownersRev ?? 0,
    });
  };
  const askQuestion = (q: string, target?: ArchifyTargetRef | null) => void explainer.ask(q, target ?? null);

  const header = (
    <ArchitecturePageHeader
      projectId={projectId}
      phone={phone}
      tabs={tabs}
      enabled={enabled}
      scanning={state.scanning}
      stage2={state.diagram?.stage2}
      onRescan={() => void state.runFullReview()}
      onResume={() => void state.resumeEnrich()}
    />
  );

  const codeDrawer = openedFile && (
    <SourceDiffSheet
      key={`${openedFile.path}:${openedFile.line ?? ''}`}
      path={openedFile.path}
      line={openedFile.line}
      projectId={projectId}
      loadFullFile={loadFullFile}
      onClose={() => setOpenedFile(null)}
    />
  );

  if (explainer.pendingQuestion || explainer.current) {
    return (
      <>
        {header}
        <ExplainerStage
          projectId={projectId}
          explainer={explainer}
          onAsk={askQuestion}
          onOpenFile={openFile}
          onAskLead={askLead}
          codeDrawer={codeDrawer}
        />
      </>
    );
  }

  return (
    <>
      {header}
      <CanvasPage>
        <div className="flex h-full min-h-0 flex-col">
          <WorkspaceTopBar
            enabled={enabled}
            scanActive={isScanActive(state.scanning, state.diagram)}
            question={question}
            setQuestion={setQuestion}
            explainerLoading={explainer.loading}
            state={state}
            onAsk={askQuestion}
          />
          <WorkspaceNotices projectId={projectId} explainer={explainer} state={state} />
          {enabled && isDiagramReady(state.diagram) ? (
            <ReadyWorkspace
              projectId={projectId}
              diagram={state.diagram}
              scopeId={scopeId}
              scopeLabel={scopeLabel}
              scopeTrail={scopeTrail}
              driftMode={driftMode}
              state={state}
              isCompact={isCompact}
              overlayFilter={overlayFilter}
              setOverlayFilter={setOverlayFilter}
              setDriftMode={setDriftMode}
              onDrillInto={(box) => {
                setFocusId(null);
                setScopeTrail((prev) => [...prev, { id: box.id, label: box.label }]);
              }}
              onNavigateScope={(idx) => {
                setFocusId(null);
                setScopeTrail((prev) => (idx === null ? [] : prev.slice(0, idx + 1)));
              }}
              setFocusId={setFocusId}
              openFile={openFile}
              askLead={askLead}
              protectArea={protectArea}
              askQuestion={askQuestion}
            />
          ) : (
            <WorkspaceStatus projectId={projectId} state={state} />
          )}
          {codeDrawer}
        </div>
      </CanvasPage>
    </>
  );
}
