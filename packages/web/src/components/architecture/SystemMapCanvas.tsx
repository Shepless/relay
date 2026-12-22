// The System Map: the parts laid out by tier on a dotted grid, or one stacked column on a phone.
import { Background, BackgroundVariant, Panel, ReactFlow, useReactFlow, useViewport, type Edge, type EdgeTypes, type Node, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { layoutMap, mapEdges, type MapData, type MapNode } from './system-map-layout';
import { FlowEdge, MapEdgeMarkers, type MapEdgeData } from './SystemMapEdges';
import { declaredHandles, PartCard, PartNode, type PartNodeData } from './SystemMapNodes';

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

interface MapControlsProps {
  readonly subModules: boolean;
  readonly onToggle: () => void;
  readonly panelOpen: boolean;
  readonly fit: typeof FIT | typeof FIT_BESIDE_PANEL;
}

function MapControls({ subModules, onToggle, panelOpen, fit }: MapControlsProps) {
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const { zoom } = useViewport();
  // Sub-modules changes every node's height and the details panel the room left for them, so either fits the picture
  // again; moving between parts does not, which keeps the owner's zoom. React Flow measures its new width after the
  // first frame's callbacks, so the fit waits for the second.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => void fitView(fit)); });
    return () => cancelAnimationFrame(frame);
  }, [subModules, panelOpen, fit, fitView]);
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

function Legend({ className }: { readonly className?: string }) {
  const items = [
    ['Internal part', 'h-2.5 rounded-[3px] border border-foreground/40 bg-card'], ['Direct import', 'border-t-[1.5px] border-muted-foreground'],
    ['External', 'h-2.5 rounded-[3px] border border-dashed border-muted-foreground'], ['Runtime boundary', 'border-t-[1.5px] border-dashed border-muted-foreground'],
  ] as const;
  return (
    <ul aria-label="Legend" className={cn('m-0 grid list-none grid-cols-2 gap-x-3.5 gap-y-0.5 rounded-sm bg-background px-1.5 py-0.5 text-[11px] leading-4 text-muted-foreground', className)}>
      {items.map(([label, mark]) => (
        <li key={label} className="flex items-center gap-2 whitespace-nowrap"><i aria-hidden="true" className={cn('w-4 shrink-0', mark)} />{label}</li>
      ))}
    </ul>
  );
}

/** Phones read the same parts as one column, each naming what it connects to, instead of a pinched canvas. */
function StackedMap({ data, selectedId, onSelect, subModules, onToggle }: SystemMapCanvasProps & { readonly subModules: boolean; readonly onToggle: () => void }) {
  const nodes = layoutMap(data, subModules);
  const names = new Map(data.roles.map((role) => [role.id, role.name]));
  const edges = mapEdges(data, nodes, selectedId);
  const ordered = [...nodes].sort((a, b) => Number(a.kind === 'footer') - Number(b.kind === 'footer') || a.y - b.y || a.x - b.x);
  return (
    <div data-map-layout="stack" className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      <ol className="m-0 flex list-none flex-col gap-2 p-0">
        {ordered.map((node) => {
          const out = edges.filter((edge) => edge.source === node.role.id);
          return (
            <li key={node.role.id} className="flex min-w-0 flex-col gap-1">
              <PartCard role={node.role} subModules={subModules} short={node.kind !== 'main'} selected={node.role.id === selectedId} onSelect={onSelect} />
              {out.map((edge) => (
                <span key={edge.id} className={cn('ml-4 flex min-w-0 items-baseline gap-1.5 border-l pl-3 text-[11px] leading-4', edge.runtime && 'border-dashed', edge.on ? 'border-primary text-foreground' : 'border-foreground/30 text-muted-foreground')}>
                  <Icon name="arrow-right" size={12} className="shrink-0 self-center" />
                  <span className="min-w-0 wrap-anywhere">{names.get(edge.target)}{edge.label && ` · ${edge.label}`}{edge.note && ` ${edge.note}`}</span>
                </span>
              ))}
            </li>
          );
        })}
      </ol>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <SubModulesToggle on={subModules} onToggle={onToggle} />
        <Legend />
      </div>
    </div>
  );
}

function DesktopMap({ data, selectedId, onSelect, subModules, onToggle }: SystemMapCanvasProps & { readonly subModules: boolean; readonly onToggle: () => void }) {
  const docks = useMediaQuery(PANEL_DOCKS);
  const panelOpen = selectedId !== null;
  const fit = panelOpen && !docks ? FIT_BESIDE_PANEL : FIT;
  // The screen's callback changes on every render; nodes call it through a stable wrapper.
  const latest = useRef(onSelect);
  useLayoutEffect(() => { latest.current = onSelect; });
  const select = useMemo(() => (id: string) => latest.current(id), []);
  const layout = useMemo(() => layoutMap(data, subModules), [data, subModules]);
  const nodes = useMemo(() => layout.map((node) => toNode(node, { subModules, onSelect: select }, selectedId)), [layout, subModules, select, selectedId]);
  const edges = useMemo<CanvasEdge[]>(
    // Highlighted lines come last so they paint over the rest; a z-index would also lift them over the labels.
    () => mapEdges(data, layout, selectedId).sort((a, b) => Number(a.on) - Number(b.on)).map((edge) => ({
      id: edge.id, type: 'flow', source: edge.source, target: edge.target, sourceHandle: `source-${edge.sourceSide}`, targetHandle: `target-${edge.targetSide}`,
      selectable: false, deletable: false, focusable: false, data: { edge },
    })),
    [data, layout, selectedId],
  );
  return (
    <div data-map-layout="canvas" role="group" aria-label="System diagram" className="relative min-h-0 min-w-0 flex-1">
      <ReactFlow<CanvasNode, CanvasEdge>
        proOptions={PRO_OPTIONS} nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
        minZoom={0.3} maxZoom={2} fitView fitViewOptions={fit} className="dark" style={THEME}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} bgColor="var(--background)" color={DOT} />
        <MapEdgeMarkers />
        <MapControls subModules={subModules} onToggle={onToggle} panelOpen={panelOpen} fit={fit} />
        <Panel position="bottom-right" className="pointer-events-none"><Legend /></Panel>
      </ReactFlow>
    </div>
  );
}

export function SystemMapCanvas(props: SystemMapCanvasProps) {
  const phone = useMediaQuery(BELOW_MD);
  const [subModules, setSubModules] = useState(true);
  const Layout = phone ? StackedMap : DesktopMap;
  return <Layout {...props} subModules={subModules} onToggle={() => setSubModules((on) => !on)} />;
}
