import { graphlib, layout } from '@dagrejs/dagre';

import type { BoardMilestone, BoardModel, BoardSlice } from './BoardModel';

/**
 * The Plan tab's flow diagram, built from the board model without a DOM (so it is unit
 * tested): the milestones as a spine (left to right, or top to bottom in a narrow view), and
 * each expanded milestone as a container holding its slices, laid out by dagre along their
 * `depends:` edges in the same direction. The page
 * (webview/plan) hands the result to React Flow as it is.
 */

export const MILESTONE_SIZE = { width: 240, height: 112 } as const;
export const SLICE_SIZE = { width: 210, height: 78 } as const;
/** Room inside an expanded milestone around its slices: the header on top, a margin elsewhere. */
export const GROUP_PAD = { top: 56, side: 28, bottom: 28 } as const;
/** Space between milestones on the spine. */
const SPINE_GAP = 84;

const DONE = new Set(['verified', 'shipped']);

/** Which way work flows: `LR` left to right (wide views), `TB` top to bottom (the narrow sidebar). */
export type FlowDirection = 'LR' | 'TB';

/** A milestone, collapsed or expanded (the container's header shows the same). */
export type MilestoneNodeData = {
  id: string;
  title: string;
  status: string;
  done: number;
  total: number;
  progressPct: number;
  expandedDelta: number;
  summaryCount: number;
  summary: string[];
  building: number;
  roadmapPath?: string;
  /** Has slices to show inside it. */
  canExpand: boolean;
  /** Scoped with no milestone roadmap yet: offer Plan Milestone. */
  canPlan: boolean;
  expanded: boolean;
  /** Where the node's edges attach (left/right or top/bottom). */
  direction: FlowDirection;
};

export type SliceNodeData = {
  milestoneId: string;
  roadmapPath?: string;
  slice: BoardSlice;
  direction: FlowDirection;
};

interface NodeBase { id: string; position: { x: number; y: number }; width: number; height: number }
export type MilestoneFlowNode = NodeBase & { type: 'milestone' | 'milestoneGroup'; data: MilestoneNodeData };
export type SliceFlowNode = NodeBase & { type: 'slice'; parentId: string; extent: 'parent'; data: SliceNodeData };
export type PlanFlowNode = MilestoneFlowNode | SliceFlowNode;

export interface PlanFlowEdge {
  id: string;
  source: string;
  target: string;
  type: 'smoothstep';
  animated: boolean;
  /** Draw an arrow head (dependency edges). */
  arrow: boolean;
  kind: 'spine' | 'depends';
  className?: string;
}

export const milestoneNodeId = (id: string) => `m:${id}`;
export const sliceNodeId = (milestoneId: string, specFile: string) => `s:${milestoneId}:${specFile}`;

/** The slice a `depends:` entry names, matched as BoardModel matches it (file, path, or file name). */
function findSlice(all: readonly BoardSlice[], dep: string): BoardSlice | undefined {
  const base = (p: string) => p.split('/').pop() ?? p;
  return all.find(x => x.specFile === dep || x.specPath === dep || base(x.specFile) === base(dep));
}

/** (no undefined fields: the page gets exactly this, as JSON) */
function milestoneData(m: BoardMilestone, expanded: boolean, direction: FlowDirection): MilestoneNodeData {
  return {
    id: m.id, title: m.title, status: m.status, done: m.done, total: m.total, progressPct: m.progressPct,
    expandedDelta: m.expandedDelta ?? 0, summaryCount: m.summary.length, summary: [...m.summary], building: m.building,
    ...(m.roadmapPath ? { roadmapPath: m.roadmapPath } : {}), canExpand: m.slices.length > 0, canPlan: m.canPlan, expanded, direction,
  };
}

/**
 * Work flows along a dependency edge: the slice it leads to is being built, or its source is
 * done and the slice it leads to is free to start (and not done itself).
 */
export function isLiveDependency(source: BoardSlice, target: BoardSlice): boolean {
  return target.status === 'building' || (DONE.has(source.status) && target.unblocked && !DONE.has(target.status));
}

/** An expanded milestone: its container size, its slices (positions inside it) and its dependency edges. */
function layoutGroup(m: BoardMilestone, groupId: string, direction: FlowDirection): { width: number; height: number; children: SliceFlowNode[]; edges: PlanFlowEdge[] } {
  const g = new graphlib.Graph();
  g.setGraph({ rankdir: direction, nodesep: 24, ranksep: 56, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  const ids = new Map(m.slices.map(s => [s, sliceNodeId(m.id, s.specFile)]));
  for (const s of m.slices) { g.setNode(ids.get(s)!, { width: SLICE_SIZE.width, height: SLICE_SIZE.height }); }
  const edges: PlanFlowEdge[] = [];
  for (const s of m.slices) {
    for (const dep of s.depends) {
      const from = findSlice(m.slices, dep);
      if (!from || from === s) { continue; }
      const source = ids.get(from)!, target = ids.get(s)!;
      if (edges.some(e => e.source === source && e.target === target)) { continue; }
      g.setEdge(source, target);
      const animated = isLiveDependency(from, s);
      edges.push({ id: `d:${source}->${target}`, source, target, type: 'smoothstep', animated, arrow: true, kind: 'depends', className: animated ? 'pf-edge live' : 'pf-edge' });
    }
  }
  layout(g);
  // dagre gives centres: shift so the top-left slice sits at the padding
  const placed = m.slices.map(s => { const n = g.node(ids.get(s)!); return { s, x: n.x - SLICE_SIZE.width / 2, y: n.y - SLICE_SIZE.height / 2 }; });
  const minX = Math.min(...placed.map(p => p.x)), minY = Math.min(...placed.map(p => p.y));
  const maxX = Math.max(...placed.map(p => p.x + SLICE_SIZE.width)), maxY = Math.max(...placed.map(p => p.y + SLICE_SIZE.height));
  const width = Math.max(MILESTONE_SIZE.width, Math.round(maxX - minX + GROUP_PAD.side * 2));
  const height = Math.round(maxY - minY + GROUP_PAD.top + GROUP_PAD.bottom);
  const children: SliceFlowNode[] = placed.map(({ s, x, y }) => ({
    id: ids.get(s)!, type: 'slice', parentId: groupId, extent: 'parent',
    position: { x: Math.round(x - minX + GROUP_PAD.side), y: Math.round(y - minY + GROUP_PAD.top) },
    width: SLICE_SIZE.width, height: SLICE_SIZE.height,
    data: { milestoneId: m.id, ...(m.roadmapPath ? { roadmapPath: m.roadmapPath } : {}), slice: s, direction },
  }));
  return { width, height, children, edges };
}

/**
 * The diagram for a board: milestones joined by spine edges along `direction` (`LR`: left to
 * right, each vertically centred on one line; `TB`: top to bottom, horizontally centred); a milestone in `expandedIds` with slices becomes a `milestoneGroup`
 * container (same node id) with its slices inside. Containers come before their children,
 * as React Flow requires.
 */
export function buildPlanFlowGraph(board: BoardModel, expandedIds: ReadonlySet<string>, direction: FlowDirection = 'LR'): { nodes: PlanFlowNode[]; edges: PlanFlowEdge[] } {
  const nodes: PlanFlowNode[] = [];
  const edges: PlanFlowEdge[] = [];
  const vertical = direction === 'TB';
  /** How far along the spine the next milestone starts. */
  let along = 0;
  /** A node of this size at the current spot, centred across the spine. */
  const place = (width: number, height: number) => vertical ? { x: -Math.round(width / 2), y: along } : { x: along, y: -Math.round(height / 2) };
  let prev: string | undefined;
  for (const m of board.milestones) {
    const id = milestoneNodeId(m.id);
    if (expandedIds.has(m.id) && m.slices.length) {
      const group = layoutGroup(m, id, direction);
      nodes.push({ id, type: 'milestoneGroup', position: place(group.width, group.height), width: group.width, height: group.height, data: milestoneData(m, true, direction) });
      nodes.push(...group.children);
      edges.push(...group.edges);
      along += (vertical ? group.height : group.width) + SPINE_GAP;
    } else {
      nodes.push({ id, type: 'milestone', position: place(MILESTONE_SIZE.width, MILESTONE_SIZE.height), width: MILESTONE_SIZE.width, height: MILESTONE_SIZE.height, data: milestoneData(m, false, direction) });
      along += (vertical ? MILESTONE_SIZE.height : MILESTONE_SIZE.width) + SPINE_GAP;
    }
    if (prev) {
      edges.push({ id: `spine:${prev}->${id}`, source: prev, target: id, type: 'smoothstep', animated: m.status === 'active', arrow: false, kind: 'spine', className: 'pf-spine' });
    }
    prev = id;
  }
  return { nodes, edges };
}

/** Milestones expanded when the Plan tab first opens: the active ones with slices, else the first with slices. */
export function defaultExpandedMilestones(board: BoardModel): Set<string> {
  const active = board.milestones.filter(m => m.status === 'active' && m.slices.length).map(m => m.id);
  if (active.length) { return new Set(active); }
  const first = board.milestones.find(m => m.slices.length);
  return new Set(first ? [first.id] : []);
}
