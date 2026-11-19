import { graphlib, layout } from '@dagrejs/dagre';

/**
 * Lays a graph out without a DOM (so it is unit tested): every node gets a place, every edge the
 * points of its line. `TB` runs top to bottom (a narrow pane), `LR` left to right (a wide one).
 */
export interface Placed<N> {
  nodes: { id: string; x: number; y: number; width: number; height: number; data: N }[];
  edges: { from: string; to: string; kind: string; path: string }[];
  width: number;
  height: number;
}

export function layoutGraph<N>(input: { nodes: { id: string; data: N }[]; edges: { from: string; to: string; kind: string }[] }, options: { direction: 'TB' | 'LR'; width: number; height: number }): Placed<N> {
  const graph = new graphlib.Graph();
  graph.setGraph({ rankdir: options.direction, nodesep: 18, ranksep: options.direction === 'TB' ? 34 : 56, marginx: 12, marginy: 12 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of input.nodes) {
    graph.setNode(node.id, { width: options.width, height: options.height });
  }
  const known = new Set(input.nodes.map((node) => node.id));
  // A line back to an earlier step is drawn, but does not decide where anything sits
  const forward = input.edges.filter((edge) => known.has(edge.from) && known.has(edge.to) && edge.from !== edge.to);
  for (const edge of forward) {
    graph.setEdge(edge.from, edge.to);
  }
  layout(graph);
  const at = (id: string) => graph.node(id) as { x: number; y: number };
  const nodes = input.nodes.map((node) => ({ id: node.id, x: at(node.id).x - options.width / 2, y: at(node.id).y - options.height / 2, width: options.width, height: options.height, data: node.data }));
  const edges = forward.map((edge) => {
    const points = ((graph.edge(edge.from, edge.to) as { points?: { x: number; y: number }[] } | undefined)?.points ?? []).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y));
    const path = points.length ? points.map((point, index) => `${index ? 'L' : 'M'}${Math.round(point.x)} ${Math.round(point.y)}`).join(' ') : `M${Math.round(at(edge.from).x)} ${Math.round(at(edge.from).y)} L${Math.round(at(edge.to).x)} ${Math.round(at(edge.to).y)}`;
    return { ...edge, path };
  });
  const size = graph.graph() as { width?: number; height?: number };
  return { nodes, edges, width: Math.ceil(size.width ?? 0), height: Math.ceil(size.height ?? 0) };
}
