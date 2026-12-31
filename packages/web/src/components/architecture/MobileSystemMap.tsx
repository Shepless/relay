import type { AuditConcern, AuditLayout } from '@relay-v3/contract';
import { useId, useLayoutEffect, useRef } from 'react';
import { cn } from '../../ui/cn';
import { Badge } from '../relay/Badge';
import { Button } from '../relay/Button';
import { initialOffset, type layeredLayout } from './layered-layout';

type Drawing = ReturnType<typeof layeredLayout>;
type Route = Drawing['paths'][number];
export interface DiagramProps {
  drawing: Drawing;
  measured: boolean;
  focusId: string | null;
  selectedId?: string | null;
  concern?: AuditConcern | null;
  highlightedIds?: ReadonlySet<string>;
  onSelect: (ref: { type: 'module' | 'edge'; id: string }) => void;
  onPort: (port: AuditLayout['ports'][number]) => void;
  onFocus: (id: string | null) => void;
  onMeasure: (sizes: Map<string, number>) => void;
}

function tone({ bypass, wrong }: Route['label']) {
  return bypass ? 'text-destructive' : wrong ? 'text-warning' : 'text-muted-foreground';
}

function issues(n: number) {
  return n === 1 ? '1 issue' : n + ' issues';
}

function connection({ from, to, label }: Route) {
  return `${from.label} → ${label.destination ?? to.label} · ${label.text} · ${issues(label.edge.overlay.issueCount)}`;
}

function warnings(item: { boundaryBreakCount: number | null; pureViolationCount: number | null }) {
  return <>
    {!!item.boundaryBreakCount && <span className="text-destructive">{item.boundaryBreakCount === 1 ? '1 boundary break' : item.boundaryBreakCount + ' boundary breaks'}</span>}
    {!!item.pureViolationCount && <span className="text-warning">Wrong layer · {item.pureViolationCount}</span>}
  </>;
}

/** Both viewports use the same measured buttons and directed paths. */
export function SystemDiagram({ drawing, onSelect, onMeasure, onPort, focusId, selectedId, highlightedIds, concern }: DiagramProps) {
  const root = useRef<HTMLDivElement>(null);
  const marker = useId();
  useLayoutEffect(() => {
    if (!root.current || typeof ResizeObserver === 'undefined') return;
    const sizes = new Map<string, number>();
    const observer = new ResizeObserver(entries => {
      for (const { target } of entries) {
        const element = target as HTMLElement;
        sizes.set(element.dataset.measure!, element.offsetHeight);
      }
      onMeasure(new Map(sizes));
    });
    root.current.querySelectorAll('[data-measure]').forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [drawing.boxes, onMeasure]);

  const linked = new Set([...(concern?.moduleIds.items ?? []), ...(concern?.edgeIds.items ?? [])]);
  const description = (id: string) => linked.has(id) ? 'Shared concern · ' + concern?.label : undefined;
  const active = (id: string) => id === selectedId || id === focusId || linked.has(id) || highlightedIds?.has(id);
  const routes = new Map(drawing.paths.map(path => [path.label.edge.id, path]));
  return <div ref={root} className="pointer-events-none relative max-md:mx-auto text-xs wrap-anywhere" style={{ width: drawing.width, height: drawing.height }}>
    {drawing.bands.map(({ layer, y }) => <h3 key={layer.id} style={{ top: y, paddingLeft: drawing.left }}
      className="absolute inset-x-0 border-t border-edge pt-1 font-semibold tracking-wide text-muted-foreground uppercase">{layer.label}</h3>)}
    <svg aria-hidden="true" width={drawing.width} height={drawing.height} className="absolute inset-0">
      {drawing.paths.map(({ points, label }) => {
        const id = label.edge.id;
        const lit = active(id) || selectedId === label.edge.fromId || selectedId === label.edge.toId;
        const strokeWidth = lit ? 3 : 1.6;
        const pointsText = points.map(p => p.x + ',' + p.y).join(' ');
        return <g key={id} className={cn(tone(label), lit && !label.bypass && !label.wrong && 'text-primary')}>
          <marker id={marker + id} markerWidth="8" markerHeight="8" refX="8" refY="4" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0 0L8 4L0 8Z" fill="currentColor" />
          </marker>
          <polyline points={pointsText} fill="none" stroke="currentColor"
            strokeWidth={strokeWidth} strokeDasharray={label.bypass ? '6 3' : label.wrong ? '2 2' : undefined}
            markerEnd={`url(#${marker + id})`} className="nopan pointer-events-auto cursor-pointer"
            onClick={() => onSelect({ type: 'edge', id })} />
          {label.bypass && label.wrong && <path d={'M' + pointsText} className="text-warning" fill="none"
            stroke="currentColor" strokeWidth={strokeWidth} pointerEvents="none" strokeDasharray="0 6 3 0" />}
        </g>;
      })}
    </svg>
    {drawing.boxes.map(({ node, x, y, width, more, labels, minHeight }) => {
      const { overlay, paths } = node;
      return <div key={node.id}>
        <div data-measure={node.id} style={{ top: y, left: x, width, minHeight }}
          className={cn('nopan pointer-events-auto absolute rounded-lg border border-hairline bg-card shadow-sm',
            node.uncovered && 'border-dashed border-warning', active(node.id) && 'ring-2 ring-primary')}>
          <button type="button" aria-description={description(node.id)} aria-pressed={selectedId === node.id} onClick={() => onSelect({ type: 'module', id: node.id })}
            className="block min-h-11 w-full rounded-lg px-3 py-2 text-left hover:bg-secondary">
            <span className="flex flex-wrap items-center justify-between gap-1">
              <strong className="min-w-0 text-sm">{node.label}</strong>
              {!!overlay.issueCount && <Badge>{issues(overlay.issueCount)}</Badge>}
            </span>
            <span className="block text-muted-foreground">{node.role}</span>
            <code>{paths.items[0]}{paths.total > 1 && ' +' + (paths.total - 1)}</code>
            <span className="flex flex-wrap gap-x-2">
              {node.uncovered && <span className="text-warning">Uncovered</span>}
              {warnings(overlay)}
            </span>
          </button>
          {more.map(port => <button key={port.direction} type="button" onClick={() => onPort(port)}
            className="flex min-h-11 w-full flex-wrap items-center justify-center gap-1 border-t border-edge hover:bg-secondary">
            {port.direction === 'in' && '← '}+{port.edgeCount - port.drawnCount} more{port.direction === 'out' && ' →'}
            <span className="sr-only">{port.direction === 'in' ? 'Incoming to' : 'Outgoing from'} {node.label}</span>
            {warnings(port)}
          </button>)}
        </div>
        {labels.map(label => <button key={label.edge.id} data-measure={'edge:' + label.edge.id} type="button"
          className={cn('nopan pointer-events-auto absolute min-h-11 rounded-md border border-edge bg-composer px-2 py-1 hover:bg-secondary md:min-h-7 before:absolute before:-top-1.5 before:left-1/2 before:h-1.5 before:border-l before:border-hairline',
            tone(label), active(label.edge.id) && 'ring-2 ring-primary')}
          style={{ top: label.y, left: x, width }} aria-label={connection(routes.get(label.edge.id)!)}
          aria-description={description(label.edge.id)} aria-pressed={selectedId === label.edge.id} onClick={() => onSelect({ type: 'edge', id: label.edge.id })}>
          {label.text}{!!label.edge.overlay.issueCount && ' · ' + issues(label.edge.overlay.issueCount)}
        </button>)}
      </div>;
    })}
  </div>;
}

/** Shows one module with everything it connects to, or the whole map again. */
export function FocusButton({ drawing, focusId, onFocus, selectedId }: DiagramProps) {
  if (focusId) return <Button className="min-h-11 md:min-h-0" onClick={() => onFocus(null)}>Show all modules</Button>;
  const selected = drawing.boxes.find(box => box.node.id === selectedId);
  return selected ? <Button className="min-h-11 md:min-h-0" onClick={() => onFocus(selected.node.id)}>Show connected modules</Button> : null;
}

export function MobileSystemMap(props: DiagramProps) {
  const { drawing, onSelect } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const positioned = useRef<boolean | null>(null);
  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area || positioned.current === props.measured) return;
    positioned.current = props.measured;
    const offset = initialOffset(drawing, area.clientWidth, area.clientHeight);
    area.scrollTop = offset.y;
    area.scrollLeft = offset.x;
  }, [drawing, props.measured]);
  return <>
    <FocusButton {...props} />
    <div ref={viewport} role="region" aria-label="Layered diagram" className="max-h-[75dvh] overflow-auto bg-sidebar"><SystemDiagram {...props} /></div>
    <details>
      <summary className="min-h-11 cursor-pointer px-4 py-3 text-sm">Connections · {drawing.paths.length}</summary>
      {!drawing.paths.length && <p>No connections on this page</p>}
      {drawing.paths.map(path => <button type="button" key={path.label.edge.id}
        className={cn('block min-h-11 w-full border-t border-edge px-4 text-left text-sm wrap-anywhere', tone(path.label))}
        onClick={() => onSelect({ type: 'edge', id: path.label.edge.id })}>{connection(path)}</button>)}
    </details>
  </>;
}
