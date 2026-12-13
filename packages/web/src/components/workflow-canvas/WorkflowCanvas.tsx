import { DEFAULT_WORKFLOW_TEMPLATES, type WorkflowDefinition, type WorkflowStep } from '@relay-v3/contract';
import {
  Background, BackgroundVariant, Panel, ReactFlow, useReactFlow, useViewport, type Edge, type EdgeTypes, type Node, type NodeTypes, type OnNodesChange,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import type { Provider } from '../ModelPicker';
import { IconButton } from '../relay/Button';
import type { IconName } from '../relay/Icon';
import { shownOutput } from './step-output';
import { layoutWorkflow, stepPalette } from './workflow-model';
import { EdgeMarkers, RepairLoopEdge, SpineEdge, SubNodeDashedEdge, type CanvasEdgeData } from './WorkflowEdges';
import {
  AdapterStepNode, AgentStepNode, AnchorNode, CanvasActionsContext, declaredHandles, EscalationPillNode, SubNodeCircle, TriggerNode,
  type CanvasEntity, type CanvasNodeData, type CanvasNodeType, type PaletteId,
} from './WorkflowNodes';

/**
 * The Workflows canvas: one workflow laid out by `layoutWorkflow()` and drawn with `@xyflow/react` on a dotted grid.
 * It pans, zooms and lets nodes be moved for this view only; it never wires steps by drag. Every click, trash,
 * switch, `+` or drop is handed to the screen as a callback naming the entity or the palette card and where it goes.
 */

/** The drag payload a palette card carries: its palette id. */
export const STEP_DRAG_TYPE = 'application/x-relay-workflow-step';

interface WorkflowCanvasProps {
  readonly workflow: WorkflowDefinition;
  /** The laid-out node id the screen has open, or null. */
  readonly selectedId: string | null;
  readonly onSelect: (entity: CanvasEntity) => void;
  readonly onRemove: (entity: CanvasEntity) => void;
  readonly onToggleStep: (step: string, enabled: boolean) => void;
  /** Insert palette card `id` at index `at` of `steps`, or, when `at` is undefined, where a one-click add lands. */
  readonly onInsert: (id: PaletteId, at: number | undefined) => void;
  /** The subscriptions, so model circles read as they advertise them. */
  readonly providers: readonly Provider[];
}

type LayoutNode = ReturnType<typeof layoutWorkflow>['nodes'][number];
type LayoutEdge = ReturnType<typeof layoutWorkflow>['edges'][number];
type CanvasNode = Node<CanvasNodeData, CanvasNodeType>;
type CanvasEdge = Edge<CanvasEdgeData>;

const NODE_TYPES: NodeTypes = {
  trigger: TriggerNode, agentStep: AgentStepNode, adapterStep: AdapterStepNode, subNode: SubNodeCircle, escalation: EscalationPillNode, anchor: AnchorNode,
};
const EDGE_TYPES: EdgeTypes = { spine: SpineEdge, sub: SubNodeDashedEdge, repair: RepairLoopEdge };

const AI_STEPS: ReadonlySet<WorkflowStep['step_type']> = new Set(['agent', 'review', 'repair']);

const NODE_TYPE: Readonly<Record<Exclude<LayoutNode['kind'], 'step'>, CanvasNodeType>> = {
  trigger: 'trigger', model: 'subNode', pick: 'subNode', escalation: 'escalation', add: 'anchor',
};
const nodeType = (node: LayoutNode, step: WorkflowStep | undefined): CanvasNodeType =>
  node.kind !== 'step' ? NODE_TYPE[node.kind] : step !== undefined && AI_STEPS.has(step.step_type) ? 'agentStep' : 'adapterStep';

/** What the nodes of one workflow look up: its steps by name with their index, and which may be switched from the canvas. */
interface StepIndex {
  readonly kind: WorkflowDefinition['kind'];
  readonly slug: string;
  readonly steps: ReadonlyMap<string, { readonly step: WorkflowStep; readonly index: number }>;
  /** Optional: disabled now, or shipped disabled by the built-in of the same slug. */
  readonly optional: ReadonlySet<string>;
}

function stepIndex(workflow: WorkflowDefinition): StepIndex {
  const builtIn = (DEFAULT_WORKFLOW_TEMPLATES as Readonly<Record<string, WorkflowDefinition | undefined>>)[workflow.slug];
  const optional = [...workflow.steps, ...(builtIn?.steps ?? [])].filter((step) => !step.enabled).map((step) => step.step_name);
  return { kind: workflow.kind, slug: workflow.slug, steps: new Map(workflow.steps.map((step, index) => [step.step_name, { step, index }])), optional: new Set(optional) };
}

/**
 * Where a step dropped onto this node goes: first after the Trigger, right after a step card, but before Merge, which
 * must stay last; nowhere for a sub-node.
 */
const insertAfter = (node: LayoutNode, own: { readonly step: WorkflowStep; readonly index: number } | undefined): number | undefined => {
  if (node.kind === 'trigger') return 0;
  if (node.kind !== 'step' || own === undefined) return undefined;
  return own.step.step_type === 'merge' ? own.index : own.index + 1;
};

function toFlowNode(node: LayoutNode, index: StepIndex): CanvasNode {
  const own = node.step === undefined ? undefined : index.steps.get(node.step);
  const type = nodeType(node, own?.step);
  const isStep = node.kind === 'step';
  const data: CanvasNodeData = {
    entity: { id: node.id, kind: node.kind, step: node.step, slot: node.slot },
    workflowKind: index.kind,
    workflowSlug: index.slug,
    step: own?.step,
    label: node.label,
    dashed: node.dashed === true || (!isStep && own?.step.enabled === false),
    optional: isStep && index.optional.has(node.step ?? ''),
    insertAfter: insertAfter(node, own),
  };
  // The trailing anchor is only where the stub's `+` sits, and the escalation pill only a label: inert, so neither
  // covers a button or takes a drag, a selection or focus.
  const inert = type === 'anchor' || type === 'escalation' ? { draggable: false, selectable: false, focusable: false } : {};
  return {
    id: node.id, type, position: { x: node.x, y: node.y }, width: node.width, height: node.height,
    handles: declaredHandles(type, node.width, node.height), deletable: false, connectable: false, data, ...inert,
  };
}

/** Which handle each kind of edge leaves from and arrives at. */
const EDGE_HANDLES: Readonly<Record<LayoutEdge['kind'], readonly [string, string]>> = {
  spine: ['out', 'in'], stub: ['out', 'in'], sub: ['model', 'top-in'], fails: ['loop-out', 'top-in'], 'changes-needed': ['loop-out', 'top-in'],
  're-test': ['top-out', 'loop-in'], 'still-failing': ['out', 'in'],
};
const EDGE_TYPE = (kind: LayoutEdge['kind']): string => (kind === 'spine' || kind === 'stub' ? 'spine' : kind === 'sub' ? 'sub' : 'repair');

/** The last of its step's model circles: the connector that carries the small add-model `+`. */
const isLastModel = (node: LayoutNode, index: StepIndex): boolean =>
  node.kind === 'model' && node.slot === (index.steps.get(node.step ?? '')?.step.models.length ?? 0) - 1;

/** A playbook's step-to-step link carries what its source step hands on; delivery and release links keep their own labels. */
const handoffOf = (edge: LayoutEdge, workflow: WorkflowDefinition, index: StepIndex, nodes: ReadonlyMap<string, LayoutNode>): CanvasEdgeData['handoff'] => {
  if (workflow.kind !== 'thinking' || edge.kind !== 'spine') return undefined;
  const from = index.steps.get(nodes.get(edge.source)?.step ?? '')?.step;
  return from === undefined ? undefined : shownOutput(from);
};

function toFlowEdge(edge: LayoutEdge, workflow: WorkflowDefinition, index: StepIndex, nodes: ReadonlyMap<string, LayoutNode>): CanvasEdge {
  const target = nodes.get(edge.target);
  const [source, into] = EDGE_HANDLES[edge.kind];
  const data: CanvasEdgeData = {
    kind: edge.kind, label: edge.label, dashed: edge.dashed === true, insertAt: edge.insertAt, step: target?.step,
    addModel: target !== undefined && isLastModel(target, index), first: edge.kind === 'stub' && workflow.steps.length === 0,
    handoff: handoffOf(edge, workflow, index, nodes),
  };
  return {
    id: edge.id, type: EDGE_TYPE(edge.kind), source: edge.source, target: edge.target, deletable: false, selectable: false, data,
    sourceHandle: source, targetHandle: into,
  };
}

/** The flow graph of one workflow: positions, sizes and handles all from the layout, so nothing shifts once measured. */
function flowGraph(workflow: WorkflowDefinition): { readonly nodes: CanvasNode[]; readonly edges: CanvasEdge[] } {
  const layout = layoutWorkflow(workflow);
  const index = stepIndex(workflow);
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  return { nodes: layout.nodes.map((node) => toFlowNode(node, index)), edges: layout.edges.map((edge) => toFlowEdge(edge, workflow, index, byId)) };
}

/** Where a palette card dropped on `target` goes: the `+` or node it landed on, the first step on a Trigger-only canvas, else a one-click add. */
function dropIndex(target: EventTarget, workflow: WorkflowDefinition): number | undefined {
  const at = target instanceof Element ? target.closest('[data-insert-at]')?.getAttribute('data-insert-at') : undefined;
  if (at !== undefined && at !== null) return Number(at);
  return workflow.steps.length === 0 ? 0 : undefined;
}

/** Fit after the next paint: by then React Flow holds the nodes just committed (a new workflow, or a Tidy). */
const fitSoon = (fitView: () => unknown): number => requestAnimationFrame(() => void fitView());

/** Tidy's pending fit, cancelled by a newer Tidy and by unmount so it never calls into a canvas that is gone. */
function useTidyFit(fitView: () => unknown): () => void {
  const frame = useRef<number | null>(null);
  useEffect(() => () => { if (frame.current !== null) cancelAnimationFrame(frame.current); }, []);
  return useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = fitSoon(fitView);
  }, [fitView]);
}

function ControlButton({ label, icon, onClick }: { readonly label: string; readonly icon: IconName; readonly onClick: () => void }) {
  return <IconButton icon={icon} label={label} variant="outline" className="bg-card" onClick={onClick} />;
}

/** Bottom-left, stacked: Zoom in, Zoom out, Fit, Tidy and the zoom level. Fits again whenever another workflow is shown. */
function CanvasControls({ slug, onTidy }: { readonly slug: string; readonly onTidy: () => void }) {
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const { zoom } = useViewport();
  const fitAfterTidy = useTidyFit(fitView);
  useEffect(() => {
    const frame = fitSoon(fitView);
    return () => cancelAnimationFrame(frame);
  }, [slug, fitView]);
  return (
    <Panel position="bottom-left" className="flex flex-col items-start gap-1">
      <ControlButton label="Zoom in" icon="plus" onClick={() => void zoomIn()} />
      <ControlButton label="Zoom out" icon="minus" onClick={() => void zoomOut()} />
      <ControlButton label="Fit" icon="scan" onClick={() => void fitView()} />
      <ControlButton label="Tidy" icon="layers" onClick={() => (onTidy(), fitAfterTidy())} />
      <span className="caption w-8 text-center text-muted-foreground tabular-nums">{Math.round(zoom * 100)}%</span>
    </Panel>
  );
}

/** React Flow's theme variables set to ours: its `@layer xyflow` follows Tailwind's layers, so utility classes cannot override it. */
const THEME = { '--xy-background-color': 'var(--background)', '--xy-handle-background-color': 'transparent' } as CSSProperties;
const PRO_OPTIONS = { hideAttribution: true } as const;

export function WorkflowCanvas({ workflow, selectedId, onSelect, onRemove, onToggleStep, onInsert, providers }: WorkflowCanvasProps) {
  const graph = useMemo(() => flowGraph(workflow), [workflow]);
  const palette = useMemo(() => stepPalette(workflow), [workflow]);
  // Positions are the layout's; a node moved by hand keeps its place for this view only, until Tidy or the next edit.
  // Moves are kept against the graph they were made on, so a new graph is drawn whole on its first render.
  const [moved, setMoved] = useState({ graph, nodes: graph.nodes });
  const nodes = moved.graph === graph ? moved.nodes : graph.nodes;
  const onNodesChange = useCallback<OnNodesChange<CanvasNode>>(
    (changes) => setMoved((prev) => ({ graph, nodes: changes.applyTo(prev.graph === graph ? prev.nodes : graph.nodes) })),
    [graph],
  );
  const shown = useMemo(() => nodes.map((node) => (node.selected === (node.id === selectedId) ? node : { ...node, selected: node.id === selectedId })), [nodes, selectedId]);
  // The screen's callbacks close over its latest workflow and state, so they change on every render. Nodes and edges call
  // them through stable wrappers: the context then changes only with the palette or providers, and an unrelated toggle
  // (a dialog, a toast) re-renders no node.
  const latest = useRef({ onSelect, onRemove, onToggleStep, onInsert });
  useLayoutEffect(() => { latest.current = { onSelect, onRemove, onToggleStep, onInsert }; });
  const callbacks = useMemo(() => ({
    select: (entity: CanvasEntity) => latest.current.onSelect(entity),
    remove: (entity: CanvasEntity) => latest.current.onRemove(entity),
    toggle: (step: string, enabled: boolean) => latest.current.onToggleStep(step, enabled),
    insert: (id: PaletteId, at: number | undefined) => latest.current.onInsert(id, at),
  }), []);
  const actions = useMemo(() => ({ ...callbacks, palette, providers }), [callbacks, palette, providers]);

  const onDragOver = useCallback((event: DragEvent) => {
    if (!event.dataTransfer.types.includes(STEP_DRAG_TYPE)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);
  const onDrop = useCallback(
    (event: DragEvent) => {
      const id = event.dataTransfer.getData(STEP_DRAG_TYPE);
      const card = palette.find((each) => each.id === id && each.disabledReason === null);
      if (card === undefined) return;
      event.preventDefault();
      callbacks.insert(card.id, dropIndex(event.target, workflow));
    },
    [palette, workflow, callbacks],
  );

  return (
    <CanvasActionsContext.Provider value={actions}>
      <ReactFlow<CanvasNode, CanvasEdge>
        proOptions={PRO_OPTIONS}
        nodes={shown}
        edges={graph.edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        nodesConnectable={false}
        elementsSelectable={false}
        selectNodesOnDrag={false}
        deleteKeyCode={null}
        minZoom={0.25}
        maxZoom={2}
        fitView
        onDragOver={onDragOver}
        onDrop={onDrop}
        className="dark"
        style={THEME}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} bgColor="var(--background)" color="color-mix(in oklab, var(--foreground) 16%, transparent)" />
        <EdgeMarkers />
        <CanvasControls slug={workflow.slug} onTidy={() => setMoved({ graph, nodes: graph.nodes })} />
      </ReactFlow>
    </CanvasActionsContext.Provider>
  );
}
