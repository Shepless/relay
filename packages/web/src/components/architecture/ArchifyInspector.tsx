// Docked desktop inspector & mobile bottom sheet overview lists and selection routing.
import {
  CONCERN_STATE_META,
  type ArchifyBox,
  type ArchifyConcernView,
  type ArchifyDiagramView,
  type ArchifyFinding,
  type ArchifyRoute,
  type ArchifyTargetRef,
} from '@relay-v3/contract';
import { useState } from 'react';
import { cn } from '../../ui/cn';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { Skeleton } from '../relay/Extras';
import { Select } from '../relay/Form';
import { OwnerSurface } from '../relay/OwnerSurface';
import { EmptyState, FlatList, FlatListRow, PanelHeader } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import type { OverlayFilter } from './ArchifyCanvas';
import {
  BoxDetailView,
  CONCERN_BADGE_TONE,
  ConcernDetailView,
  EdgeDetailView,
  FindingDetailView,
  FindingRow,
} from './ArchifyDetailViews';
import type { OpenFile } from './PathLink';
import { useArchifyFindings } from './use-archify';

export interface ArchifyInspectorProps {
  readonly projectId: string;
  readonly diagram: ArchifyDiagramView;
  readonly scopeId: string | null;
  readonly scopeLabel: string | null;
  readonly revision: number;
  readonly explainDisabled?: boolean;
  readonly selectedBox: ArchifyBox | null;
  readonly selectedEdge: ArchifyRoute | null;
  readonly selectedFinding: ArchifyFinding | null;
  readonly selectedConcern: ArchifyConcernView | null;
  readonly overlayFilter: OverlayFilter;
  readonly onOverlayFilter: (next: OverlayFilter) => void;
  readonly onSelectBox: (box: ArchifyBox) => void;
  readonly onDrillInto: (box: ArchifyBox) => void;
  readonly onSelectEdge: (route: ArchifyRoute) => void;
  readonly onSelectFinding: (finding: ArchifyFinding | null) => void;
  readonly onSelectConcern: (concern: ArchifyConcernView | null) => void;
  readonly onFocusBox: (boxId: string) => void;
  readonly onShowArea: (areaId: string) => void;
  readonly onClearSelection: () => void;
  readonly onOpenFile: OpenFile;
  readonly onExplain: (question: string, target: ArchifyTargetRef) => void;
  readonly onAskLead: (draft: string) => void;
  readonly onProtect: (job: string, path: string) => void;
  readonly onIgnoreFinding: (findingId: string, reason: string, expiresOn: string | null) => Promise<void>;
  readonly onReopenFinding: (findingId: string) => Promise<void>;
}

const STATUS_TABS = [
  { value: 'open', label: 'Open' },
  { value: 'ignored', label: 'Ignored' },
] as const;

const ROOT_MODES = [
  { value: 'findings', label: 'Findings' },
  { value: 'concerns', label: 'Concerns' },
] as const;

const BASE_CATEGORY_SPECS: readonly { readonly value: OverlayFilter; readonly label: string; readonly countOf: (s: ArchifyDiagramView['stats']) => number }[] = [
  { value: 'all', label: 'All types', countOf: (s) => s.findings },
  { value: 'import_cycle', label: 'Circular imports', countOf: (s) => s.importCycles ?? 0 },
  { value: 'cycle', label: 'Circular dependencies', countOf: (s) => s.cycles },
  { value: 'boundary', label: 'Boundary violations', countOf: (s) => s.boundaryViolations },
  { value: 'stable_dependency', label: 'Core depends on features', countOf: (s) => s.stableViolations ?? 0 },
  { value: 'duplicate', label: 'Duplicated logic', countOf: (s) => s.duplicates ?? 0 },
  { value: 'hotspot', label: 'Complex functions', countOf: (s) => s.hotspots },
];

const SEMANTIC_CATEGORY_SPECS: readonly { readonly value: OverlayFilter; readonly label: string; readonly countOf: (s: ArchifyDiagramView['stats']) => number }[] = [
  { value: 'split_concern', label: 'Split concerns', countOf: (s) => s.splitConcerns ?? 0 },
  { value: 'mixed_responsibilities', label: 'Mixed responsibilities', countOf: (s) => s.mixedResponsibilities ?? 0 },
  { value: 'conflicting_rules', label: 'Conflicting rules', countOf: (s) => s.conflictingRules ?? 0 },
];

function categoryOptionsOf(diagram: ArchifyDiagramView, scopeId: string | null) {
  const matched = (diagram.scopeId ?? null) === (scopeId ?? null);
  const s = diagram.stats;
  const format = (label: string, n: number) => (matched ? `${label} (${n})` : label);
  const opts = BASE_CATEGORY_SPECS.map((spec) => ({ value: spec.value, label: format(spec.label, spec.countOf(s)) }));
  if (!matched || (s.semanticIssues ?? 0) > 0) {
    for (const spec of SEMANTIC_CATEGORY_SPECS) opts.push({ value: spec.value, label: format(spec.label, spec.countOf(s)) });
  }
  if (!matched || s.uncoveredFolders > 0) {
    opts.push({ value: 'uncovered', label: format('No module owner', s.uncoveredFolders) });
  }
  return opts;
}

function ConcernsList({
  concerns,
  onSelectConcern,
}: {
  readonly concerns: readonly ArchifyConcernView[];
  readonly onSelectConcern: (concern: ArchifyConcernView) => void;
}) {
  if (concerns.length === 0) {
    return (
      <EmptyState
        size="inline"
        description="No cross-cutting concerns detected yet. Add Modules in Project Settings or run a full review."
      />
    );
  }
  return (
    <div className="px-1 py-1.5 md:px-4">
      <FlatList aria-label="Cross-cutting concerns">
        {concerns.map((c) => {
          const meta = CONCERN_STATE_META[c.state];
          return (
            <FlatListRow key={c.id}>
              <button
                type="button"
                onClick={() => onSelectConcern(c)}
                className="group flex min-h-12 w-full cursor-pointer items-start justify-between gap-2.5 px-3 py-2.5 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-[13px] leading-[18px] font-medium text-foreground wrap-anywhere">{c.label}</span>
                  <span className="block truncate text-xs text-muted-foreground">{c.summary}</span>
                </div>
                <Badge className={cn('mt-0.5 shrink-0 border', CONCERN_BADGE_TONE[meta.tone])}>{meta.label}</Badge>
              </button>
            </FlatListRow>
          );
        })}
      </FlatList>
    </div>
  );
}

/** What the map itself leaves out to stay readable. */
function mapOmissions({ boxes, routes, scopeId, stats }: ArchifyDiagramView): string[] {
  const parts: string[] = [];
  if ((stats.hiddenAreas ?? 0) > 0) parts.push(`${boxes.length} of ${stats.areas} ${scopeId ? 'modules' : 'packages'} shown`);
  if (stats.undrawnDeps > 0) parts.push(`${routes.length} of ${routes.length + stats.undrawnDeps} dependencies shown`);
  return parts;
}

function CoverageCaveat({ diagram }: { readonly diagram: ArchifyDiagramView }) {
  const { stats, unreadLanguages } = diagram;
  const parts = mapOmissions(diagram);
  if ((stats.omittedFiles ?? 0) > 0) {
    parts.push(`${stats.omittedFiles} files are shown by folder only, without their dependencies`);
    for (const each of unreadLanguages ?? []) parts.push(`${each.language}: ${each.reason.replace(/\.$/, '')}`);
  }
  if ((stats.duplicatesTotal ?? 0) > (stats.duplicates ?? 0)) {
    parts.push(`showing top ${stats.duplicates ?? 0} of ${stats.duplicatesTotal} duplicate blocks`);
  }
  if (parts.length === 0) return null;
  return (
    <p className="m-0 border-b border-hairline bg-card/50 px-4 py-1.5 text-[11px] text-muted-foreground">
      {parts.join(' · ')}.
    </p>
  );
}

/** Areas left off the map. Choosing one draws it with the areas it connects to. */
function OtherAreas({ diagram, onShowArea }: { readonly diagram: ArchifyDiagramView; readonly onShowArea: (areaId: string) => void }) {
  const areas = diagram.otherAreas ?? [];
  if (areas.length === 0) return null;
  const hidden = diagram.stats.hiddenAreas ?? areas.length;
  const noun = diagram.scopeId ? 'module' : 'package';
  return (
    <details className="border-b border-hairline px-4 py-1.5 text-xs">
      <summary className="touch-target cursor-pointer py-1 text-muted-foreground">
        {hidden} more {hidden === 1 ? noun : `${noun}s`} not on the map
      </summary>
      <div className="max-h-64 overflow-y-auto py-1">
        <FlatList aria-label={`More ${noun}s`}>
          {areas.map((area) => (
            <FlatListRow key={area.id}>
              <button
                type="button"
                onClick={() => onShowArea(area.id)}
                className="flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 px-2 py-1.5 text-left text-xs text-foreground"
              >
                <span className="truncate font-medium">{area.label}</span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{area.fileCount} {area.fileCount === 1 ? 'file' : 'files'}</span>
              </button>
            </FlatListRow>
          ))}
        </FlatList>
        {hidden > areas.length && <p className="m-0 pt-1 text-[11px] text-muted-foreground">Listing the {areas.length} largest of {hidden}.</p>}
      </div>
    </details>
  );
}

function FindingsListBody({
  projectId,
  diagram,
  scopeId,
  status,
  overlayFilter,
  findings,
  hasConcerns,
  onStatus,
  onOverlayFilter,
  onSelectFinding,
}: {
  readonly projectId: string;
  readonly diagram: ArchifyDiagramView;
  readonly scopeId: string | null;
  readonly status: 'open' | 'ignored';
  readonly overlayFilter: OverlayFilter;
  readonly findings: ReturnType<typeof useArchifyFindings>;
  readonly hasConcerns: boolean;
  readonly onStatus: (next: 'open' | 'ignored') => void;
  readonly onOverlayFilter: (next: OverlayFilter) => void;
  readonly onSelectFinding: (f: ArchifyFinding) => void;
}) {
  const initialLoading = findings.loading && findings.items.length === 0;
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-edge px-4 py-1.5">
        <Select
          aria-label="Filter findings by type"
          size="sm"
          variant="ghost"
          label="Type"
          value={overlayFilter}
          onValueChange={(next) => onOverlayFilter(next as OverlayFilter)}
          options={categoryOptionsOf(diagram, scopeId)}
        />
        <div className="flex items-center gap-1.5">
          {overlayFilter !== 'all' && (
            <Button size="sm" variant="ghost" onClick={() => onOverlayFilter('all')}>Clear</Button>
          )}
          {hasConcerns && (
            <SegmentedControl
              aria-label="Finding status"
              size="sm"
              items={STATUS_TABS}
              value={status}
              onValueChange={(next) => onStatus(next as 'open' | 'ignored')}
            />
          )}
        </div>
      </div>

      <CoverageCaveat diagram={diagram} />

      {findings.error && (
        <div className="px-4 pt-3">
          <OwnerSurface variant="inline" surface={findings.error} projectId={projectId} onRetry={findings.retry} />
        </div>
      )}

      {initialLoading ? (
        <div aria-busy="true" className="space-y-3 px-4 py-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-4/5" />
        </div>
      ) : findings.items.length === 0 ? (
        <EmptyState
          size="inline"
          description={status === 'open' ? 'No open findings match this filter.' : 'No findings are currently ignored.'}
        />
      ) : (
        <div className="px-1 py-1.5 md:px-4">
          <FlatList aria-label="Code findings">
            {findings.items.map((f) => <FindingRow key={f.id} finding={f} onSelect={onSelectFinding} />)}
          </FlatList>
        </div>
      )}

      {findings.more && (
        <div className="border-t border-edge px-4 py-2.5">
          <Button size="sm" variant="ghost" loading={findings.loading} onClick={findings.more}>
            Show more ({findings.total - findings.items.length} remaining)
          </Button>
        </div>
      )}
    </>
  );
}

function FindingsOverview({
  projectId,
  diagram,
  scopeId,
  scopeLabel,
  rootMode,
  status,
  overlayFilter,
  findings,
  onRootMode,
  onStatus,
  onOverlayFilter,
  onSelectFinding,
  onSelectConcern,
  onShowArea,
}: {
  readonly projectId: string;
  readonly diagram: ArchifyDiagramView;
  readonly scopeId: string | null;
  readonly scopeLabel: string | null;
  readonly rootMode: 'findings' | 'concerns';
  readonly status: 'open' | 'ignored';
  readonly overlayFilter: OverlayFilter;
  readonly findings: ReturnType<typeof useArchifyFindings>;
  readonly onRootMode: (next: 'findings' | 'concerns') => void;
  readonly onStatus: (next: 'open' | 'ignored') => void;
  readonly onOverlayFilter: (next: OverlayFilter) => void;
  readonly onSelectFinding: (f: ArchifyFinding) => void;
  readonly onSelectConcern: (c: ArchifyConcernView) => void;
  readonly onShowArea: (areaId: string) => void;
}) {
  const concerns = diagram.concerns ?? [];
  const initialLoading = findings.loading && findings.items.length === 0;
  const heading = rootMode === 'concerns'
    ? 'Cross-cutting concerns'
    : scopeLabel ? `${scopeLabel} findings` : 'Code findings';
  const count = rootMode === 'concerns' ? concerns.length : initialLoading ? undefined : findings.total;

  return (
    <div className="flex min-h-0 flex-col">
      <PanelHeader
        title={heading}
        count={count}
        actions={concerns.length > 0 ? (
          <SegmentedControl
            aria-label="Inspector view"
            size="sm"
            items={ROOT_MODES}
            value={rootMode}
            onValueChange={(next) => onRootMode(next as 'findings' | 'concerns')}
          />
        ) : (
          <SegmentedControl
            aria-label="Finding status"
            size="sm"
            items={STATUS_TABS}
            value={status}
            onValueChange={(next) => onStatus(next as 'open' | 'ignored')}
          />
        )}
      />

      <OtherAreas diagram={diagram} onShowArea={onShowArea} />

      {rootMode === 'concerns' ? (
        <ConcernsList concerns={concerns} onSelectConcern={onSelectConcern} />
      ) : (
        <FindingsListBody
          projectId={projectId}
          diagram={diagram}
          scopeId={scopeId}
          status={status}
          overlayFilter={overlayFilter}
          findings={findings}
          hasConcerns={concerns.length > 0}
          onStatus={onStatus}
          onOverlayFilter={onOverlayFilter}
          onSelectFinding={onSelectFinding}
        />
      )}
    </div>
  );
}

export function ArchifyInspector(props: ArchifyInspectorProps) {
  const { projectId, scopeId, revision, selectedBox, selectedEdge, selectedFinding, overlayFilter, onSelectFinding } = props;
  const [rootMode, setRootMode] = useState<'findings' | 'concerns'>('findings');
  const [status, setStatus] = useState<'open' | 'ignored'>('open');
  const targetKind = selectedBox ? 'box' : selectedEdge ? 'edge' : undefined;

  const findings = useArchifyFindings(
    projectId,
    { scopeId, status, category: targetKind ? 'all' : overlayFilter, targetKind, targetId: selectedBox?.id ?? selectedEdge?.id },
    revision,
  );

  if (selectedFinding) {
    return <FindingDetailView {...props} finding={selectedFinding} onBack={() => onSelectFinding(null)} />;
  }
  if (props.selectedConcern) {
    return (
      <ConcernDetailView
        concern={props.selectedConcern}
        diagram={props.diagram}
        explainDisabled={props.explainDisabled}
        onBack={() => props.onSelectConcern(null)}
        onShowArea={props.onShowArea}
        onSelectBox={props.onSelectBox}
        onOpenFile={props.onOpenFile}
        onExplain={props.onExplain}
        onAskLead={props.onAskLead}
      />
    );
  }
  if (selectedBox) return <BoxDetailView {...props} box={selectedBox} findings={findings} />;
  if (selectedEdge) return <EdgeDetailView {...props} edge={selectedEdge} />;

  return (
    <FindingsOverview
      projectId={projectId}
      diagram={props.diagram}
      scopeId={scopeId}
      scopeLabel={props.scopeLabel}
      rootMode={rootMode}
      status={status}
      overlayFilter={overlayFilter}
      findings={findings}
      onRootMode={setRootMode}
      onStatus={setStatus}
      onOverlayFilter={props.onOverlayFilter}
      onSelectFinding={onSelectFinding}
      onSelectConcern={props.onSelectConcern}
      onShowArea={props.onShowArea}
    />
  );
}
