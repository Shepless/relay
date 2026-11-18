/**
 * The Plan tab as a flow diagram: milestones left to right (top to bottom in a narrow view,
 * such as the sidebar, so the diagram is not shrunk to a thumbnail); clicking one opens it in place
 * (its slices laid out by their dependencies) and the camera glides to it. A slice opens the
 * inspector drawer. Esc or a click on the backdrop closes the drawer, else fits the roadmap.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import {
  Controls, MarkerType, MiniMap, Panel, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow,
  type Edge, type FitViewOptions, type Node, type NodeMouseHandler,
} from '@xyflow/react';

import { buildPlanFlowGraph, defaultExpandedMilestones, milestoneNodeId, type FlowDirection, type PlanFlowNode } from '../../src/roadmap/FlowGraph';
import type { BoardModel } from '../../src/roadmap/BoardModel';
import type { Bridge } from './bridge';
import { MilestoneInspector, SliceInspector } from './Inspector';
import { Icon, NODE_TYPES, PlanActions } from './nodes';

type Selection = { kind: 'slice'; milestoneId: string; specFile: string } | { kind: 'milestone'; id: string } | null;

const FIT_ALL: FitViewOptions = { padding: 0.18, duration: 320 };
/** Below this width the drawer is a bottom sheet (above it a side drawer), and the flow runs top to bottom. */
const WIDE = 540;
/** The mini map only where there is room for it. */
const MINIMAP_MIN = 560;

/** Run after React Flow has the new nodes (two frames: their render, then its measuring). */
const afterLayout = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));

function Flow({ bridge, board, standalone }: { bridge: Bridge; board: BoardModel; standalone: boolean }) {
  const flow = useReactFlow();
  const shellRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [selection, setSelection] = useState<Selection>(null);
  // Which milestones are open: kept across reloads; the first time, the active ones (or the
  // milestone the board was opened on)
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const saved = bridge.viewState();
    const set = saved.touched && Array.isArray(saved.expanded) ? new Set(saved.expanded) : defaultExpandedMilestones(board);
    if (board.focus) { set.add(board.focus); }
    return set;
  });
  const pendingFit = useRef<FitViewOptions | null>(null);
  // Top to bottom in a narrow view, left to right in a wide one. Set from a measured width
  // only, so a hidden tab (no width) keeps its layout
  const [direction, setDirection] = useState<FlowDirection>('LR');
  const directionRef = useRef<{ current: FlowDirection; measured: boolean }>({ current: 'LR', measured: false });
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const boardRef = useRef(board);
  boardRef.current = board;

  const updateExpanded = useCallback((next: Set<string>, fit: FitViewOptions) => {
    pendingFit.current = fit;
    setExpanded(next);
    bridge.saveViewState({ expanded: [...next], touched: true });
  }, [bridge]);

  const graph = useMemo(() => buildPlanFlowGraph(board, expanded, direction), [board, expanded, direction]);
  const flowNodes = useMemo<Node[]>(() => graph.nodes.map((n: PlanFlowNode) => ({
    ...n,
    draggable: false,
    connectable: false,
    selected: selection?.kind === 'slice' ? n.type === 'slice' && n.data.milestoneId === selection.milestoneId && n.data.slice.specFile === selection.specFile
      : selection?.kind === 'milestone' ? n.type !== 'slice' && n.data.id === selection.id : false,
  })), [graph, selection]);
  const edges = useMemo<Edge[]>(() => graph.edges.map(e => ({
    id: e.id, source: e.source, target: e.target, type: e.type, animated: e.animated, className: e.className,
    focusable: false, selectable: false,
    ...(e.arrow ? { markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 } } : {}),
  })), [graph]);
  // (React Flow keeps measured sizes on the nodes it is given back: a new layout replaces them)
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(flowNodes);
  useEffect(() => { setNodes(flowNodes); }, [flowNodes, setNodes]);

  // The camera move asked for with the last expand / collapse, once the new layout is in
  useEffect(() => {
    const fit = pendingFit.current;
    if (!fit) { return; }
    pendingFit.current = null;
    afterLayout(() => { void flow.fitView(fit); });
  }, [nodes, flow]);

  const expand = useCallback((id: string) => {
    if (expanded.has(id)) { return; }
    updateExpanded(new Set([...expanded, id]), { nodes: [{ id: milestoneNodeId(id) }], padding: 0.22, duration: 360 });
  }, [expanded, updateExpanded]);
  const collapse = useCallback((id: string) => {
    const next = new Set(expanded);
    next.delete(id);
    setSelection(s => (s?.kind === 'slice' && s.milestoneId === id ? null : s));
    updateExpanded(next, FIT_ALL);
  }, [expanded, updateExpanded]);
  const actions = useMemo(() => ({ collapse }), [collapse]);

  const openNode = useCallback((n: Node, target?: EventTarget | null) => {
    const node = n as unknown as PlanFlowNode;
    if (node.type === 'slice') {
      setSelection({ kind: 'slice', milestoneId: node.data.milestoneId, specFile: node.data.slice.specFile });
    } else if (node.type === 'milestone') {
      if (node.data.canExpand) { setSelection(null); expand(node.data.id); } else { setSelection({ kind: 'milestone', id: node.data.id }); }
    } else if (!(target instanceof Element) || target.closest('.pf-group-head')) {
      // (an open milestone: its header shows its scope; the space between its slices does nothing)
      setSelection({ kind: 'milestone', id: node.data.id });
    }
  }, [expand]);
  const onNodeClick = useCallback<NodeMouseHandler>((e, n) => openNode(n, e.target), [openNode]);

  /** Esc and the backdrop: close the drawer, else show the whole roadmap. */
  const back = useCallback(() => {
    if (selection) { setSelection(null); return; }
    void flow.fitView(FIT_ALL);
  }, [selection, flow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // (only while the Plan tab is on screen, and not while typing)
      if (!shellRef.current?.offsetWidth || (e.target instanceof HTMLElement && e.target.closest('input, textarea, select'))) { return; }
      if (e.key === 'Escape') { back(); e.preventDefault(); return; }
      if (e.key === 'Enter' || e.key === ' ') {
        // A focused node opens as a click would
        const el = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>('.react-flow__node') : null;
        const n = el?.dataset.id ? flow.getNode(el.dataset.id) : undefined;
        if (n && !(e.target instanceof HTMLButtonElement)) { openNode(n); e.preventDefault(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [back, openNode, flow]);

  // A hidden tab has no width: when the Plan tab is shown again, frame the roadmap
  useEffect(() => {
    const el = bridge.root ?? shellRef.current;
    if (!el) { return; }
    /** The layout direction for a measured width; a change re-fits once the new layout is in (says whether it changed). */
    const pickDirection = (w: number): boolean => {
      if (w <= 0) { return false; }
      const next: FlowDirection = w < WIDE ? 'TB' : 'LR';
      const was = directionRef.current;
      if (next !== was.current) {
        // The first narrow layout frames the open milestones, so their slices are readable
        const open = !was.measured && next === 'TB'
          ? boardRef.current.milestones.filter(m => expandedRef.current.has(m.id) && m.slices.length).map(m => ({ id: milestoneNodeId(m.id) }))
          : [];
        pendingFit.current = open.length ? { nodes: open, padding: 0.12, duration: 220 } : { padding: 0.14, duration: 220 };
        setDirection(next);
      }
      directionRef.current = { current: next, measured: true };
      return next !== was.current;
    };
    let last = el.getBoundingClientRect().width;
    const first = shellRef.current?.getBoundingClientRect().width ?? last;
    setWidth(first);
    pickDirection(first);
    const ro = new ResizeObserver(() => {
      const w = el.getBoundingClientRect().width;
      const shell = shellRef.current?.getBoundingClientRect().width ?? w;
      setWidth(shell);
      // (a new direction brings its own fit, after the new layout)
      if (!pickDirection(shell) && last === 0 && w > 0) { afterLayout(() => { void flow.fitView({ padding: 0.18, duration: 200 }); }); }
      last = w;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [bridge, flow]);

  const milestone = (id: string) => board.milestones.find(m => m.id === id);
  let drawer: ReactElement | null = null;
  if (selection?.kind === 'slice') {
    const m = milestone(selection.milestoneId);
    const s = m?.slices.find(x => x.specFile === selection.specFile);
    if (m && s) { drawer = <SliceInspector slice={s} milestone={m} wide={width >= WIDE} send={bridge.send} onClose={() => setSelection(null)} />; }
  } else if (selection?.kind === 'milestone') {
    const m = milestone(selection.id);
    if (m) {
      drawer = <MilestoneInspector milestone={m} projectPath={board.projectPath} expanded={expanded.has(m.id)} wide={width >= WIDE} send={bridge.send}
        onExpand={() => { setSelection(null); expand(m.id); }} onClose={() => setSelection(null)} />;
    }
  }

  return <div className={`pf-shell${width >= WIDE ? ' wide' : ''}`} ref={shellRef}>
    <PlanActions.Provider value={actions}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} onNodesChange={onNodesChange}
        onNodeClick={onNodeClick} onPaneClick={back}
        fitView fitViewOptions={{ padding: 0.18 }} minZoom={0.2} maxZoom={1.75}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} edgesFocusable={false}
        zoomOnDoubleClick={false} deleteKeyCode={null} selectionKeyCode={null} multiSelectionKeyCode={null}
        aria-label="Roadmap flow diagram">
        <Panel position="top-left" className="pf-title-panel">
          <b>{board.title}</b>
          <span>{board.done} / {board.total} slices · {board.milestones.length} milestone{board.milestones.length === 1 ? '' : 's'}</span>
          {board.errors.length > 0 && <details className="rb-errors"><summary><Icon name="warning" />{board.errors.length} roadmap problem(s)</summary>
            <ul>{board.errors.map((e, i) => <li key={i}>{e}</li>)}</ul></details>}
        </Panel>
        <Panel position="top-right" className="pf-hud">
          <button className="pf-hud-btn" title="Fit the whole roadmap (Esc)" onClick={() => { void flow.fitView(FIT_ALL); }}><Icon name="screen-normal" />Fit</button>
          {!standalone && <button className="pf-hud-btn" title="Open the roadmap as a board in the editor" onClick={() => bridge.send({ type: 'openBoard' })}><Icon name="link-external" />Open Full Board</button>}
          {board.projectPath && <button className="pf-hud-btn" title="Edit .relay/roadmap.md as Markdown" onClick={() => bridge.send({ type: 'editMarkdown', path: board.projectPath! })}><Icon name="go-to-file" />Edit .md</button>}
        </Panel>
        <Controls showInteractive={false} position="bottom-left" />
        {width >= MINIMAP_MIN && <MiniMap pannable zoomable position="bottom-right" nodeClassName={n => `pf-mini ${n.type ?? ''}`} />}
      </ReactFlow>
    </PlanActions.Provider>
    {drawer}
  </div>;
}

function Empty({ bridge, snapshot }: { bridge: Bridge; snapshot: { loaded: boolean; board: BoardModel | null } }) {
  if (!snapshot.loaded) { return <p className="empty">Loading…</p>; }
  if (!snapshot.board) { return <p className="empty">Open a project folder to see its roadmap.</p>; }
  return <div className="empty-card">
    <div className="empty-card-head"><Icon name="milestone" />No roadmap yet</div>
    Write <code>.relay/roadmap.md</code> (milestones), or let Lead plan a milestone.
    <button className="btn sm primary" onClick={() => bridge.send({ type: 'planMilestone' })}><Icon name="sparkle" />Plan a milestone…</button>
  </div>;
}

export function PlanApp({ bridge }: { bridge: Bridge }) {
  const snapshot = useSyncExternalStore(bridge.subscribe, bridge.get);
  const board = snapshot.board;
  if (!board || (!board.hasProject && !board.milestones.length)) { return <Empty bridge={bridge} snapshot={snapshot} />; }
  return <ReactFlowProvider><Flow bridge={bridge} board={board} standalone={snapshot.standalone} /></ReactFlowProvider>;
}
