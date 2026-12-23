// A connection on the System Map: solid for a direct import, dashed across a runtime boundary.
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';
import { memo } from 'react';
import { cn } from '../../ui/cn';
import { roundedOrthogonalPath, type MapEdge } from './system-map-layout';

export interface MapEdgeData extends Record<string, unknown> {
  readonly edge: MapEdge;
}

const WIRE = 'color-mix(in srgb, var(--foreground) 40%, transparent)';
const WIRE_ON = 'color-mix(in srgb, var(--primary) 85%, var(--foreground))';

export function MapEdgeMarkers() {
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute size-0">
      <defs>
        {([['map-arrow', WIRE], ['map-arrow-on', WIRE_ON]] as const).map(([id, color]) => (
          <marker key={id} id={id} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">
            <path d="M1 1 7 4 1 7" style={{ fill: 'none', stroke: color, strokeWidth: 1.4 }} />
          </marker>
        ))}
      </defs>
    </svg>
  );
}

function FlowLabel({ edge, x, y }: { readonly edge: MapEdge; readonly x: number; readonly y: number }) {
  const { label, note, on, dimmed, labelBox } = edge;
  return (
    <span
      title={note ? `${label} ${note}` : label}
      className={cn(
        'absolute max-w-[210px] truncate rounded-sm border bg-background px-1.5 text-[11px] leading-4 transition-opacity',
        on ? 'border-primary/35 text-foreground' : 'border-transparent text-muted-foreground',
        dimmed && 'opacity-25',
      )}
      // React Flow's label layer ignores the pointer; the full text's tooltip needs it. Wide text is cut to the room kept for it.
      style={{ maxWidth: labelBox?.width, transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`, pointerEvents: 'all' }}
    >
      {label}
      {note && <span className="text-muted-foreground"> {note}</span>}
    </span>
  );
}

export const FlowEdge = memo(function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<Edge<MapEdgeData>>) {
  if (!data) return null;
  const { label, on, dimmed, runtime, points, labelBox } = data.edge;
  // Until ELK has routed the line, React Flow's own path between the cards' sides stands in.
  const [rough, midX, midY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 16 });
  const at = labelBox ? { x: labelBox.x + labelBox.width / 2, y: labelBox.y + labelBox.height / 2 } : points ? null : { x: midX, y: midY };
  return (
    <>
      <BaseEdge
        id={id} path={points ? roundedOrthogonalPath(points) : rough} markerEnd={`url(#${on ? 'map-arrow-on' : 'map-arrow'})`}
        className={cn('transition-opacity', dimmed && 'opacity-25')}
        style={{ stroke: on ? WIRE_ON : WIRE, strokeWidth: on ? 2 : 1.5, ...(runtime ? { strokeDasharray: '5 4' } : {}) }}
      />
      {label !== '' && at && (
        <EdgeLabelRenderer>
          <FlowLabel edge={data.edge} x={at.x} y={at.y} />
        </EdgeLabelRenderer>
      )}
    </>
  );
});
