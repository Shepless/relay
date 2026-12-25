// The System Map: the parts in labelled layers that pan and zoom (a layered list first on a phone), with its walkthroughs.
import { ReactFlow, ReactFlowProvider, useReactFlow, useViewport, type Edge, type EdgeTypes, type Node, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { cn } from '../../ui/cn';
import { BELOW_MD, useMediaQuery } from '../../ui/use-media-query';
import { Button, IconButton } from '../relay/Button';
import { Icon } from '../relay/Icon';
import { SegmentedControl } from '../relay/SegmentedControl';
import { JourneyPicker, JourneySteps } from './MapJourneys';
import { MobileLayerList } from './MobileLayerList';
import { SupportingParts } from './SupportingParts';
import { MapBands } from './SystemMapBands';
import { markOf, supportingRoles, walkOf, type Box, type MapData, type MapNode, type Walk } from './system-map-data';
import { mapFrame } from './system-map-frame';
import { layoutMap, layoutMapWithElk, mapEdges, mapLayoutKey, routeEdges, type ElkMapLayout } from './system-map-layout';
import { FlowEdge, MapEdgeMarkers, type MapEdgeData } from './SystemMapEdges';
import { declaredHandles, PartNode, type PartNodeData } from './SystemMapNodes';

interface SystemMapCanvasProps {
  readonly data: MapData;
  readonly selectedId: string | null;
  /** The map in one or two plain sentences, shown under the walkthrough choices. */
  readonly summary?: string | null;
  readonly onSelect: (id: string) => void;
}

type CanvasNode = Node<PartNodeData, 'part'> | Node<Record<string, never>, 'frame'>;
type CanvasEdge = Edge<MapEdgeData>;

// An empty node at each corner of the drawing: Fit frames nodes alone, and the layer headings reach past the cards.
const NODE_TYPES: NodeTypes = { part: PartNode, frame: () => null };
const EDGE_TYPES: EdgeTypes = { flow: FlowEdge };
const FIT = { padding: { top: '16px', right: '16px', bottom: '16px', left: '16px' }, maxZoom: 1 } as const;
// Below this width the part's details float over the map's right edge (`PartDetailsPanel`, 360px) instead of docking beside it.
const PANEL_DOCKS = '(min-width: 1240px)';
const PANEL_W = 360;
const FIT_BESIDE_PANEL = { ...FIT, padding: { ...FIT.padding, right: `${PANEL_W + 16}px` } } as const;
/** Narrower than this the diagram is too small to read, so a list of the layers stands first. */
const BELOW_DIAGRAM = '(max-width: 655px)';
const VIEWS = [
  { value: 'layers', label: <><Icon name="layers" size={14} />Layers</> },
  { value: 'diagram', label: <><Icon name="network" size={14} />Full diagram</> },
];
/** A map area narrower than this draws the compact cards. */
const FULL_CARDS_FROM = 1024;
const PRO_OPTIONS = { hideAttribution: true } as const;
const THEME = { '--xy-background-color': 'var(--background)', '--xy-handle-background-color': 'transparent' } as CSSProperties;
const NOT_INTERACTIVE = { draggable: false, focusable: false, selectable: false, connectable: false, deletable: false } as const;

function toNode(node: MapNode, data: Pick<PartNodeData, 'compact' | 'onSelect'>, selectedId: string | null, walk: Walk | null): CanvasNode {
  const { role, width, height } = node;
  return {
    ...NOT_INTERACTIVE, id: role.id, type: 'part', position: { x: node.x, y: node.y }, width, height, handles: declaredHandles(width, height),
    // Selecting rebuilds every node, and React Flow holds each later fit until a node without its measured size is resized.
    measured: { width, height },
    // React Flow turns pointer events off for a node that can be neither dragged nor selected; its button still needs them.
    style: { pointerEvents: 'all' },
    data: { ...data, role, selected: role.id === selectedId, mark: markOf(walk, role.id) },
  };
}

const cornersOf = (bounds: Box | null): CanvasNode[] => (bounds === null ? [] : [[bounds.x, bounds.y], [bounds.x + bounds.width - 1, bounds.y + bounds.height - 1]].map(([x, y], index) => ({
  ...NOT_INTERACTIVE, id: `frame:${index}`, type: 'frame', position: { x: x!, y: y! }, width: 1, height: 1, measured: { width: 1, height: 1 }, data: {},
})));

/** Whether the map area, less what a floating panel covers, is too narrow for the full cards. */
function useCompactCards(area: RefObject<HTMLDivElement | null>, covered: number): boolean {
  const [width, setWidth] = useState<number | null>(null);
  useEffect(() => {
    const node = area.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (node.offsetWidth > 0) setWidth(node.offsetWidth); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [area]);
  return width !== null && width - covered < FULL_CARDS_FROM;
}

/** ELK's layout, with what it was computed from. */
type SettledLayout = ElkMapLayout & {
  readonly key: string;
  readonly data: MapData;
  readonly compact: boolean;
  readonly initial: readonly MapNode[];
};

/**
 * ELK's layout and the lines to draw. ELK runs again only when the structure changes (`mapLayoutKey`), never for a new
 * `data` object that merely says something new on a card, and the last layout stays up until the next one is ready.
 * Every connection is already routed, so a selection or walkthrough picks and lights lines without moving a card.
 */
function useMapLayout(data: MapData, compact: boolean, selectedId: string | null, walk: Walk | null) {
  const key = mapLayoutKey(data, compact);
  const latest = useRef(data);
  useLayoutEffect(() => { latest.current = data; });
  const [settled, setSettled] = useState<SettledLayout | null>(null);
  useEffect(() => {
    let stale = false;
    const from = latest.current;
    layoutMapWithElk(from, compact).then(
      (layout) => { if (!stale) setSettled({ ...layout, key, data: from, compact, initial: layoutMap(from, compact) }); },
      (error: unknown) => {
        console.error('System map layout failed', error);
        // An older layout would hide what changed, so the first-paint layout of this structure takes over.
        if (!stale) setSettled(null);
      },
    );
    return () => { stale = true; };
  }, [key, compact]);
  const initial = useMemo(() => settled?.initial ?? layoutMap(data, compact), [settled, data, compact]);
  const drawn = settled?.data ?? data;
  const nodes = useMemo(() => {
    if (!settled) return initial;
    const roles = new Map(data.roles.map((role) => [role.id, role]));
    return settled.nodes.map((node) => ({ ...node, role: roles.get(node.role.id) ?? node.role }));
  }, [settled, initial, data]);
  const edges = useMemo(() => {
    const flows = mapEdges(drawn, initial, selectedId, walk);
    return settled ? routeEdges(flows, settled) : flows;
  }, [drawn, initial, selectedId, walk, settled]);
  const frame = useMemo(() => settled?.frame ?? mapFrame(drawn, initial), [settled, drawn, initial]);
  // Cards are drawn for the boxes they were sized for, so a change of width changes both together.
  return { nodes, edges, frame, compact: settled?.compact ?? compact, settledKey: settled?.key };
}

type FitOptions = typeof FIT | typeof FIT_BESIDE_PANEL;

/** The zoom buttons, in the toolbar above the diagram. */
function ZoomControls({ fit }: { readonly fit: FitOptions }) {
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const { zoom } = useViewport();
  return (
    <div role="toolbar" aria-label="Map controls" className="ml-auto flex shrink-0 items-center gap-0.5 rounded-full border border-edge bg-composer p-[3px]">
      <IconButton icon="minus" label="Zoom out" size="sm" className="rounded-full" onClick={() => void zoomOut()} />
      <span className="min-w-10 text-center text-xs text-muted-foreground tabular-nums">{Math.round(zoom * 100)}%</span>
      <IconButton icon="plus" label="Zoom in" size="sm" className="rounded-full" onClick={() => void zoomIn()} />
      <Button variant="ghost" size="sm" className="rounded-full" onClick={() => void fitView(fit)}>Fit</Button>
    </div>
  );
}

/**
 * A new structure (parts, connections or card size) lays the picture out again and the details panel changes the room
 * left for it, so each fits it again; live updates, walkthroughs and moving between parts do not, which keeps the owner's
 * zoom. React Flow measures its new width after the first frame's callbacks, so the fit waits for the second.
 */
function useRefit(settledKey: string | undefined, panelOpen: boolean, fit: FitOptions) {
  const { fitView } = useReactFlow();
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => void fitView(fit)); });
    return () => cancelAnimationFrame(frame);
  }, [settledKey, panelOpen, fit, fitView]);
}

interface DiagramProps {
  readonly data: MapData;
  readonly selectedId: string | null;
  readonly walk: Walk | null;
  readonly phone: boolean;
  readonly panelOpen: boolean;
  readonly floating: boolean;
  readonly onSelect: (id: string) => void;
}

function Diagram({ data, selectedId, walk, phone, panelOpen, floating, onSelect }: DiagramProps) {
  const fit = floating ? FIT_BESIDE_PANEL : FIT;
  const area = useRef<HTMLDivElement>(null);
  const compact = useCompactCards(area, floating ? PANEL_W : 0);
  const layout = useMapLayout(data, compact, selectedId, walk);
  useRefit(layout.settledKey, panelOpen, fit);
  const nodes = useMemo(
    () => [...layout.nodes.map((node) => toNode(node, { compact: layout.compact, onSelect }, selectedId, walk)), ...cornersOf(layout.frame.bounds)],
    [layout.nodes, layout.compact, layout.frame, onSelect, selectedId, walk],
  );
  const edges = useMemo<CanvasEdge[]>(
    // Highlighted lines come last so they paint over the rest; a z-index would also lift them over the labels.
    () => [...layout.edges].sort((a, b) => Number(a.on) - Number(b.on)).map((edge) => ({
      id: edge.id, type: 'flow', source: edge.source, target: edge.target, sourceHandle: `source-${edge.sourceSide}`, targetHandle: `target-${edge.targetSide}`,
      selectable: false, deletable: false, focusable: false, data: { edge },
    })),
    [layout.edges],
  );
  return (
    <div ref={area} className={cn('relative flex-1', phone ? 'min-h-80' : 'min-h-0')}>
      <ReactFlow<CanvasNode, CanvasEdge>
        proOptions={PRO_OPTIONS} nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} deleteKeyCode={null}
        minZoom={phone ? 0.2 : 0.3} maxZoom={2} fitView fitViewOptions={fit} className="dark" style={THEME}
      >
        <MapBands {...layout.frame} />
        <MapEdgeMarkers />
      </ReactFlow>
    </div>
  );
}

/** The chosen walkthrough and lit step; one a newer map no longer has falls back to the overview. */
function useWalk(data: MapData) {
  const [picked, setPicked] = useState<{ readonly id: string; readonly step: number | null } | null>(null);
  const chosen = data.journeys?.find((journey) => journey.id === picked?.id) ?? null;
  const step = chosen && picked && picked.step !== null && picked.step < chosen.steps.length ? picked.step : null;
  const walk = useMemo(() => (chosen ? walkOf(chosen, data, step) : null), [chosen, data, step]);
  return {
    chosen, step, walk,
    choose: (id: string | null) => setPicked(id === null ? null : { id, step: null }),
    light: (next: number | null) => setPicked(chosen && { id: chosen.id, step: next }),
  };
}

interface MapToolbarProps {
  readonly journeys: NonNullable<MapData['journeys']>;
  readonly walking: ReturnType<typeof useWalk>;
  readonly summary: string | null;
  readonly narrow: boolean;
  readonly floating: boolean;
  /** Whether the diagram is showing, so its zoom buttons have something to drive. */
  readonly diagram: boolean;
  readonly view: string;
  readonly onView: (view: string) => void;
}

/** Above the map: the walkthrough choices and steps, the zoom buttons and, on a phone, the Layers or Full diagram switch. */
function MapToolbar({ journeys, walking, summary, narrow, floating, diagram, view, onView }: MapToolbarProps) {
  const { chosen, step, choose, light } = walking;
  const zoom = diagram && <ZoomControls fit={floating ? FIT_BESIDE_PANEL : FIT} />;
  const picker = journeys.length > 0 && <JourneyPicker journeys={journeys} chosen={chosen} narrow={narrow} onChoose={choose} />;
  const steps = journeys.length > 0 && <JourneySteps chosen={chosen} summary={summary} step={step} narrow={narrow} onStep={light} />;
  if (narrow) {
    return (
      <div className="flex shrink-0 flex-col gap-3 py-3">
        {picker}
        {steps}
        <div className="flex flex-wrap items-center gap-2 px-3">
          <SegmentedControl aria-label="Map view" items={VIEWS} value={view} onValueChange={onView} />
          {zoom}
        </div>
      </div>
    );
  }
  return (
    <div className={cn('flex shrink-0 flex-col gap-2 border-b border-hairline py-2', floating && 'pr-90')}>
      <div className="flex items-center gap-3 px-4">
        {picker}
        {zoom}
      </div>
      {steps}
    </div>
  );
}

function SystemMap({ data, selectedId, summary = null, onSelect }: SystemMapCanvasProps) {
  const phone = useMediaQuery(BELOW_MD);
  const narrow = useMediaQuery(BELOW_DIAGRAM);
  const docks = useMediaQuery(PANEL_DOCKS);
  const [view, setView] = useState('layers');
  const diagram = !narrow || view === 'diagram';
  // A phone's details are a bottom sheet over the whole map, so opening them leaves the picture as the owner left it.
  const panelOpen = !phone && selectedId !== null;
  const floating = panelOpen && !docks;
  // The screen's callback changes on every render; nodes call it through a stable wrapper.
  const latest = useRef(onSelect);
  useLayoutEffect(() => { latest.current = onSelect; });
  const select = useMemo(() => (id: string) => latest.current(id), []);
  const walking = useWalk(data);
  const { walk } = walking;
  return (
    <div
      data-map-layout="canvas" role="group" aria-label="System diagram"
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col', narrow && 'overflow-x-hidden overflow-y-auto scrollbar-none')}
    >
      <MapToolbar
        journeys={data.journeys ?? []} walking={walking} summary={summary} narrow={narrow} floating={floating}
        diagram={diagram} view={view} onView={setView}
      />
      {diagram
        ? <Diagram data={data} selectedId={selectedId} walk={walk} phone={phone} panelOpen={panelOpen} floating={floating} onSelect={select} />
        : <MobileLayerList data={data} selectedId={selectedId} walk={walk} onSelect={select} />}
      {diagram && <SupportingParts parts={supportingRoles(data)} selectedId={selectedId} besidePanel={floating} walk={walk} onSelect={select} />}
    </div>
  );
}

export function SystemMapCanvas(props: SystemMapCanvasProps) {
  // The toolbar's zoom buttons sit outside the diagram and drive it through this.
  return <ReactFlowProvider><SystemMap {...props} /></ReactFlowProvider>;
}
