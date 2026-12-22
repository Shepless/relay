// A connection on the System Map: solid for a direct import, dashed across a runtime boundary.
import { BaseEdge, EdgeLabelRenderer, getSmoothStepPath, type Edge, type EdgeProps } from '@xyflow/react';
import { memo } from 'react';
import { cn } from '../../ui/cn';
import type { MapEdge } from './system-map-layout';

export interface MapEdgeData extends Record<string, unknown> {
  readonly edge: MapEdge;
}

const WIRE = 'color-mix(in srgb, var(--foreground) 40%, transparent)';
const WIRE_ON = 'color-mix(in srgb, var(--primary) 85%, var(--foreground))';
const LABEL_LIFT = 38;
const LABEL_STEP = 20;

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

export const FlowEdge = memo(function FlowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<Edge<MapEdgeData>>) {
  const [path, midX, midY] = getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition, borderRadius: 16 });
  if (!data) return null;
  const { label, note, on, runtime, targetSide, labelRow } = data.edge;
  // Lines coming down into a part are labelled just above it, where they have already parted.
  const x = targetSide === 'top' ? targetX : midX;
  const y = targetSide === 'top' ? targetY - LABEL_LIFT - labelRow * LABEL_STEP : midY;
  return (
    <>
      <BaseEdge
        id={id} path={path} markerEnd={`url(#${on ? 'map-arrow-on' : 'map-arrow'})`}
        style={{ stroke: on ? WIRE_ON : WIRE, strokeWidth: 1.5, ...(runtime ? { strokeDasharray: '5 4' } : {}) }}
      />
      {label !== '' && (
        <EdgeLabelRenderer>
          <span
            className={cn('pointer-events-none absolute rounded-sm bg-background px-1.5 text-[11px] leading-4 whitespace-nowrap', on ? 'text-foreground' : 'text-muted-foreground')}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
          >
            {label}
            {note && <span className="text-muted-foreground"> {note}</span>}
          </span>
        </EdgeLabelRenderer>
      )}
    </>
  );
});
