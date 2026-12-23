// The System Map: the parts laid out by tier on a dotted grid that pans and zooms at every width.
import { Background, BackgroundVariant, Panel, ReactFlow, useReactFlow, useViewport, type Edge, type EdgeTypes, type Node, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { layoutMap, layoutMapWithElk, mapEdges, type ElkMapLayout, type MapData, type MapEdge, type MapNode } from './system-map-layout';
import { FlowEdge, MapEdgeMarkers, type MapEdgeData } from './SystemMapEdges';
import { declaredHandles, PartNode, type PartNodeData } from './SystemMapNodes';

interface SystemMapCanvasProps {
  readonly data: MapData;
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}

type CanvasNode = Node<PartNodeData, 'part'>;
type CanvasEdge = Edge<MapEdgeData>;

const NODE_TYPES: NodeTypes = { part: PartNode };
const EDGE_TYPES: EdgeTypes = { flow: FlowEdge };
// The controls and legend float over the bottom edge, so fitting leaves them their own strip.
const FIT = { padding: { top: '16px', right: '16px', bottom: '60px', left: '16px' }, maxZoom: 1 } as const;
// Below this width the part's details float over the map's right edge (`PartDetailsPanel`, 360px) instead of docking beside it.
const PANEL_DOCKS = '(min-width: 1240px)';
const FIT_BESIDE_PANEL = { ...FIT, padding: { ...FIT.padding, right: '376px' } } as const;
const PRO_OPTIONS = { hideAttribution: true } as const;
const THEME = { '--xy-background-color': 'var(--background)', '--xy-handle-background-color': 'transparent' } as CSSProperties;
const DOT = 'color-mix(in oklab, var(--foreground) 14%, transparent)';

function toNode(node: MapNode, data: Pick<PartNodeData, 'subModules' | 'onSelect'>, selectedId: string | null): CanvasNode {
  const { role, width, height } = node;
  return {
    id: role.id, type: 'part', position: { x: node.x, y: node.y }, width, height, handles: declaredHandles(width, height),
    // Selecting rebuilds every node, and React Flow holds each later fit until a node without its measured size is resized.
    measured: { width, height },
    draggable: false, focusable: false, selectable: false, connectable: false, deletable: false,
    // React Flow turns pointer events off for a node that can be neither dragged nor selected; its button still needs them.
    style: { pointerEvents: 'all' },
    data: { ...data, role, short: node.kind !== 'main', selected: role.id === selectedId },
  };
}

function SubModulesToggle({ on, onToggle }: { readonly on: boolean; readonly onToggle: () => void }) {
  return (
    <Button variant="ghost" size="sm" aria-pressed={on} className={cn('rounded-full', on && 'bg-selected text-foreground')} onClick={onToggle}>
      <Icon name="layers" size={14} />Sub-modules
    </Button>
  );
}

type SettledLayout = ElkMapLayout & { readonly data: MapData; readonly subModules: boolean };

/**
 * ELK's layout once it has one for this view, and the lines to draw. It runs again only when the parts, their heights or
 * the drawn connections change, so moving the selection just re-lights the lines where they are.
 */
function useMapLayout(data: MapData, subModules: boolean, selectedId: string | null) {
  const initial = useMemo(() => layoutMap(data, subModules), [data, subModules]);
  const flows = useMemo(() => mapEdges(data, initial, selectedId), [data, initial, selectedId]);
  const drawn = flows.map((edge) => `${edge.id}:${edge.label}:${edge.note ?? ''}`).join('|');
  const selected = useRef(selectedId);
  useLayoutEffect(() => { selected.current = selectedId; });
  const [settled, setSettled] = useState<SettledLayout | null>(null);
  useEffect(() => {
    let stale = false;
    layoutMapWithElk(data, subModules, selected.current).then(
      (layout) => { if (!stale) setSettled({ ...layout, data, subModules }); },
      // The first-paint layout stays on screen.
      (error: unknown) => console.error('System map layout failed', error),
    );
    return () => { stale = true; };
  }, [data, subModules, drawn]);
  const current = settled?.data === data ? settled : null;
  const edges = useMemo<MapEdge[]>(() => {
    const routes = new Map(current?.edges.map((edge) => [edge.id, edge]));
    return flows.map((flow) => {
      const route = routes.get(flow.id);
      return route?.points ? { ...flow, points: route.points, ...(route.labelBox ? { labelBox: route.labelBox } : {}) } : flow;
    });
  }, [current, flows]);
  return { nodes: current?.nodes ?? initial, edges, settled: current };
}

interface MapControlsProps {
  readonly settled: SettledLayout | null;
  readonly subModules: boolean;
  readonly onToggle: () => void;
  readonly panelOpen: boolean;
  readonly fit: typeof FIT | typeof FIT_BESIDE_PANEL;
}

function MapControls({ settled, subModules, onToggle, panelOpen, fit }: MapControlsProps) {
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const { zoom } = useViewport();
  // A new view or Sub-modules lays the picture out again and the details panel changes the room left for it, so each
  // fits it again; moving between parts does not, which keeps the owner's zoom. React Flow measures its new width after the
  // first frame's callbacks, so the fit waits for the second.
  const first = useRef(true);
  const laidOut = settled?.data;
  const expanded = settled?.subModules;
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => void fitView(fit)); });
    return () => cancelAnimationFrame(frame);
  }, [laidOut, expanded, panelOpen, fit, fitView]);
  return (
    <Panel position="bottom-left" role="toolbar" aria-label="Map controls" className="flex items-center gap-0.5 rounded-full border border-edge bg-composer p-1">
      <IconButton icon="minus" label="Zoom out" onClick={() => void zoomOut()} />
      <span className="min-w-10 text-center text-xs text-muted-foreground tabular-nums">{Math.round(zoom * 100)}%</span>
      <IconButton icon="plus" label="Zoom in" onClick={() => void zoomIn()} />
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-hairline" />
      <Button variant="ghost" size="sm" className="rounded-full" onClick={() => void fitView(fit)}>Fit</Button>
      <SubModulesToggle on={subModules} onToggle={onToggle} />
    </Panel>
  );
}

function Legend() {
  const items = [
    ['Internal part', 'h-2.5 rounded-[3px] border border-foreground/40 bg-card'], ['Direct import', 'border-t-[1.5px] border-muted-foreground'],
    ['External', 'h-2.5 rounded-[3px] border border-dashed border-muted-foreground'], ['Runtime boundary', 'border-t-[1.5px] border-dashed border-muted-foreground'],
  ] as const;
  return (
    <ul aria-label="Legend" className="m-0 grid list-none grid-cols-2 gap-x-3.5 gap-y-0.5 rounded-sm bg-background px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground">
      {items.map(([label, mark]) => (
        <li key={label} className="flex items-center gap-2 whitespace-nowrap"><i aria-hidden="true" className={cn('w-4 shrink-0', mark)} />{label}</li>
      ))}
    </ul>
  );
}

export function SystemMapCanvas({ data, selectedId, onSelect }: SystemMapCanvasProps) {
  const [subModules, setSubModules] = useState(true);
  const phone = useMediaQuery(BELOW_MD);
  const docks = useMediaQuery(PANEL_DOCKS);
  // A phone's details are a bottom sheet over the whole map, so opening them leaves the picture as the owner left it.
  const panelOpen = !phone && selectedId !== null;
  const fit = panelOpen && !docks ? FIT_BESIDE_PANEL : FIT;
  // The screen's callback changes on every render; nodes call it through a stable wrapper.
  const latest = useRef(onSelect);
  useLayoutEffect(() => { latest.current = onSelect; });
  const select = useMemo(() => (id: string) => latest.current(id), []);
  const layout = useMapLayout(data, subModules, selectedId);
  const nodes = useMemo(() => layout.nodes.map((node) => toNode(node, { subModules, onSelect: select }, selectedId)), [layout.nodes, subModules, select, selectedId]);
  const edges = useMemo<CanvasEdge[]>(
    // Highlighted lines come last so they paint over the rest; a z-index would also lift them over the labels.
    () => [...layout.edges].sort((a, b) => Number(a.on) - Number(b.on)).map((edge) => ({
      id: edge.id, type: 'flow', source: edge.source, target: edge.target, sourceHandle: `source-${edge.sourceSide}`, targetHandle: `target-${edge.targetSide}`,
      selectable: false, deletable: false, focusable: false, data: { edge },
    })),
    [layout.edges],
  );
  return (
    <div data-map-layout="canvas" role="group" aria-label="System diagram" className="relative min-h-0 min-w-0 flex-1">
      <ReactFlow<CanvasNode, CanvasEdge>
        proOptions={PRO_OPTIONS} nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
        minZoom={phone ? 0.2 : 0.3} maxZoom={2} fitView fitViewOptions={fit} className="dark" style={THEME}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} bgColor="var(--background)" color={DOT} />
        <MapEdgeMarkers />
        <MapControls settled={layout.settled} subModules={subModules} onToggle={() => setSubModules((on) => !on)} panelOpen={panelOpen} fit={fit} />
        {!phone && <Panel position="bottom-right" className="pointer-events-none"><Legend /></Panel>}
      </ReactFlow>
    </div>
  );
}
