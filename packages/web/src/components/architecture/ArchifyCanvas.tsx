// Native dark-UI System Architecture box-and-arrows canvas rendering Archify's exact compiled coordinates.
import type {
  ArchifyBox,
  ArchifyConcernView,
  ArchifyDiagramView,
  ArchifyFindingCategory,
  ArchifyRoute,
} from '@relay-v3/contract';
import { Fragment, useEffect, useId, useMemo, useState } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { Icon, type IconName } from '../relay/Icon';
import { PanelToolbar } from '../relay/Panel';
import { SegmentedControl } from '../relay/SegmentedControl';
import { StatusIcon } from '../relay/Status';
import { ZoomPanControls, ZoomPanSurface, useZoomPan } from '../relay/ZoomPanSurface';

export type OverlayFilter = 'all' | ArchifyFindingCategory;

export interface ScopeCrumb {
  readonly id: string;
  readonly label: string;
}

export interface ArchifyCanvasProps {
  readonly diagram: ArchifyDiagramView;
  readonly scopeId: string | null;
  readonly scopeTrail: readonly ScopeCrumb[];
  readonly selectedBoxId: string | null;
  readonly selectedEdgeId: string | null;
  readonly activeConcern: ArchifyConcernView | null;
  readonly overlayFilter: OverlayFilter;
  readonly driftMode: boolean;
  readonly loading: boolean;
  readonly onSelectBox: (box: ArchifyBox) => void;
  readonly onDrillInto: (box: ArchifyBox) => void;
  readonly onNavigateScope: (index: number | null) => void;
  readonly onSelectEdge: (route: ArchifyRoute) => void;
  readonly onClearSelection: () => void;
  readonly onClearFocus: () => void;
  readonly onDriftMode: (next: boolean) => void;
  readonly onOpenMobileInspector?: () => void;
}

const KIND_ICON: Readonly<Record<ArchifyBox['kind'], IconName>> = {
  frontend: 'app-window',
  backend: 'server',
  database: 'database',
  cloud: 'layers',
  security: 'shield',
  messagebus: 'workflow',
  external: 'globe',
};

const KIND_ACCENT: Readonly<Record<ArchifyBox['kind'], string>> = {
  frontend: 'var(--series-2)',
  backend: 'var(--series-1)',
  database: 'var(--series-4)',
  cloud: 'var(--primary)',
  security: 'var(--warning)',
  messagebus: 'var(--series-5)',
  external: 'var(--series-3)',
};

const DRIFT_ITEMS = [
  { value: 'all', label: 'All' },
  { value: 'changed', label: 'Changed' },
] as const;

/** Converts orthogonal polyline waypoints into a crisp rounded SVG path. */
export function roundedPolylinePath(points: readonly (readonly [number, number])[], radius = 8): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0]![0]} ${points[0]![1]}`;
  if (points.length === 2) return `M ${points[0]![0]} ${points[0]![1]} L ${points[1]![0]} ${points[1]![1]}`;

  const parts: string[] = [`M ${points[0]![0]} ${points[0]![1]}`];
  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;
    const d1 = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
    const d2 = Math.hypot(next[0] - curr[0], next[1] - curr[1]);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 0.5) {
      parts.push(`L ${curr[0]} ${curr[1]}`);
      continue;
    }
    const ax = curr[0] - ((curr[0] - prev[0]) / d1) * r;
    const ay = curr[1] - ((curr[1] - prev[1]) / d1) * r;
    const bx = curr[0] + ((next[0] - curr[0]) / d2) * r;
    const by = curr[1] + ((next[1] - curr[1]) / d2) * r;
    parts.push(`L ${ax.toFixed(1)} ${ay.toFixed(1)} Q ${curr[0]} ${curr[1]} ${bx.toFixed(1)} ${by.toFixed(1)}`);
  }
  const last = points[points.length - 1]!;
  parts.push(`L ${last[0]} ${last[1]}`);
  return parts.join(' ');
}

function boxMatchesFilter(box: ArchifyBox, filter: OverlayFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'import_cycle') return (box.importCycleCount ?? 0) > 0;
  if (filter === 'cycle') return box.cycleCount > 0;
  if (filter === 'boundary') return box.boundaryCount > 0;
  if (filter === 'stable_dependency') return (box.stableViolationCount ?? 0) > 0;
  if (filter === 'duplicate') return (box.duplicateCount ?? 0) > 0;
  if (filter === 'hotspot') return box.hotspotCount > 0;
  if (filter === 'uncovered') return box.uncovered;
  return box.findingsCount > 0;
}

function routeMatchesFilter(route: ArchifyRoute, filter: OverlayFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'import_cycle') return route.kind === 'import_cycle';
  if (filter === 'cycle') return route.kind === 'cycle' || route.kind === 'import_cycle';
  if (filter === 'boundary') return route.kind === 'boundary';
  if (filter === 'stable_dependency') return route.kind === 'stable_violation';
  return false;
}

const ROUTE_STYLE: Readonly<Record<ArchifyRoute['kind'], { readonly color: string; readonly dash?: string; readonly base: number; readonly lit: number }>> = {
  boundary: { color: 'var(--destructive)', base: 2.2, lit: 2.8 },
  import_cycle: { color: 'var(--destructive)', dash: '6 4', base: 2.2, lit: 2.8 },
  cycle: { color: 'var(--warning)', dash: '5 4', base: 2, lit: 2.6 },
  stable_violation: { color: 'var(--warning)', dash: '2 4', base: 1.9, lit: 2.5 },
  undrawn: { color: 'var(--info)', dash: '2 3', base: 1.5, lit: 2.4 },
  dependency: { color: 'var(--input)', base: 1.5, lit: 2.5 },
};

function routeStroke(route: ArchifyRoute, highlighted: boolean): { readonly color: string; readonly dash?: string; readonly width: number } {
  const s = ROUTE_STYLE[route.kind];
  const color = route.kind === 'dependency' && highlighted ? 'var(--primary)' : s.color;
  return { color, ...(s.dash ? { dash: s.dash } : {}), width: highlighted ? s.lit : s.base };
}

function markerKeyOf(kind: ArchifyRoute['kind'], isLit: boolean): string {
  if (kind === 'boundary' || kind === 'import_cycle') return 'destructive';
  if (kind === 'cycle' || kind === 'stable_violation') return 'warning';
  if (kind === 'undrawn') return 'info';
  return isLit ? 'primary' : 'default';
}

function ScopeBreadcrumbs({
  scopeTrail,
  shown,
  total,
  onNavigateScope,
}: {
  readonly scopeTrail: readonly ScopeCrumb[];
  readonly shown: number;
  readonly total: number;
  readonly onNavigateScope: (index: number | null) => void;
}) {
  if (scopeTrail.length === 0) {
    return (
      <>
        <span className="truncate text-xs font-semibold text-foreground">System overview</span>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {total > shown ? `${shown} of ${total} packages shown` : `${total} ${total === 1 ? 'package' : 'packages'}`}
        </span>
      </>
    );
  }
  return (
    <>
      <Button size="sm" variant="ghost" icon="arrow-left" className="shrink-0" onClick={() => onNavigateScope(null)}>
        System overview
      </Button>
      {scopeTrail.map((crumb, idx) => (
        <Fragment key={crumb.id}>
          <Icon name="chevron-right" size={12} className="shrink-0 text-muted-foreground/60" />
          {idx === scopeTrail.length - 1 ? (
            <span className="truncate text-xs font-semibold text-foreground">{crumb.label}</span>
          ) : (
            <Button size="sm" variant="ghost" className="shrink-0" onClick={() => onNavigateScope(idx)}>
              {crumb.label}
            </Button>
          )}
        </Fragment>
      ))}
      {total > shown && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{shown} of {total} modules shown</span>}
    </>
  );
}

function CanvasLocationBar({
  diagram,
  scopeTrail,
  driftMode,
  loading,
  onNavigateScope,
  onClearFocus,
  onDriftMode,
  onOpenMobileInspector,
}: Pick<
  ArchifyCanvasProps,
  'diagram' | 'scopeTrail' | 'driftMode' | 'loading' | 'onNavigateScope' | 'onClearFocus' | 'onDriftMode' | 'onOpenMobileInspector'
>) {
  const focusLabel = diagram.focusId
    ? (diagram.boxes.find((b) => b.id === diagram.focusId)?.label ?? diagram.focusId)
    : null;
  const hasDrift = Boolean(diagram.drift && (diagram.drift.newEdges > 0 || diagram.drift.newFindings > 0));

  return (
    <PanelToolbar role="toolbar" aria-label="Architecture map navigation" className="h-11 flex-nowrap gap-2 px-3 py-0">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <ScopeBreadcrumbs
          scopeTrail={scopeTrail}
          shown={diagram.boxes.length}
          total={diagram.stats.areas ?? diagram.boxes.length}
          onNavigateScope={onNavigateScope}
        />
        {loading && <Icon name="loader-circle" size={14} className="ml-1 shrink-0 animate-spin text-muted-foreground" />}
        {focusLabel && (
          <Button size="sm" variant="ghost" icon="x" className="ml-1 shrink-0" onClick={onClearFocus}>
            Only {focusLabel}
          </Button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {hasDrift && (
          <SegmentedControl
            aria-label="Change filter"
            size="sm"
            items={DRIFT_ITEMS}
            value={driftMode ? 'changed' : 'all'}
            onValueChange={(v) => onDriftMode(v === 'changed')}
          />
        )}
        {onOpenMobileInspector && (
          <Button size="sm" icon="panel-right" className="lg:hidden" onClick={onOpenMobileInspector}>Details</Button>
        )}
      </div>
    </PanelToolbar>
  );
}

function boxSeverityOf(box: ArchifyBox): 'error' | 'warning' | 'info' | null {
  if (box.health === 'error' || box.boundaryCount > 0 || (box.importCycleCount ?? 0) > 0) return 'error';
  if (box.health === 'warning' || box.cycleCount > 0 || (box.duplicateCount ?? 0) > 0 || (box.stableViolationCount ?? 0) > 0) return 'warning';
  if (box.hotspotCount > 0) return 'info';
  return null;
}

function BoxStatusDot({ box }: { readonly box: ArchifyBox }) {
  const sev = boxSeverityOf(box);
  if (sev === 'error') return <span title="Architecture error in this area" className="size-2 shrink-0 rounded-full bg-destructive" />;
  if (sev === 'warning') return <span title="Architecture warning in this area" className="size-2 shrink-0 rounded-full bg-warning" />;
  if (sev === 'info') return <span title="Complex function in this area" className="size-2 shrink-0 rounded-full bg-info" />;
  return null;
}

function boxToneClass(box: ArchifyBox, isSelected: boolean, inConcern: boolean): string {
  if (isSelected) return 'border-primary ring-2 ring-primary/25';
  if (inConcern) return 'border-primary/70 ring-1 ring-primary/25';
  const sev = boxSeverityOf(box);
  if (sev === 'error') return 'border-edge border-l-2 border-l-destructive hover:border-destructive/60';
  if (sev === 'warning') return 'border-edge border-l-2 border-l-warning hover:border-warning/60';
  return 'border-edge hover:border-foreground/30';
}

function routeTouchesConcern(route: ArchifyRoute, concernBoxes: ReadonlySet<string> | null, bypassEdges: ReadonlySet<string> | null): boolean {
  if (!concernBoxes) return false;
  return Boolean(bypassEdges?.has(route.id)) || (concernBoxes.has(route.from) && concernBoxes.has(route.to));
}

function routeDimmed(
  route: ArchifyRoute,
  touchesBox: boolean,
  touchesConcern: boolean,
  activeBox: string | null,
  activeEdge: string | null,
  concernActive: boolean,
  driftMode: boolean,
  overlayFilter: OverlayFilter,
  isSelected: boolean,
): boolean {
  if (activeBox !== null && !touchesBox) return true;
  if (activeEdge !== null && activeEdge !== route.id) return true;
  if (concernActive && !touchesConcern) return true;
  if (driftMode && !route.isNew) return true;
  return overlayFilter !== 'all' && !routeMatchesFilter(route, overlayFilter) && !isSelected;
}

function routeVisualState(
  route: ArchifyRoute,
  selectedEdgeId: string | null,
  hoveredEdgeId: string | null,
  activeBox: string | null,
  activeEdge: string | null,
  overlayFilter: OverlayFilter,
  driftMode: boolean,
  concernBoxes: ReadonlySet<string> | null,
  concernBypassEdges: ReadonlySet<string> | null,
) {
  const isSelected = route.id === selectedEdgeId;
  const touchesBox = activeBox !== null && (route.from === activeBox || route.to === activeBox);
  const touchesConcern = routeTouchesConcern(route, concernBoxes, concernBypassEdges);
  const isLit = isSelected || route.id === hoveredEdgeId || touchesBox || touchesConcern;
  const dim = routeDimmed(route, touchesBox, touchesConcern, activeBox, activeEdge, concernBoxes !== null, driftMode, overlayFilter, isSelected);
  return { isLit, dim, markerKey: markerKeyOf(route.kind, isLit) };
}

function isBoxDimmed(input: {
  readonly box: ArchifyBox;
  readonly isSelected: boolean;
  readonly activeBox: string | null;
  readonly activeEdge: string | null;
  readonly connectedBoxIds: ReadonlySet<string>;
  readonly concernBoxes: ReadonlySet<string> | null;
  readonly driftMode: boolean;
  readonly overlayFilter: OverlayFilter;
}): boolean {
  const { box, isSelected, activeBox, activeEdge, connectedBoxIds, concernBoxes, driftMode, overlayFilter } = input;
  if (isSelected) return false;
  if ((activeBox !== null || activeEdge !== null) && !connectedBoxIds.has(box.id)) return true;
  if (concernBoxes !== null && !concernBoxes.has(box.id)) return true;
  if (driftMode && !box.isNew) return true;
  return overlayFilter !== 'all' && !boxMatchesFilter(box, overlayFilter);
}

const ROUTE_LEGEND: readonly {
  readonly kind: ArchifyRoute['kind'];
  readonly label: string;
  readonly textClass?: string;
  readonly swatchClass: string;
}[] = [
  { kind: 'dependency', label: 'Dependency', swatchClass: 'h-0.5 w-4 bg-input' },
  { kind: 'cycle', label: 'Circular dependency', textClass: 'text-warning', swatchClass: 'h-0.5 w-4 border-t-2 border-dashed border-warning' },
  { kind: 'stable_violation', label: 'Unstable dependency', textClass: 'text-warning', swatchClass: 'h-0.5 w-4 border-t-2 border-dotted border-warning' },
  { kind: 'import_cycle', label: 'Runtime import cycle', textClass: 'text-destructive', swatchClass: 'h-0.5 w-4 border-t-2 border-dashed border-destructive' },
  { kind: 'boundary', label: 'Boundary violation', textClass: 'text-destructive', swatchClass: 'h-0.5 w-4 bg-destructive' },
];

const BOX_LEGEND: readonly { readonly sev: 'error' | 'warning' | 'info'; readonly label: string; readonly dotClass: string }[] = [
  { sev: 'error', label: 'Errors inside', dotClass: 'bg-destructive' },
  { sev: 'warning', label: 'Findings inside', dotClass: 'bg-warning' },
  { sev: 'info', label: 'Complex functions inside', dotClass: 'bg-info' },
];

function CanvasLegend({ diagram }: { readonly diagram: ArchifyDiagramView }) {
  const routeKinds = new Set(diagram.routes.map((r) => r.kind));
  const boxSevs = new Set(diagram.boxes.map((b) => boxSeverityOf(b)));
  const visibleRoutes = ROUTE_LEGEND.filter((item) => routeKinds.has(item.kind));
  const visibleBoxes = BOX_LEGEND.filter((item) =>
    boxSevs.has(item.sev) && (item.sev !== 'info' || (!boxSevs.has('error') && !boxSevs.has('warning'))),
  );
  const canDrill = diagram.boxes.some((b) => (b.childCount ?? 0) > 0);
  if (visibleRoutes.length === 0 && visibleBoxes.length === 0 && !canDrill) return null;

  return (
    <div className="pointer-events-none absolute bottom-3 left-3 hidden flex-wrap items-center gap-3 rounded-md border border-edge bg-popover/90 px-2.5 py-1.5 text-[11px] text-muted-foreground shadow-sm backdrop-blur-sm md:flex">
      {visibleRoutes.map((item) => (
        <span key={item.kind} className={cn('inline-flex items-center gap-1.5', item.textClass)}>
          <span className={cn('inline-block', item.swatchClass)} /> {item.label}
        </span>
      ))}
      {visibleBoxes.map((item) => (
        <span key={item.sev} className="inline-flex items-center gap-1.5">
          <span className={cn('size-2 rounded-full', item.dotClass)} /> {item.label}
        </span>
      ))}
      {canDrill && (
        <span className="text-muted-foreground/80">
          {diagram.scopeId ? 'Double-click a module to view contents' : 'Double-click a package to view modules'}
        </span>
      )}
    </div>
  );
}

function diagramLoadingLabel(
  scopeTrail: readonly ScopeCrumb[],
  scopeId: string | null,
  diagramScopeId: string | null | undefined,
): string {
  if ((diagramScopeId ?? null) !== (scopeId ?? null)) {
    const target = scopeTrail[scopeTrail.length - 1];
    return target ? `Loading ${target.label} modules…` : 'Loading system overview…';
  }
  return 'Updating diagram…';
}

/** Interactive dark-UI System Architecture map powered by Archify's compiled box-and-arrows geometry. */
export function ArchifyCanvas(props: ArchifyCanvasProps) {
  const {
    diagram,
    scopeId,
    scopeTrail,
    selectedBoxId,
    selectedEdgeId,
    activeConcern,
    overlayFilter,
    driftMode,
    loading,
    onSelectBox,
    onDrillInto,
    onSelectEdge,
    onClearSelection,
  } = props;
  const isTransitioning = loading || (diagram.scopeId ?? null) !== (scopeId ?? null);
  const markerPrefix = useId().replace(/:/g, '');
  const [hoveredBoxId, setHoveredBoxId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [vbWidth, vbHeight] = diagram.viewBox;

  const controller = useZoomPan();
  const { fitToBox } = controller;
  const fit = () => fitToBox(vbWidth, vbHeight, 28);

  useEffect(() => {
    const id = requestAnimationFrame(() => fitToBox(vbWidth, vbHeight, 28));
    return () => cancelAnimationFrame(id);
  }, [fitToBox, vbWidth, vbHeight, diagram.scopeId, diagram.focusId]);

  const activeBox = hoveredBoxId ?? selectedBoxId;
  const activeEdge = hoveredEdgeId ?? selectedEdgeId;

  const connectedBoxIds = useMemo(() => {
    const set = new Set<string>();
    if (activeBox) {
      set.add(activeBox);
      for (const r of diagram.routes) {
        if (r.from === activeBox) set.add(r.to);
        if (r.to === activeBox) set.add(r.from);
      }
    }
    if (activeEdge) {
      const e = diagram.routes.find((r) => r.id === activeEdge);
      if (e) { set.add(e.from); set.add(e.to); }
    }
    return set;
  }, [activeBox, activeEdge, diagram.routes]);

  const concernBoxes = useMemo(() => {
    if (!activeConcern) return null;
    return new Set([...activeConcern.ownerBoxIds, ...activeConcern.participatingBoxIds]);
  }, [activeConcern]);
  const concernBypassEdges = useMemo(
    () => (activeConcern ? new Set(activeConcern.bypassEdgeIds) : null),
    [activeConcern],
  );

  return (
    <section aria-label="System Architecture diagram" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <CanvasLocationBar {...props} />
      <div
        className="relative min-h-72 flex-1 overflow-hidden bg-sidebar"
        style={{ backgroundImage: 'radial-gradient(color-mix(in srgb, var(--foreground) 4.5%, transparent) 1px, transparent 1px)', backgroundSize: '24px 24px' }}
      >
        <div className={cn('h-full w-full transition-opacity duration-150', isTransitioning && 'pointer-events-none opacity-35')}>
        <ZoomPanSurface controller={controller}>
          <div
            className="relative"
            style={{ width: vbWidth, height: vbHeight }}
            onClick={(event) => {
              if (event.target === event.currentTarget) onClearSelection();
            }}
          >
            {diagram.enclosures.map((enc) => (
              <div
                key={enc.id}
                style={{ left: enc.x, top: enc.y, width: enc.width, height: enc.height }}
                className="pointer-events-none absolute rounded-lg border border-dashed border-hairline bg-background/35"
              >
                <span className="inline-block rounded-br-md rounded-tl-lg border-b border-r border-edge bg-card/85 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {enc.label}
                </span>
              </div>
            ))}

            <svg width={vbWidth} height={vbHeight} className="pointer-events-none absolute inset-0 overflow-visible">
              <defs>
                {([
                  ['default', 'var(--input)'],
                  ['primary', 'var(--primary)'],
                  ['destructive', 'var(--destructive)'],
                  ['warning', 'var(--warning)'],
                  ['info', 'var(--info)'],
                ] as const).map(([key, fill]) => (
                  <marker
                    key={key}
                    id={`${markerPrefix}-${key}`}
                    markerWidth="8"
                    markerHeight="8"
                    refX="7"
                    refY="4"
                    orient="auto"
                    markerUnits="userSpaceOnUse"
                  >
                    <path d="M 0 1 L 7 4 L 0 7 Z" fill={fill} />
                  </marker>
                ))}
              </defs>

              {diagram.routes.map((route) => {
                const { isLit, dim, markerKey } = routeVisualState(
                  route, selectedEdgeId, hoveredEdgeId, activeBox, activeEdge, overlayFilter, driftMode, concernBoxes, concernBypassEdges,
                );
                const style = routeStroke(route, isLit);
                const d = roundedPolylinePath(route.points);

                return (
                  <g key={route.id} style={{ opacity: dim ? 0.18 : 1, transition: 'opacity 140ms ease-out' }}>
                    <path
                      d={d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={14}
                      className="pointer-events-auto cursor-pointer"
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseEnter={() => setHoveredEdgeId(route.id)}
                      onMouseLeave={() => setHoveredEdgeId((prev) => (prev === route.id ? null : prev))}
                      onClick={(e) => { e.stopPropagation(); onSelectEdge(route); }}
                    />
                    <path
                      d={d}
                      fill="none"
                      stroke={style.color}
                      strokeWidth={style.width}
                      strokeDasharray={style.dash}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      markerEnd={`url(#${markerPrefix}-${markerKey})`}
                    />
                  </g>
                );
              })}
            </svg>

            {diagram.boxes.map((box) => {
              const isSelected = box.id === selectedBoxId;
              const inConcern = Boolean(concernBoxes?.has(box.id));
              const dim = isBoxDimmed({ box, isSelected, activeBox, activeEdge, connectedBoxIds, concernBoxes, driftMode, overlayFilter });
              const canOpen = (box.childCount ?? 0) > 0;
              const subtitle = box.plainRole
                ? box.plainRole
                : `${box.fileCount} ${box.fileCount === 1 ? 'file' : 'files'}${canOpen ? ` · ${box.childCount} modules` : ''}`;

              return (
                <button
                  key={box.id}
                  type="button"
                  aria-pressed={isSelected}
                  onPointerDown={(e) => e.stopPropagation()}
                  onMouseEnter={() => setHoveredBoxId(box.id)}
                  onMouseLeave={() => setHoveredBoxId((prev) => (prev === box.id ? null : prev))}
                  onClick={(e) => { e.stopPropagation(); onSelectBox(box); }}
                  onDoubleClick={(e) => {
                    if (!canOpen) return;
                    e.stopPropagation();
                    onDrillInto(box);
                  }}
                  style={{ left: box.x, top: box.y, width: box.width, height: box.height, opacity: dim ? 0.25 : 1 }}
                  className={cn(
                    'absolute flex cursor-pointer items-center gap-2.5 rounded-md border bg-card px-3 py-2 text-left shadow-sm transition-all',
                    boxToneClass(box, isSelected, inConcern),
                  )}
                >
                  <span
                    className="flex size-7 shrink-0 items-center justify-center rounded-sm bg-background/80"
                    style={{ color: KIND_ACCENT[box.kind] }}
                  >
                    <Icon name={KIND_ICON[box.kind]} size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold text-foreground">{box.label}</span>
                      <BoxStatusDot box={box} />
                    </div>
                    <span className="block truncate text-[11px] text-muted-foreground">{subtitle}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </ZoomPanSurface>
        </div>

        {isTransitioning && (
          <div
            role="status"
            aria-live="polite"
            className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/35 backdrop-blur-[1px]"
          >
            <div className="flex items-center gap-2.5 rounded-lg border border-edge bg-popover/95 px-4 py-2.5 shadow-md">
              <StatusIcon tone="building" size={16} />
              <span className="text-xs font-medium text-foreground">
                {diagramLoadingLabel(scopeTrail, scopeId, diagram.scopeId)}
              </span>
            </div>
          </div>
        )}

        <CanvasLegend diagram={diagram} />

        <div className="absolute right-3 bottom-3 flex items-center gap-0.5 rounded-md border border-edge bg-popover/90 px-1.5 py-1 shadow-sm backdrop-blur-sm">
          <Button size="sm" variant="ghost" onClick={fit}>Fit</Button>
          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-hairline" />
          <ZoomPanControls controller={controller} />
        </div>
      </div>
    </section>
  );
}
