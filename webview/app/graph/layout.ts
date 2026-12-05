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

/** A box that holds other boxes: a milestone holding its slices. */
export interface PlacedGroup<G> {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  data: G;
}

/**
 * One picture of groups in a row, each holding its own boxes laid out left to right by what
 * follows what. A line joins each group to the next. Used for the roadmap: milestones in order,
 * every milestone's slices inside it.
 */
export function layoutGroups<G, N>(
  groups: { id: string; data: G; nodes: { id: string; data: N }[]; edges: { from: string; to: string; kind: string }[] }[],
  options: { width: number; height: number; header: number; pad: number; gap: number; minWidth: number },
): Placed<N> & { groups: PlacedGroup<G>[] } {
  const out: Placed<N> & { groups: PlacedGroup<G>[] } = { nodes: [], edges: [], groups: [], width: 0, height: 0 };
  let x = options.pad;
  const top = options.pad;
  for (const group of groups) {
    const inner = group.nodes.length ? layoutGraph({ nodes: group.nodes, edges: group.edges }, { direction: 'LR', width: options.width, height: options.height }) : { nodes: [], edges: [], width: 0, height: 0 };
    const width = Math.max(options.minWidth, inner.width + options.pad * 2);
    const height = options.header + (group.nodes.length ? inner.height + options.pad : 0);
    // (a narrow set of boxes sits in the middle of a wider group)
    const dx = x + (width - inner.width) / 2;
    const dy = top + options.header;
    out.groups.push({ id: group.id, x, y: top, width, height, data: group.data });
    out.nodes.push(...inner.nodes.map((node) => ({ ...node, x: node.x + dx, y: node.y + dy })));
    out.edges.push(...inner.edges.map((edge) => ({ ...edge, path: edge.path.replace(/([ML])(-?\d+) (-?\d+)/g, (_all, letter: string, px: string, py: string) => `${letter}${Math.round(Number(px) + dx)} ${Math.round(Number(py) + dy)}`) })));
    const before = out.groups.at(-2);
    if (before) {
      const y = Math.round(top + options.header / 2);
      out.edges.push({ from: before.id, to: group.id, kind: 'next', path: `M${Math.round(before.x + before.width)} ${y} L${Math.round(x)} ${y}` });
    }
    x += width + options.gap;
    out.height = Math.max(out.height, top + height + options.pad);
  }
  out.width = x - options.gap + options.pad;
  return out;
}

/** Where a canvas is looking: moved by x and y, scaled by k. */
export interface Look {
  x: number;
  y: number;
  k: number;
}

export const ZOOM = { min: 0.25, max: 2 } as const;

/** Zooms by a factor, keeping the point under the pointer where it is. */
export function zoomAt(look: Look, point: { x: number; y: number }, factor: number): Look {
  const k = Math.min(ZOOM.max, Math.max(ZOOM.min, look.k * factor));
  const ratio = k / look.k;
  return { k, x: point.x - (point.x - look.x) * ratio, y: point.y - (point.y - look.y) * ratio };
}

/** The smallest scale a canvas opens at: box text stays about 12px on screen. */
export const READABLE = 0.9;

type Boxed = { x: number; y: number; width: number; height: number };

/**
 * The look that shows the whole picture, centred, never enlarged past its real size and never
 * smaller than `floor`. When the picture is larger than the box at that floor, it opens on its
 * first box (the root) instead: on each axis the root is either put at the start (when it sits
 * near the start of the picture) or in the middle, and never outside the box.
 */
export function fitTo(content: { width: number; height: number; nodes?: Boxed[] }, box: { width: number; height: number }, pad = 16, floor: number = ZOOM.min): Look {
  if (!content.width || !content.height || !box.width || !box.height) {
    return { x: 0, y: 0, k: 1 };
  }
  const k = Math.min(1, Math.max(floor, Math.min((box.width - pad * 2) / content.width, (box.height - pad * 2) / content.height)));
  const root = content.nodes?.[0];
  const place = (boxSize: number, contentSize: number, start: number, size: number) => {
    if (!root || contentSize * k <= boxSize) {
      return (boxSize - contentSize * k) / 2;
    }
    const lead = start + size / 2 < contentSize / 2;
    const at = lead ? pad - start * k : boxSize / 2 - (start + size / 2) * k;
    // (the root stays whole inside the box)
    return Math.min(boxSize - pad - (start + size) * k, Math.max(pad - start * k, at));
  };
  return { k, x: place(box.width, content.width, root?.x ?? 0, root?.width ?? 0), y: place(box.height, content.height, root?.y ?? 0, root?.height ?? 0) };
}
