import type { AuditEdge, AuditLayout, AuditModule } from '@relay-v3/contract';

type Port = AuditLayout['ports'][number];
interface Box {
  node: AuditModule;
  more: Port[];
  minHeight: number;
  labels: (ReturnType<typeof caption> & { edge: AuditEdge; y: number; height: number })[];
  col: number;
  x: number;
  y: number;
  width: number;
  height: number;
}
type Point = { x: number; y: number };
const ordered = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : Number(a.id > b.id);

function group<T>(items: readonly T[], key: (item: T) => string) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const list = groups.get(id) ?? [];
    list.push(item);
    groups.set(id, list);
  }
  return groups;
}

function destinationLabel(edge: AuditEdge, modules: Map<string, AuditModule>) {
  if (edge.actualTargetId) return modules.get(edge.actualTargetId)?.label ?? 'Target outside this page';
  return edge.kind === 'bypass' ? 'Unknown destination' : modules.get(edge.toId)?.label;
}

function caption(edge: AuditEdge, modules: Map<string, AuditModule>) {
  const bypass = edge.kind === 'bypass' || !!edge.overlay.boundaryBreakCount;
  const wrong = edge.kind === 'pure' || !!edge.overlay.pureViolationCount;
  const boundary = edge.label.startsWith('Skips ') ? edge.label : 'Boundary break';
  const reasons = [bypass && boundary, wrong && 'Wrong layer'].filter(Boolean);
  const label = reasons.join(' · ') || edge.label;
  const destination = destinationLabel(edge, modules);
  const count = edge.kind === 'bundle' ? edge.memberCount + ' connections' : edge.siteCount;
  return { text: label + ' · ' + count, bypass, wrong, destination };
}

// Endpoints occupy distinct slots on the sides of each card. Each source label
// gets its own row beside its outgoing line, even for parallel edges and loops.
export function layeredLayout(data: AuditLayout, mobile: boolean, heights = new Map<string, number>()) {
  const width = mobile ? 228 : 260;
  const nodes = group(data.nodes, n => n.layerId);
  const columns = mobile || [...nodes.values()].every(members => members.length < 2) ? 1 : 2;
  const modules = new Map(data.nodes.map(n => [n.id, n]));
  const ports = group<Port>(data.ports.filter(p => p.edgeCount > p.drawnCount), p => p.atId);
  const edges = [...data.edges].sort(ordered);
  const outgoing = group(edges, e => e.fromId);
  const incoming = group(edges, e => e.toId);
  const slots = new Map<AuditEdge, number>();
  for (const inputs of incoming.values()) inputs.forEach((edge, slot) => slots.set(edge, slot));
  const bands = [];
  const boxes: Box[] = [];
  const byId = new Map<string, Box>();
  const returns = new Map<AuditEdge, number>();
  function place(node: AuditModule, col: number, y: number) {
    const more = ports.get(node.id) ?? [];
    const minHeight = 24 + (incoming.get(node.id)?.length ?? 0) * 12;
    const estimate = 84 + 18 * Math.floor((node.label.length + node.role.length) / 28) + more.length * 44;
    const height = Math.max(heights.get(node.id) ?? estimate, minHeight);
    let bottom = y + height;
    const labels = (outgoing.get(node.id) ?? []).map(edge => {
      const info = caption(edge, modules);
      const h = heights.get('edge:' + edge.id) ?? Math.max(mobile ? 44 : 28, 12 + 16 * Math.ceil(info.text.length / 28));
      const label = { edge, ...info, y: bottom + 4, height: h };
      bottom += h + 4;
      return label;
    });
    const box = { node, more, minHeight, labels, col, x: 0, y, width, height };
    boxes.push(box);
    byId.set(node.id, box);
    return bottom - y;
  }

  function reserveReturns(row: Box[], y: number) {
    for (const box of row) {
      for (const { edge } of box.labels) {
        const target = byId.get(edge.toId);
        if (target && target.col !== box.col && target.y < box.y) {
          returns.set(edge, y);
          y += 10;
        }
      }
    }
    return y;
  }

  let y = 8;
  for (const layer of data.layers) {
    const members = nodes.get(layer.id);
    if (!members) continue;
    members.sort((a, b) => a.order - b.order || ordered(a, b));
    bands.push({ layer, y });
    y += 30;
    for (let i = 0; i < members.length; i += columns) {
      const first = boxes.length;
      let rowHeight = 0;
      for (const [col, node] of members.slice(i, i + columns).entries()) {
        rowHeight = Math.max(rowHeight, place(node, col, y));
      }
      y += rowHeight + 8;
      // Return across the gap below the row, then up the far side of the target.
      y = reserveReturns(boxes.slice(first), y) + 8;
    }
  }

  const { paths, left, totalWidth } = route(boxes, byId, slots, returns, width, columns);
  const focus = data.focusId ? byId.get(data.focusId) : undefined;
  return { bands, boxes, paths, left, width: totalWidth, height: y, focus };
}

export function initialOffset(drawing: ReturnType<typeof layeredLayout>, viewWidth: number, viewHeight: number, scale = 1) {
  const { width, height, focus } = drawing;
  function offset(size: number, view: number, center: number) {
    return Math.max(0, Math.min(size * scale - view, center * scale - view / 2));
  }
  return {
    x: offset(width, viewWidth, focus ? focus.x + focus.width / 2 : width / 2),
    y: offset(height, viewHeight, focus ? focus.y + focus.height / 2 : 0),
  };
}

function route(boxes: Box[], byId: Map<string, Box>, slots: Map<AuditEdge, number>,
  returns: Map<AuditEdge, number>, width: number, columns: number) {
  const tracks: { gutter: number; low: number; high: number; lane: number }[] = [];
  function track(gutter: number, start: number, end: number) {
    const interval = { gutter, low: Math.min(start, end), high: Math.max(start, end), lane: 0 };
    tracks.push(interval);
    return interval;
  }
  // Interleave columns on a 12px grid relative to the row. Moving a source
  // by at most 6px keeps it inside its label, regardless of measured height.
  const trackY = (box: Box, slot: number) => box.y + box.col * 6 + slot * 12;
  const routes = boxes.flatMap(from => from.labels.map(label => {
    const { edge } = label;
    const to = byId.get(edge.toId)!;
    const center = label.y + label.height / 2;
    const start = trackY(from, Math.round((center - trackY(from, 0)) / 12));
    const end = trackY(to, 1 + slots.get(edge)!);
    const bridge = returns.get(edge);
    const gutter = from.col === to.col && end < start ? from.col * 2 : 1;
    const first = track(gutter, start, bridge ?? end);
    const last = bridge === undefined ? first : track(to.col * 2, bridge, end);
    return { from, to, label, start, end, bridge, first, last };
  }));
  const lanes: number[][] = [[], [], []];
  for (const interval of tracks.sort((a, b) => a.low - b.low || a.high - b.high)) {
    const occupied = lanes[interval.gutter]!;
    const free = occupied.findIndex(end => end + 8 < interval.low);
    interval.lane = free < 0 ? occupied.length : free;
    occupied[interval.lane] = interval.high;
  }
  const gap = (i: number) => 32 + lanes[i]!.length * 10;
  const left = gap(0);
  for (const box of boxes) box.x = left + box.col * (width + gap(1));
  const side = (box: Box, gutter: number) => box.x + (box.col < gutter ? width : 0);
  const x = ({ gutter, lane }: typeof tracks[number]) => gutter === 0 ? left - 18 - lane * 10
    : left + gutter * width + (gutter - 1) * gap(1) + 18 + lane * 10;
  const paths = routes.map(({ from, to, label, start, end, first, last, bridge }) => {
    const points: Point[] = [{ x: side(from, first.gutter), y: start }, { x: x(first), y: start }];
    if (bridge !== undefined) points.push({ x: x(first), y: bridge }, { x: x(last), y: bridge });
    points.push({ x: x(last), y: end }, { x: side(to, last.gutter), y: end });
    return { label, points, from: from.node, to: to.node };
  });
  return { paths, left, totalWidth: left + columns * width + gap(1) + (columns === 1 ? 0 : gap(2)) };
}
