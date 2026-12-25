// Where the System Map puts every part and line.
import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';
import {
  boxesOverlap, CARD_SIZES, COL_GAP, labelWidth, lineCrosses, ROW_SIZE, tierGroups,
  type Box, type MapData, type MapFlow, type MapNode, type Point,
} from './system-map-data';
import { headingBoxes, mapFrame, placeExternals, planRails, routeByHand, type MapFrame, type Rails } from './system-map-frame';

export type Side = 'top' | 'bottom' | 'left' | 'right';
export interface MapEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** Only used until ELK has routed the line. */
  readonly sourceSide: Side;
  readonly targetSide: Side;
  readonly label: string;
  readonly runtime: boolean;
  /** Touches the selected part. */
  readonly on: boolean;
  /** Something else is lit. */
  readonly dimmed: boolean;
  /** ELK's orthogonal route, start to end. */
  readonly points?: readonly Point[];
  /** Where the label sits, clear of every card and other label. */
  readonly labelBox?: Box;
}
type Route = Required<Pick<MapEdge, 'points'>> & Pick<MapEdge, 'labelBox'>;
/** Where everything sits, whatever part is selected. */
export interface ElkMapLayout {
  readonly nodes: readonly MapNode[];
  /** The route of every drawn connection by its ID. */
  readonly routes: ReadonlyMap<string, Route>;
  readonly frame: MapFrame;
}

const LABEL_H = 18;
const TIER_GAP = 88;

/** Everything that moves a card or a line, and nothing else: equal keys lay out identically, whatever a card says. */
export function mapLayoutKey({ tiers, roles, flows }: MapData, compact: boolean): string {
  return JSON.stringify([
    compact,
    tiers.map(({ id, order, label, subtitle }) => [id, order, label, subtitle]),
    roles.map((role) => [role.id, role.kind, role.tierId]),
    flows.map(({ id, fromRoleId, toRoleId, label, runtime }) => [id, fromRoleId, toRoleId, label, runtime]),
  ]);
}

/** The connections drawn: a common module is used by nearly everything, so its lines stay off the map. */
function drawnFlows({ roles, flows }: MapData): MapFlow[] {
  const shared = new Set(roles.filter((role) => role.kind === 'shared').map((role) => role.id));
  return flows.filter((flow) => !shared.has(flow.fromRoleId) && !shared.has(flow.toRoleId));
}

/** Deterministic layer layout, drawn at once while ELK works: the same view always gives the same picture. */
export function layoutMap(data: MapData, compact: boolean): MapNode[] {
  const size = CARD_SIZES[compact ? 'compact' : 'full'].main;
  const groups = tierGroups(data);
  const columns = Math.min(ROW_SIZE, Math.max(1, ...groups.map((group) => group.roles.length)));
  const rowWidth = (count: number) => count * (size.width + COL_GAP) - COL_GAP;
  const mains: MapNode[] = [];
  let y = 0;
  for (const { roles } of groups) {
    for (let start = 0; start < roles.length; start += ROW_SIZE) {
      const row = roles.slice(start, start + ROW_SIZE);
      const x = (rowWidth(columns) - rowWidth(row.length)) / 2;
      row.forEach((role, index) => mains.push({ role, kind: 'main', x: x + index * (size.width + COL_GAP), y, ...size }));
      y += size.height + TIER_GAP;
    }
  }
  return [...mains, ...placeExternals(data, mains, [], compact)];
}

/** Straight sides for the first paint, before ELK has routed the lines. */
function sidesOf(from: MapNode, to: MapNode): readonly [Side, Side] {
  if (to.y >= from.y + from.height) return ['bottom', 'top'];
  if (from.y >= to.y + to.height) return ['top', 'bottom'];
  return to.x > from.x ? ['right', 'left'] : ['left', 'right'];
}

export function mapEdges(data: MapData, nodes: readonly MapNode[], selectedId: string | null): MapEdge[] {
  const byId = new Map(nodes.map((node) => [node.role.id, node]));
  // A selected common module has no lines, so it lights and dims none.
  const selected = selectedId !== null && byId.get(selectedId)?.role.kind !== 'shared' ? selectedId : null;
  return drawnFlows(data).flatMap((flow) => {
    const from = byId.get(flow.fromRoleId);
    const to = byId.get(flow.toRoleId);
    if (!from || !to) return [];
    const [sourceSide, targetSide] = sidesOf(from, to);
    const on = selected !== null && (flow.fromRoleId === selected || flow.toRoleId === selected);
    return [{
      id: flow.id, source: flow.fromRoleId, target: flow.toRoleId, sourceSide, targetSide, label: flow.label,
      runtime: flow.runtime, on, dimmed: selected !== null && !on,
    }];
  });
}

const ELK_OPTIONS: Readonly<Record<string, string>> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'DOWN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.partitioning.activate': 'true',
  // Parts with no connection still belong in their tier, not off to one side.
  'elk.separateConnectedComponents': 'false',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.spacing.nodeNode': '56',
  'elk.spacing.edgeNode': '24',
  'elk.spacing.edgeEdge': '18',
  'elk.layered.spacing.nodeNodeBetweenLayers': String(TIER_GAP),
  'elk.layered.spacing.edgeNodeBetweenLayers': '24',
  'elk.layered.spacing.edgeEdgeBetweenLayers': '18',
};

/**
 * Network simplex centres cards best, but its time climbs steeply with the lines (over a second at about 70) and layout
 * blocks the page. Past this many, linear segments give a map of much the same size in a fraction of the time.
 */
const MAX_SIMPLEX_FLOWS = 40;

/** The rows of the first-paint layout, top to bottom: cards of one row share their height. */
const rowsOf = (mains: readonly MapNode[]): MapNode[][] =>
  [...new Set(mains.map((node) => node.y))].map((y) => mains.filter((node) => node.y === y));

/**
 * Where each line leaves or enters its cards, as ports on their rows: downward lines from a card's bottom into a top,
 * upward ones the other way, spread across the card in the order of the cards at their other ends.
 */
function portsOf(rows: readonly (readonly MapNode[])[], edges: readonly MapEdge[]) {
  const place = new Map(rows.flatMap((row, index) => row.map((node) => [node.role.id, { node, index, start: row[0]!.x }] as const)));
  const ends = edges.flatMap((edge) => {
    const from = place.get(edge.source);
    const to = place.get(edge.target);
    if (!from || !to || from.index === to.index) return [];
    const down = from.index < to.index;
    return [
      { id: `${edge.id}:from`, at: from, other: to.node.x, side: down ? 'SOUTH' : 'NORTH' },
      { id: `${edge.id}:to`, at: to, other: from.node.x, side: down ? 'NORTH' : 'SOUTH' },
    ];
  });
  return rows.map((_, index) => ends.filter((end) => end.at.index === index).map((end) => {
    const shared = ends.filter((each) => each.at.node === end.at.node && each.side === end.side).sort((a, b) => a.other - b.other);
    const { node, start } = end.at;
    const x = node.x - start + (node.width * (shared.indexOf(end) + 1)) / (shared.length + 1);
    return { id: end.id, x, y: end.side === 'SOUTH' ? node.height : 0, width: 0, height: 0, layoutOptions: { 'elk.port.side': end.side } };
  }));
}

/**
 * ELK lays out the layers alone, one node per row so a row can never split; lines within a row and to the external
 * column are wired afterwards, on rails in a strip that counts as part of the row above it.
 */
function toElkGraph(rows: readonly (readonly MapNode[])[], edges: readonly MapEdge[], { strips }: Rails): ElkNode {
  const ports = portsOf(rows, edges);
  const wired = new Set(ports.flat().map((port) => port.id));
  const between = edges.filter((edge) => wired.has(`${edge.id}:from`));
  return {
    id: 'system-map',
    layoutOptions: { ...ELK_OPTIONS, 'elk.layered.nodePlacement.strategy': between.length > MAX_SIMPLEX_FLOWS ? 'LINEAR_SEGMENTS' : 'NETWORK_SIMPLEX' },
    children: rows.map((row, index) => {
      const last = row[row.length - 1]!;
      const strip = strips.get(row[0]!.y) ?? 0;
      return {
        id: `row:${index}`, width: last.x + last.width - row[0]!.x, height: row[0]!.height + strip, ports: ports[index]!.map((port) => (port.y > 0 ? { ...port, y: port.y + strip } : port)),
        layoutOptions: { 'elk.partitioning.partition': String(index), 'elk.portConstraints': 'FIXED_POS' },
      };
    }),
    edges: between.map((edge) => ({
      id: edge.id, sources: [`${edge.id}:from`], targets: [`${edge.id}:to`],
    })),
  };
}

/** ELK has no line to place a common module by, so each of their rows is centred under the layers above. */
function centreCommon(mains: readonly MapNode[]): MapNode[] {
  const layered = mains.filter((node) => node.role.kind !== 'shared');
  if (layered.length === 0) return [...mains];
  const middle = (cards: readonly MapNode[]) => (Math.min(...cards.map((node) => node.x)) + Math.max(...cards.map((node) => node.x + node.width))) / 2;
  const centre = middle(layered);
  return mains.map((node) => (node.role.kind === 'shared' ? { ...node, x: node.x + centre - middle(mains.filter((each) => each.role.kind === 'shared' && each.y === node.y)) } : node));
}

/** ELK's route between two cards, its ends drawn up through the strip under a row to the card itself. */
function routeOf(edge: ElkExtendedEdge | undefined, from: MapNode, to: MapNode): Point[] | undefined {
  const section = edge?.sections?.[0];
  if (!section) return undefined;
  const onto = ({ x, y }: Point, card: MapNode) => ({ x, y: Math.min(y, card.y + card.height) });
  return [onto(section.startPoint, from), ...(section.bendPoints ?? []).map(({ x, y }) => ({ x, y })), onto(section.endPoint, to)];
}

/** How far along a stretch to try a label: its middle first, then outward to both ends. */
const ALONG = Array.from({ length: 41 }, (_, i) => 0.5 + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.025);

/** Places along a route, middles of its stretches first, where a label could sit on or beside the line. */
function* labelSpots(points: readonly Point[], width: number): Generator<Box> {
  for (const t of ALONG) {
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const x = a.x + (b.x - a.x) * t - width / 2;
      const y = a.y + (b.y - a.y) * t - LABEL_H / 2;
      for (const shift of [0, width / 2 + 6, -width / 2 - 6]) {
        for (const lift of [0, -LABEL_H / 2 - 4, LABEL_H / 2 + 4]) yield { x: x + shift, y: y + lift, width, height: LABEL_H };
      }
    }
  }
}

/** Narrower boxes to try where the whole label has no room: the text is cut short there and its tooltip has the rest. */
const SHORT_LABELS = [120, 72];

/**
 * The first clear spot along the line that no other line runs through, cutting the label short if it must; failing that, one
 * a line runs behind. A label with nowhere clear to go is left off rather than drawn over a card, a heading or another label.
 */
function placeLabel(edge: MapEdge, taken: readonly Box[], others: readonly (readonly Point[])[]): Box | undefined {
  const full = labelWidth(edge.label);
  let fallback: Box | undefined;
  for (const width of [full, ...SHORT_LABELS.filter((short) => short < full)]) {
    for (const spot of labelSpots(edge.points ?? [], width)) {
      if (taken.some((other) => boxesOverlap(spot, other))) continue;
      if (!others.some((line) => lineCrosses(line, spot))) return spot;
      fallback ??= spot;
    }
  }
  return fallback;
}

let elk: InstanceType<typeof ELK> | undefined;

/** Layered, orthogonal layout: lines run round the cards and labels sit clear of them. Selecting never moves a card. */
export async function layoutMapWithElk(data: MapData, compact: boolean): Promise<ElkMapLayout> {
  const initial = layoutMap(data, compact);
  const resting = mapEdges(data, initial, null);
  const rows = rowsOf(initial.filter((node) => node.kind === 'main'));
  const flows = drawnFlows(data);
  const rails = planRails(flows, initial);
  elk ??= new ELK();
  const graph = await elk.layout(toElkGraph(rows, resting, rails));
  const placed = new Map(graph.children?.map((child) => [child.id, child]));
  const mains = centreCommon(rows.flatMap((row, index) => {
    const at = placed.get(`row:${index}`);
    return row.map((node) => ({ ...node, x: (at?.x ?? 0) + node.x - row[0]!.x, y: at?.y ?? node.y }));
  }));
  const cards = new Map(mains.map((node) => [node.role.id, node]));
  const elkEdges = new Map((graph.edges ?? []).map((edge) => [edge.id, edge]));
  const inner = new Map(resting.flatMap((edge) => {
    const from = cards.get(edge.source);
    const to = cards.get(edge.target);
    const line = from && to && routeOf(elkEdges.get(edge.id), from, to);
    return line ? [[edge.id, line] as const] : [];
  }));
  const innerLines = [...inner.values()];
  const nodes = [...mains, ...placeExternals(data, mains, innerLines, compact)];
  const lines = new Map([...inner, ...routeByHand(flows, nodes, innerLines, rails)]);
  const frame = mapFrame(data, nodes, [...lines.values()]);
  const taken: Box[] = [...nodes, ...headingBoxes(frame)];
  const routes = new Map<string, Route>();
  for (const edge of resting) {
    const points = lines.get(edge.id);
    if (!points) continue;
    const others = [...lines].flatMap(([id, line]) => (id === edge.id ? [] : [line]));
    const labelBox = edge.label ? placeLabel({ ...edge, points }, taken, others) : undefined;
    if (labelBox) taken.push(labelBox);
    routes.set(edge.id, { points, ...(labelBox ? { labelBox } : {}) });
  }
  return { nodes, routes, frame };
}

/** The drawn lines on their routes. */
export const routeEdges = (edges: readonly MapEdge[], { routes }: ElkMapLayout): MapEdge[] => edges.map((edge) => ({ ...edge, ...routes.get(edge.id) }));

/** An orthogonal route with its corners rounded, never by more than half of either stretch beside them. */
export function roundedOrthogonalPath(points: readonly Point[], radius = 12): string {
  const toward = (from: Point, to: Point, by: number): string => {
    const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    return `${from.x + ((to.x - from.x) * by) / length} ${from.y + ((to.y - from.y) * by) / length}`;
  };
  return points.map((point, i) => {
    if (i === 0) return `M ${point.x} ${point.y}`;
    const next = points[i + 1];
    if (!next) return `L ${point.x} ${point.y}`;
    const before = points[i - 1]!;
    const r = Math.min(radius, Math.hypot(point.x - before.x, point.y - before.y) / 2, Math.hypot(next.x - point.x, next.y - point.y) / 2);
    return `L ${toward(point, before, r)} Q ${point.x} ${point.y} ${toward(point, next, r)}`;
  }).join(' ');
}
