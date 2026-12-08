import type { RpcOutput, SliceId } from '@relay-v3/contract';
import { Handle, Position, ReactFlow, type Edge, type Node, type NodeHandle, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { createContext, useContext, useMemo, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react';
import { cn } from '../ui/cn';

/**
 * A milestone's slices as a read-only dependency graph on `@xyflow/react`: laid out by dependency depth (left→right,
 * top→bottom on a phone), an edge solid once its dependency is met and dashed while it waits. Clicking a node, or
 * Enter/Space on it, opens that slice; nothing is edited here.
 */

type PlanMilestone = RpcOutput<'roadmap.get'>['milestones'][number];
type PlanSlice = PlanMilestone['slices'][number];

interface RoadmapGraphProps {
  readonly milestone: PlanMilestone;
  readonly onOpen: (sliceId: SliceId) => void;
}

const NODE_W = 176;
const NODE_H = 46;
const GAP_ACROSS = 56;
const GAP_ALONG = 14;
const PHONE = '(max-width: 639px)';
const MET = new Set<PlanSlice['state']>(['completed', 'released']);

/** What a slice held for the owner asks of them, by its hold code; any other code asks for a look. */
export const OWNER_CUE: Readonly<Record<string, string>> = {
  needs_decision: 'Decide',
  no_available_model: 'Pick a model',
  no_cross_family_reviewer: 'Add a reviewer',
  escalation_exhausted: 'Retry',
  quota_exhausted: 'Wait for quota',
  baseline_failing: 'Fix baseline',
  owner_requested: 'Needs you',
};

/** A state as the owner reads it: `completed` is merged work. */
export const STATE_WORD: Readonly<Record<PlanSlice['state'], string>> = {
  planned: 'Planned', queued: 'Queued', active: 'Running', awaiting_gate: 'At gate', completed: 'Merged', released: 'Released',
};

const DOT: Readonly<Record<PlanSlice['state'], string>> = {
  planned: 'border border-muted-foreground bg-transparent',
  queued: 'bg-info',
  active: 'bg-primary',
  awaiting_gate: 'bg-warning',
  completed: 'bg-success',
  released: 'bg-success ring-2 ring-success/35',
};

type Standing = Pick<PlanSlice, 'state' | 'holdKind'>;
/** At its gate for the owner: the runner enters a gate with no hold, and an owner hold there is the same wait. */
export const atGate = ({ state, holdKind }: Standing): boolean => state === 'awaiting_gate' && (holdKind === null || holdKind === 'owner');
export const waitsOnOwner = (slice: Standing): boolean => slice.holdKind === 'owner' || atGate(slice);

/** The one cue a node carries: what the owner must do, else the step it is on, else where it stands. */
function cueOf(slice: PlanSlice): string {
  if (atGate(slice)) return 'Approve gate';
  if (slice.holdKind === 'owner') return OWNER_CUE[slice.holdCode ?? ''] ?? 'Needs you';
  return slice.currentStep ?? STATE_WORD[slice.state];
}

/**
 * Each slice's column: the longest chain of its dependencies inside the milestone. A dependency outside it does not
 * place the slice; a cycle (never valid, but never trusted) is cut where it is met again.
 */
function depthsOf(slices: readonly PlanSlice[]): Map<SliceId, number> {
  const byId = new Map(slices.map((slice) => [slice.sliceId, slice]));
  const depth = new Map<SliceId, number>();
  const visiting = new Set<SliceId>();
  const visit = (id: SliceId): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const deps = (byId.get(id)?.deps ?? []).filter((dep) => byId.has(dep));
    const own = deps.length === 0 ? 0 : Math.max(...deps.map(visit)) + 1;
    visiting.delete(id);
    depth.set(id, own);
    return own;
  };
  slices.forEach((slice) => visit(slice.sliceId));
  return depth;
}

interface SliceNodeData extends Record<string, unknown> {
  readonly slice: PlanSlice;
  readonly vertical: boolean;
}
type SliceNode = Node<SliceNodeData, 'slice'>;

/** In and out handles declared up front, so edges draw before anything is measured. */
const handlesFor = (vertical: boolean): NodeHandle[] =>
  vertical
    ? [{ id: 'in', type: 'target', position: Position.Top, x: NODE_W / 2, y: 0 }, { id: 'out', type: 'source', position: Position.Bottom, x: NODE_W / 2, y: NODE_H }]
    : [{ id: 'in', type: 'target', position: Position.Left, x: 0, y: NODE_H / 2 }, { id: 'out', type: 'source', position: Position.Right, x: NODE_W, y: NODE_H / 2 }];

/** The milestone as nodes and edges: columns by depth, roadmap order within a column. */
function layout(milestone: PlanMilestone, vertical: boolean): { nodes: SliceNode[]; edges: Edge[] } {
  const depths = depthsOf(milestone.slices);
  const filled = new Map<number, number>();
  const states = new Map(milestone.slices.map((slice) => [slice.sliceId, slice.state]));
  const nodes = milestone.slices.map((slice): SliceNode => {
    const across = depths.get(slice.sliceId) ?? 0;
    const along = filled.get(across) ?? 0;
    filled.set(across, along + 1);
    const position = vertical
      ? { x: along * (NODE_W + GAP_ALONG), y: across * (NODE_H + GAP_ACROSS) }
      : { x: across * (NODE_W + GAP_ACROSS), y: along * (NODE_H + GAP_ALONG) };
    return {
      id: slice.sliceId, type: 'slice', position,
      width: NODE_W, height: NODE_H, handles: handlesFor(vertical), draggable: false, connectable: false, deletable: false,
      data: { slice, vertical },
    };
  });
  const edges = milestone.slices.flatMap((slice) =>
    slice.deps.filter((dep) => states.has(dep)).map((dep): Edge => {
      const met = MET.has(states.get(dep) ?? 'planned');
      return {
        id: `${dep}>${slice.sliceId}`, source: dep, target: slice.sliceId, sourceHandle: 'out', targetHandle: 'in', type: 'smoothstep',
        className: met ? 'dep-met' : 'dep-waiting',
        style: { stroke: 'var(--muted-foreground)', strokeWidth: 1.5, ...(met ? {} : { strokeDasharray: '5 4' }) },
      };
    }));
  return { nodes, edges };
}

const OpenContext = createContext<(sliceId: SliceId) => void>(() => undefined);

function SliceGraphNode({ data }: NodeProps<SliceNode>) {
  const open = useContext(OpenContext);
  const { slice, vertical } = data;
  const owner = waitsOnOwner(slice);
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    open(slice.sliceId);
  };
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={slice.title}
      data-slice={slice.sliceId}
      onKeyDown={onKey}
      className={cn(
        'flex size-full cursor-pointer items-center gap-2 rounded-lg border border-border bg-card px-2.5 text-left outline-none hover:border-muted-foreground focus-visible:border-primary',
        owner && 'border-primary/60',
      )}
    >
      <Handle type="target" id="in" position={vertical ? Position.Top : Position.Left} isConnectable={false} className="size-px border-0 opacity-0" style={HANDLE} />
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', owner ? 'bg-primary ring-2 ring-primary/35' : DOT[slice.state])} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[13px] font-medium text-foreground">{slice.title}</span>
        <span className={cn('truncate font-mono text-[11px]', owner ? 'text-primary' : 'text-muted-foreground')}>{cueOf(slice)}</span>
      </span>
      <Handle type="source" id="out" position={vertical ? Position.Bottom : Position.Right} isConnectable={false} className="size-px border-0 opacity-0" style={HANDLE} />
    </div>
  );
}

/** Inline, because React Flow's own `@layer xyflow` comes after Tailwind's layers and would win over a utility class. */
const HANDLE: CSSProperties = { minWidth: 0, minHeight: 0 };
const NODE_TYPES = { slice: SliceGraphNode };
const THEME = { '--xy-background-color': 'var(--background)', '--xy-node-border-radius': '8px' } as CSSProperties;

function subscribePhone(listener: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const query = window.matchMedia(PHONE);
  query.addEventListener('change', listener);
  return () => query.removeEventListener('change', listener);
}
const isPhone = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia(PHONE).matches;

export function RoadmapGraph({ milestone, onOpen }: RoadmapGraphProps) {
  const vertical = useSyncExternalStore(subscribePhone, isPhone, () => false);
  const graph = useMemo(() => layout(milestone, vertical), [milestone, vertical]);
  if (milestone.slices.length === 0) return <p className="text-[13px] text-muted-foreground">This milestone has no slices yet.</p>;
  return (
    <OpenContext.Provider value={onOpen}>
      <div className="h-[420px] w-full overflow-hidden rounded-[var(--radius)] border border-border" aria-label={`${milestone.title} dependency graph`} role="group">
        <ReactFlow<SliceNode, Edge>
          key={`${milestone.milestoneId}:${vertical ? 'v' : 'h'}`} // fitView fits on mount only: refit for a new milestone or orientation
          nodes={graph.nodes}
          edges={graph.edges}
          nodeTypes={NODE_TYPES}
          nodesConnectable={false}
          nodesDraggable={false}
          elementsSelectable={false}
          deleteKeyCode={null}
          onNodeClick={(_, node) => onOpen(node.data.slice.sliceId)}
          fitView
          minZoom={0.25}
          maxZoom={1.5}
          className="dark"
          style={THEME}
        />
      </div>
    </OpenContext.Provider>
  );
}
