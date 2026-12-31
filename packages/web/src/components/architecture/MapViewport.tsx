import type { AuditLayout } from '@relay-v3/contract';
import { Background, ReactFlow, ReactFlowProvider, useReactFlow, useViewport, ViewportPortal } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { wheelZoomFactor, zoomAroundPoint } from '../relay/ZoomPanSurface';
import { initialOffset, layeredLayout } from './layered-layout';
import { FocusButton, MobileSystemMap, SystemDiagram, type DiagramProps } from './MobileSystemMap';

function Desktop(props: DiagramProps) {
  const area = useRef<HTMLDivElement>(null);
  const { viewportInitialized, getViewport, setViewport, zoomIn, zoomOut, fitBounds } = useReactFlow();
  const { zoom } = useViewport();
  const { width, height } = props.drawing;
  const positioned = useRef<boolean | null>(null);
  useEffect(() => {
    if (!viewportInitialized || positioned.current === props.measured || !area.current) return;
    positioned.current = props.measured;
    const bounds = area.current.getBoundingClientRect();
    const scale = Math.max(0.8, Math.min(1, bounds.width / width, bounds.height / height));
    const offset = initialOffset(props.drawing, bounds.width, bounds.height, scale);
    void setViewport({ x: Math.max(0, (bounds.width - width * scale) / 2) - offset.x, y: -offset.y, zoom: scale });
  }, [viewportInitialized, width, height, setViewport, props.drawing, props.measured]);
  const fit = () => void fitBounds({ x: 0, y: 0, width, height }, { padding: 0.04 });
  useEffect(() => {
    const element = area.current!;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const current = getViewport();
      const target = Math.min(2, Math.max(0.25, current.zoom * wheelZoomFactor(event.deltaY, event.deltaMode)));
      const next = zoomAroundPoint({ pan: current, zoom: current.zoom }, target,
        { x: event.clientX - bounds.left, y: event.clientY - bounds.top });
      void setViewport({ ...next.pan, zoom: next.zoom });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, [getViewport, setViewport]);

  return <>
    <div role="toolbar" aria-label="Map controls" className="flex items-center gap-1 border-y border-edge px-4 py-1">
      <h3 className="mr-auto text-sm font-semibold">System map</h3>
      <FocusButton {...props} />
      <IconButton icon="minus" label="Zoom out" onClick={() => void zoomOut()} />
      <span className="text-xs tabular-nums">{Math.round(zoom * 100)}%</span>
      <IconButton icon="plus" label="Zoom in" onClick={() => void zoomIn()} />
      <Button variant="ghost" onClick={fit}>Fit</Button>
    </div>
    <div ref={area} className="min-h-96 flex-1 bg-sidebar">
      <ReactFlow minZoom={0.25} maxZoom={2} zoomOnScroll={false} deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}>
        <Background gap={17} color="var(--hairline)" />
        <ViewportPortal><SystemDiagram {...props} /></ViewportPortal>
      </ReactFlow>
    </div>
  </>;
}

type MapProps = Omit<DiagramProps, 'drawing' | 'measured' | 'onMeasure' | 'focusId'> & {
  layout: AuditLayout;
  onNext: (cursor: string) => void;
  /** Given on a later page of the map. */
  onFirst?: () => void;
};

export function MapViewport(props: MapProps) {
  const { scopeId, focusId, nodes, edges } = props.layout;
  const page = JSON.stringify([scopeId, focusId, nodes.map(n => n.id).sort(), edges.map(e => e.id).sort()]);
  return <MapPage key={page} {...props} />;
}

function MapPage({ layout, onNext, onFirst, ...actions }: MapProps) {
  const mobile = useMediaQuery(BELOW_MD);
  const [sizes, setSizes] = useState(new Map<string, number>());
  const onMeasure = useCallback((next: Map<string, number>) => {
    setSizes(old => next.size === old.size && [...next].every(([id, h]) => old.get(id) === h) ? old : next);
  }, []);
  const drawing = useMemo(() => layeredLayout(layout, mobile, sizes), [layout, mobile, sizes]);
  const props = { ...actions, drawing, measured: sizes.size > 0, onMeasure, focusId: layout.focusId };
  if (!drawing.boxes.length) return <p className="p-4 text-sm text-muted-foreground">No modules to show</p>;
  return <section aria-label="System map" className="flex min-h-0 min-w-0 flex-1 flex-col">
    {mobile ? <MobileSystemMap {...props} /> :
      <ReactFlowProvider><Desktop {...props} /></ReactFlowProvider>}
    {onFirst && <Button onClick={onFirst}>First map page</Button>}
    {layout.nextCursor && <Button onClick={() => onNext(layout.nextCursor!)}>Next map page</Button>}
  </section>;
}
