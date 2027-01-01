// Native Relay dark-UI renderer for Archify-compiled @architecture, @sequence, and @workflow Explainer diagrams.
import type { ExplainerDiagram as ExplainerDiagramData } from '@relay-v3/contract';
import { useEffect, useId } from 'react';
import { cn } from '../../ui/cn';
import { Button } from '../relay/Button';
import { PanelHeader, SurfacePanel } from '../relay/Panel';
import { ZoomPanControls, ZoomPanSurface, useZoomPan } from '../relay/ZoomPanSurface';
import { roundedPolylinePath } from './ArchifyCanvas';

export interface ExplainerDiagramProps {
  readonly diagram: ExplainerDiagramData;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly onPickElement: (id: string) => void;
  readonly className?: string;
}

function edgeColor(variant: string | undefined, active: boolean): { readonly stroke: string; readonly dash?: string; readonly marker: string } {
  if (variant === 'destructive') return { stroke: 'var(--destructive)', dash: '6 3', marker: 'destructive' };
  if (variant === 'warning') return { stroke: 'var(--warning)', dash: '4 3', marker: 'warning' };
  if (variant === 'dashed') return { stroke: active ? 'var(--primary)' : 'var(--input)', dash: '4 3', marker: active ? 'primary' : 'default' };
  return { stroke: active ? 'var(--primary)' : 'var(--input)', marker: active ? 'primary' : 'default' };
}

function ArrowDefs({ prefix }: { readonly prefix: string }) {
  return (
    <defs>
      {([
        ['default', 'var(--input)'],
        ['primary', 'var(--primary)'],
        ['destructive', 'var(--destructive)'],
        ['warning', 'var(--warning)'],
      ] as const).map(([key, fill]) => (
        <marker key={key} id={`${prefix}-${key}`} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
          <path d="M 0 1 L 7 4 L 0 7 Z" fill={fill} />
        </marker>
      ))}
    </defs>
  );
}

function ArchitectureSubDiagram({
  diagram,
  activeNodeIds,
  activeEdgeIds,
  onPickElement,
  prefix,
}: {
  readonly diagram: Extract<ExplainerDiagramData, { kind: 'architecture' }>;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly onPickElement: (id: string) => void;
  readonly prefix: string;
}) {
  const [w, h] = diagram.viewBox;
  const hasFocus = activeNodeIds.size > 0 || activeEdgeIds.size > 0;
  return (
    <div className="relative" style={{ width: w, height: h }}>
      {diagram.enclosures.map((enc) => (
        <div
          key={enc.id}
          style={{ left: enc.x, top: enc.y, width: enc.width, height: enc.height }}
          className="pointer-events-none absolute rounded-lg border border-dashed border-hairline bg-background/35"
        >
          <span className="inline-block px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {enc.label}
          </span>
        </div>
      ))}
      <svg width={w} height={h} className="pointer-events-none absolute inset-0 overflow-visible">
        <ArrowDefs prefix={prefix} />
        {diagram.edges.map((edge) => {
          const active = activeEdgeIds.has(edge.id);
          const style = edgeColor(edge.variant, active);
          return (
            <g key={edge.id} style={{ opacity: hasFocus && !active ? 0.25 : 1, transition: 'opacity 140ms ease-out' }}>
              <path
                d={roundedPolylinePath(edge.points)}
                fill="none"
                stroke={style.stroke}
                strokeWidth={active ? 2.8 : 1.6}
                strokeDasharray={style.dash}
                markerEnd={`url(#${prefix}-${style.marker})`}
                className="pointer-events-auto cursor-pointer"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onPickElement(edge.id)}
              />
            </g>
          );
        })}
      </svg>
      {diagram.nodes.map((node) => {
        const active = activeNodeIds.has(node.id);
        return (
          <button
            key={node.id}
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onPickElement(node.id)}
            style={{ left: node.x, top: node.y, width: Math.max(node.width, 136), minHeight: node.height, opacity: hasFocus && !active ? 0.35 : 1 }}
            className={cn(
              'absolute rounded-md border bg-card px-2.5 py-2 text-left transition-all',
              active ? 'border-primary bg-secondary ring-2 ring-primary/40' : 'border-border hover:border-hairline',
            )}
          >
            <span className="block truncate text-xs font-semibold text-foreground">{node.label}</span>
            {node.sublabel && <span className="block truncate text-[11px] text-muted-foreground">{node.sublabel}</span>}
          </button>
        );
      })}
    </div>
  );
}

function WorkflowSubDiagram({
  diagram,
  activeNodeIds,
  activeEdgeIds,
  onPickElement,
  prefix,
}: {
  readonly diagram: Extract<ExplainerDiagramData, { kind: 'workflow' }>;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly onPickElement: (id: string) => void;
  readonly prefix: string;
}) {
  const [w, h] = diagram.viewBox;
  const hasFocus = activeNodeIds.size > 0 || activeEdgeIds.size > 0;
  return (
    <div className="relative" style={{ width: w, height: h }}>
      {diagram.lanes.map((lane) => (
        <div
          key={lane.id}
          style={{ left: 0, top: lane.y, width: w, height: lane.height }}
          className="pointer-events-none absolute flex items-center rounded-md border border-edge bg-background/40"
        >
          <span className="w-28 shrink-0 border-r border-edge px-2.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {lane.label}
          </span>
        </div>
      ))}
      <svg width={w} height={h} className="pointer-events-none absolute inset-0 overflow-visible">
        <ArrowDefs prefix={prefix} />
        {diagram.edges.map((edge) => {
          const active = activeEdgeIds.has(edge.id);
          const style = edgeColor(edge.variant, active);
          return (
            <path
              key={edge.id}
              d={roundedPolylinePath(edge.points)}
              fill="none"
              stroke={style.stroke}
              strokeWidth={active ? 2.8 : 1.6}
              strokeDasharray={style.dash}
              markerEnd={`url(#${prefix}-${style.marker})`}
              style={{ opacity: hasFocus && !active ? 0.25 : 1, transition: 'opacity 140ms ease-out' }}
              className="pointer-events-auto cursor-pointer"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => onPickElement(edge.id)}
            />
          );
        })}
      </svg>
      {diagram.nodes.map((node) => {
        const active = activeNodeIds.has(node.id);
        return (
          <button
            key={node.id}
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onPickElement(node.id)}
            style={{ left: node.x, top: node.y, width: node.width, height: node.height, opacity: hasFocus && !active ? 0.35 : 1 }}
            className={cn(
              'absolute rounded-md border bg-card px-2.5 py-2 text-left transition-all',
              active ? 'border-primary bg-secondary ring-2 ring-primary/40' : 'border-border hover:border-hairline',
            )}
          >
            <span className="block truncate text-xs font-semibold text-foreground">{node.label}</span>
            {node.sublabel && <span className="block truncate text-[11px] text-muted-foreground">{node.sublabel}</span>}
          </button>
        );
      })}
    </div>
  );
}

function SequenceSubDiagram({
  diagram,
  activeNodeIds,
  activeEdgeIds,
  onPickElement,
  prefix,
}: {
  readonly diagram: Extract<ExplainerDiagramData, { kind: 'sequence' }>;
  readonly activeNodeIds: ReadonlySet<string>;
  readonly activeEdgeIds: ReadonlySet<string>;
  readonly onPickElement: (id: string) => void;
  readonly prefix: string;
}) {
  const [w, h] = diagram.viewBox;
  const hasFocus = activeNodeIds.size > 0 || activeEdgeIds.size > 0;
  return (
    <div className="relative" style={{ width: w, height: h }}>
      <svg width={w} height={h} className="pointer-events-none absolute inset-0 overflow-visible">
        <ArrowDefs prefix={prefix} />
        {diagram.participants.map((p) => (
          <line
            key={`life-${p.id}`}
            x1={p.lifelineX}
            y1={p.lifelineTop}
            x2={p.lifelineX}
            y2={p.lifelineBottom}
            stroke="var(--hairline)"
            strokeWidth={1.5}
            strokeDasharray="4 4"
          />
        ))}
        {diagram.messages.map((msg) => {
          const active = activeEdgeIds.has(msg.id);
          const color = active ? 'var(--primary)' : 'var(--input)';
          const marker = active ? 'primary' : 'default';
          const path = msg.kind === 'self'
            ? `M ${msg.fromX} ${msg.y - 8} L ${msg.fromX + 38} ${msg.y - 8} L ${msg.fromX + 38} ${msg.y + 12} L ${msg.toX} ${msg.y + 12}`
            : `M ${msg.fromX} ${msg.y} L ${msg.toX} ${msg.y}`;
          return (
            <g key={msg.id} style={{ opacity: hasFocus && !active ? 0.3 : 1, transition: 'opacity 140ms ease-out' }}>
              <path
                d={path}
                fill="none"
                stroke={color}
                strokeWidth={active ? 2.6 : 1.6}
                strokeDasharray={msg.kind === 'return' ? '5 3' : undefined}
                markerEnd={`url(#${prefix}-${marker})`}
                className="pointer-events-auto cursor-pointer"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => onPickElement(msg.id)}
              />
            </g>
          );
        })}
      </svg>

      {diagram.participants.map((p) => {
        const active = activeNodeIds.has(p.id);
        return (
          <button
            key={p.id}
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onPickElement(p.id)}
            style={{ left: p.x, top: p.y, width: p.width, height: p.height, opacity: hasFocus && !active ? 0.45 : 1 }}
            className={cn(
              'absolute rounded-md border bg-card px-2 py-1.5 text-center transition-all',
              active ? 'border-primary bg-secondary ring-2 ring-primary/40' : 'border-border hover:border-hairline',
            )}
          >
            <span className="block truncate text-xs font-semibold text-foreground">{p.label}</span>
            {p.sublabel && <span className="block truncate text-[10px] text-muted-foreground">{p.sublabel}</span>}
          </button>
        );
      })}

      {diagram.messages.map((msg) => {
        const active = activeEdgeIds.has(msg.id);
        const midX = msg.kind === 'self' ? msg.fromX + 42 : (msg.fromX + msg.toX) / 2;
        return (
          <button
            key={`lbl-${msg.id}`}
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => onPickElement(msg.id)}
            style={{ left: midX, top: msg.y - 14, transform: 'translate(-50%, -50%)', opacity: hasFocus && !active ? 0.35 : 1 }}
            className={cn(
              'absolute rounded-sm border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              active
                ? 'border-primary bg-selection text-foreground'
                : 'border-edge bg-composer text-muted-foreground hover:text-foreground',
            )}
          >
            {msg.label}
          </button>
        );
      })}
    </div>
  );
}

function explainerBounds(diagram: ExplainerDiagramData) {
  if (diagram.kind === 'architecture') {
    const rects = [...diagram.enclosures, ...diagram.nodes];
    if (rects.length > 0) {
      const minX = Math.min(...rects.map((r) => r.x));
      const minY = Math.min(...rects.map((r) => r.y));
      const maxX = Math.max(...rects.map((r) => r.x + r.width));
      const maxY = Math.max(...rects.map((r) => r.y + r.height));
      return { minX, minY, width: Math.max(120, maxX - minX), height: Math.max(120, maxY - minY) };
    }
  }
  return { minX: 0, minY: 0, width: diagram.viewBox[0], height: diagram.viewBox[1] };
}

export function ExplainerDiagram({ diagram, activeNodeIds, activeEdgeIds, onPickElement, className }: ExplainerDiagramProps) {
  const controller = useZoomPan();
  const prefix = useId().replace(/:/g, '');
  const bounds = explainerBounds(diagram);
  const fit = () => controller.fitToBox(bounds.width, bounds.height, 20, bounds.minX, bounds.minY, true);
  useEffect(() => {
    controller.fitToBox(bounds.width, bounds.height, 20, bounds.minX, bounds.minY, false);
  }, [controller.fitToBox, controller.surfaceSize.width, controller.surfaceSize.height, bounds.minX, bounds.minY, bounds.width, bounds.height]);
  useEffect(() => {
    controller.fitToBox(bounds.width, bounds.height, 20, bounds.minX, bounds.minY, true);
  }, [controller.fitToBox, diagram.kind, bounds.minX, bounds.minY, bounds.width, bounds.height]);
  const title = diagram.kind === 'sequence'
    ? 'Call order'
    : diagram.kind === 'workflow'
      ? 'Step-by-step flow'
      : 'Module map';
  return (
    <SurfacePanel
      flush
      className={cn('min-h-72 w-full flex-1 bg-sidebar', className)}
      bodyClassName="relative flex min-h-0 flex-1 flex-col"
      header={(
        <PanelHeader
          title={title}
          actions={(
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={fit}>Fit</Button>
              <ZoomPanControls controller={controller} />
            </div>
          )}
        />
      )}
    >
      <div
        className="relative flex-1 overflow-hidden bg-sidebar"
        style={{ backgroundImage: 'radial-gradient(color-mix(in srgb, var(--foreground) 4.5%, transparent) 1px, transparent 1px)', backgroundSize: '24px 24px' }}
      >
        <ZoomPanSurface controller={controller}>
          {diagram.kind === 'architecture' && (
            <ArchitectureSubDiagram diagram={diagram} activeNodeIds={activeNodeIds} activeEdgeIds={activeEdgeIds} onPickElement={onPickElement} prefix={prefix} />
          )}
          {diagram.kind === 'workflow' && (
            <WorkflowSubDiagram diagram={diagram} activeNodeIds={activeNodeIds} activeEdgeIds={activeEdgeIds} onPickElement={onPickElement} prefix={prefix} />
          )}
          {diagram.kind === 'sequence' && (
            <SequenceSubDiagram diagram={diagram} activeNodeIds={activeNodeIds} activeEdgeIds={activeEdgeIds} onPickElement={onPickElement} prefix={prefix} />
          )}
        </ZoomPanSurface>
      </div>
    </SurfacePanel>
  );
}
