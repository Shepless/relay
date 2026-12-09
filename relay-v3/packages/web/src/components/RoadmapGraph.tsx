import { isDone, isInFlight, needsOwner, type RpcOutput, type SliceId, type SliceStatus } from '@relay-v3/contract';
import { Handle, Position, ReactFlow, type Edge, type Node, type NodeHandle, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { createContext, useContext, useMemo, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react';
import { cn } from '../ui/cn';
import { statusOf } from './WorkBoard';
import { SliceStatusBadge } from '../ui/status-badge';
import { SliceStatusDot } from '../ui/status-dot';
import { WorkTypeBadge } from './WorkTypeBadge';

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
  readonly status: SliceStatus;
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
  const rows = milestone.slices.map((slice) => ({ slice, status: statusOf(slice) }));
  const statuses = new Map(rows.map(({ slice, status }) => [slice.sliceId, status]));
  const nodes = rows.map(({ slice, status }): SliceNode => {
    const across = depths.get(slice.sliceId) ?? 0;
    const along = filled.get(across) ?? 0;
    filled.set(across, along + 1);
    const position = vertical
      ? { x: along * (NODE_W + GAP_ALONG), y: across * (NODE_H + GAP_ACROSS) }
      : { x: across * (NODE_W + GAP_ACROSS), y: along * (NODE_H + GAP_ALONG) };
    return {
      id: slice.sliceId, type: 'slice', position,
      width: NODE_W, height: NODE_H, handles: handlesFor(vertical), draggable: false, connectable: false, deletable: false,
      data: { slice, status, vertical },
    };
  });
  const edges = milestone.slices.flatMap((slice) =>
    slice.deps.flatMap((dep): Edge[] => {
      const status = statuses.get(dep);
      if (status === undefined) return [];
      const met = isDone(status);
      return [{
        id: `${dep}>${slice.sliceId}`, source: dep, target: slice.sliceId, sourceHandle: 'out', targetHandle: 'in', type: 'smoothstep',
        className: met ? 'dep-met' : 'dep-waiting',
        style: { stroke: 'var(--muted-foreground)', strokeWidth: 1.5, ...(met ? {} : { strokeDasharray: '5 4' }) },
      }];
    }));
  return { nodes, edges };
}

const OpenContext = createContext<(sliceId: SliceId) => void>(() => undefined);

function SliceGraphNode({ data }: NodeProps<SliceNode>) {
  const open = useContext(OpenContext);
  const { slice, status, vertical } = data;
  const owner = needsOwner(status);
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
        'flex size-full cursor-pointer items-center gap-2 overflow-hidden rounded-lg border border-border bg-card px-2.5 text-left outline-none hover:border-muted-foreground focus-visible:border-primary',
        owner && 'border-primary/60',
      )}
    >
      <Handle type="target" id="in" position={vertical ? Position.Top : Position.Left} isConnectable={false} className="size-px border-0 opacity-0" style={HANDLE} />
      <SliceStatusDot kind={status.kind} />
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[13px] font-medium text-foreground">{slice.title}</span>
        <span className="flex min-w-0 items-center gap-1.5">
          <WorkTypeBadge slug={slice.workflowSlug} className="px-1 py-0 text-[10px]" />
          {isInFlight(status) && slice.currentStep !== null
            ? <span className="truncate font-mono text-[11px] text-muted-foreground">{slice.currentStep}</span>
            : <SliceStatusBadge status={status} className="block min-w-0 shrink truncate px-1 py-0 text-[10px]" />}
        </span>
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
