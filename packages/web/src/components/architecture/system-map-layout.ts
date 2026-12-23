// What the System Map draws: the parts and connections of a view, and where each one sits.
import ELK, { type ElkExtendedEdge, type ElkNode } from 'elkjs/lib/elk.bundled.js';
import type { ArchitectureLink, ArchitecturePart, ArchitectureView, BlueprintRole } from './tone';

type BlueprintTier = NonNullable<ArchitectureView['tiers']>[number];
type ViewFlow = NonNullable<ArchitectureView['flows']>[number];
interface MapFlow {
  readonly id: string;
  readonly fromRoleId: string;
  readonly toRoleId: string;
  readonly label: string;
  /** Crosses a runtime boundary (or only the AI review says it exists); otherwise it is a direct import. */
  readonly runtime: boolean;
}
export interface MapData {
  readonly tiers: readonly BlueprintTier[];
  readonly roles: readonly BlueprintRole[];
  readonly flows: readonly MapFlow[];
}

/** `main` is the centre column, `aside` holds external parts, `footer` the shared foundations. */
type NodeKind = 'main' | 'aside' | 'footer';
export interface MapNode {
  readonly role: BlueprintRole;
  readonly kind: NodeKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export type Side = 'top' | 'bottom' | 'left' | 'right';
export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Box extends Point {
  readonly width: number;
  readonly height: number;
}
export interface MapEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  /** Only used until ELK has routed the line. */
  readonly sourceSide: Side;
  readonly targetSide: Side;
  readonly label: string;
  /** Muted note after the label, e.g. `used by 4`. */
  readonly note?: string;
  readonly runtime: boolean;
  /** Touches the selected part. */
  readonly on: boolean;
  /** Another part is selected and this line does not touch it. */
  readonly dimmed: boolean;
  /** ELK's orthogonal route, start to end. */
  readonly points?: readonly Point[];
  /** Where the label sits, clear of every card and other label. */
  readonly labelBox?: Box;
}
type Route = Required<Pick<MapEdge, 'points'>> & Pick<MapEdge, 'labelBox'>;
/** Where everything sits, whatever part is selected; `routeEdges` picks the lines a selection shows. */
export interface ElkMapLayout {
  readonly nodes: readonly MapNode[];
  /** The route of every connection by its ID, including the shared-part ones that only some selections show. */
  readonly routes: ReadonlyMap<string, Route>;
}

const MAIN_W = 288;
const ASIDE_W = 176;
const FOOT_W = 212;
const SHORT_H = 64;
export const COMPACT_H = 108;
const CHIP_ROW_H = 32;
export const MAX_NODE_CHIPS = 4;
const LEFT = 60;
const COL_GAP = 48;
const ASIDE_GAP = 140;
const ASIDE_STACK_GAP = 16;
const TIER_GAP = 96;
const FOOT_GAP = 14;
const MAX_MAIN_COLS = 2;
export const LABEL_MAX_W = 210;
const LABEL_H = 18;
/** A generous width for one character of the 11px label text, so the box reserved is never smaller than the pill. */
const LABEL_CHAR_W = 6.5;
const LABEL_PAD = 14;
/** ELK wraps a tier after this many internal parts, so a large one does not become one very wide row. */
const ELK_ROW = 4;

/** The labels the engine gives a connection it only read from imports; no AI review has described it. */
const IMPORT_ONLY_LABEL = /^(\d+ links?|Shared types \(\d+\))$/;
const IMPORTS_LABEL = 'Imports';

const FALLBACK_TIERS: readonly (BlueprintTier & { readonly test: RegExp })[] = [
  { id: 'client', order: 1, label: 'Client', subtitle: '', test: /web|ui|front|client|app|mobile/i },
  { id: 'service', order: 2, label: 'Control & services', subtitle: '', test: /server|api|host|gateway|auth|proxy/i },
  { id: 'core', order: 3, label: 'Core execution', subtitle: '', test: /engine|core|worker|runtime|pipeline/i },
  { id: 'foundation', order: 4, label: 'Storage & shared', subtitle: '', test: /storage|db|data|sql|contract|shared|types|root/i },
];

function synthesizeFromParts(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[]): MapData {
  const tiers = new Map<string, BlueprintTier>();
  const roles: BlueprintRole[] = parts.map((part) => {
    const match = FALLBACK_TIERS.find((each) => each.test.test(`${part.id} ${part.path} ${part.name}`)) ?? FALLBACK_TIERS[2]!;
    const tier: BlueprintTier = { id: match.id, order: match.order, label: match.label, subtitle: match.subtitle };
    tiers.set(tier.id, tier);
    const shared = /contract|shared|common|types/i.test(`${part.id} ${part.path}`);
    return {
      id: part.id, tierId: tier.id, kind: shared ? 'shared' : 'internal', optional: false,
      name: part.name, summary: part.summary, ...(part.overview ? { overview: part.overview } : {}), paths: [part.path],
      owns: [], staysOutOf: [], flowSteps: [], patternIds: [], troubleCount: part.troubleCount,
      watchCount: part.watchCount, tone: part.tone, statusLabel: part.statusLabel, partId: part.id,
    };
  });
  const byId = new Map(roles.map((role) => [role.id, role]));
  const flows = links
    .filter((link) => link.from !== link.to && byId.has(link.from) && byId.has(link.to))
    .map((link) => ({ id: `${link.from}->${link.to}`, fromRoleId: link.from, toRoleId: link.to, label: IMPORTS_LABEL, runtime: false }));
  return { tiers: [...tiers.values()].sort((a, b) => a.order - b.order), roles, flows };
}

function toMapFlow(flow: ViewFlow, externals: ReadonlySet<string>): MapFlow {
  const { id, fromRoleId, toRoleId, label, kind, dashed, verified } = flow;
  const external = externals.has(fromRoleId) || externals.has(toRoleId);
  const runtime = external || (kind === undefined ? dashed === true || verified !== true : kind === 'runtime');
  return { id, fromRoleId, toRoleId, label: IMPORT_ONLY_LABEL.test(label) ? IMPORTS_LABEL : label, runtime };
}

/** The parts and connections to draw: the AI review's when it has mapped them, else what the scan found. */
export function resolveMapData(view: ArchitectureView): MapData {
  const { tiers, roles } = view;
  if (!tiers?.length || !roles?.length) return synthesizeFromParts(view.parts, view.links);
  const ids = new Set(roles.map((role) => role.id));
  const externals = new Set(roles.filter((role) => role.kind === 'external').map((role) => role.id));
  const flows = (view.flows ?? [])
    .filter((flow) => flow.fromRoleId !== flow.toRoleId && ids.has(flow.fromRoleId) && ids.has(flow.toRoleId))
    .map((flow) => toMapFlow(flow, externals));
  return { tiers: [...tiers].sort((a, b) => a.order - b.order), roles, flows };
}

const chipsOf = (role: BlueprintRole, subModules: boolean): number =>
  subModules ? Math.min(MAX_NODE_CHIPS, role.subModules?.length ?? 0) : 0;

/** Everything that moves a card or a line, and nothing else: equal keys lay out identically, whatever a card says. */
export function mapLayoutKey({ tiers, roles, flows }: MapData, subModules: boolean): string {
  return JSON.stringify([
    subModules,
    tiers.map(({ id, order }) => [id, order]),
    roles.map((role) => [role.id, role.kind, role.tierId, chipsOf(role, subModules)]),
    flows.map(({ id, fromRoleId, toRoleId, label, runtime }) => [id, fromRoleId, toRoleId, label, runtime]),
  ]);
}

function mainHeight(role: BlueprintRole, subModules: boolean): number {
  const chips = chipsOf(role, subModules);
  return chips > 0 ? SHORT_H + 8 + Math.ceil(chips / 2) * CHIP_ROW_H : COMPACT_H;
}

/** Roles by tier in tier order; a role naming no known tier joins the last one. */
function bandsOf({ tiers, roles }: MapData): BlueprintRole[][] {
  const known = new Set(tiers.map((tier) => tier.id));
  const bands = tiers.map((tier) => roles.filter((role) => role.tierId === tier.id)).filter((band) => band.length > 0);
  const orphans = roles.filter((role) => !known.has(role.tierId));
  if (orphans.length > 0) {
    if (bands.length === 0) bands.push(orphans);
    else bands[bands.length - 1]!.push(...orphans);
  }
  return bands;
}

/** The foundations along the bottom: every shared part, and the whole last tier when it holds several. */
function footerOf(bands: readonly (readonly BlueprintRole[])[]): BlueprintRole[] {
  const last = bands[bands.length - 1] ?? [];
  const foundation = bands.length > 1 && last.filter((role) => role.kind !== 'external').length > 1 ? last : [];
  return bands.flat().filter((role) => role.kind !== 'external' && (role.kind === 'shared' || foundation.includes(role)));
}

/** One tier: its internal parts down the centre, its external ones to the right, both centred on the tier. */
function placeTier(band: readonly BlueprintRole[], y: number, asideX: number, subModules: boolean) {
  const main = band.filter((role) => role.kind !== 'external');
  const aside = band.filter((role) => role.kind === 'external');
  const rows: BlueprintRole[][] = [];
  for (let i = 0; i < main.length; i += MAX_MAIN_COLS) rows.push(main.slice(i, i + MAX_MAIN_COLS));
  const rowHeights = rows.map((row) => Math.max(...row.map((role) => mainHeight(role, subModules))));
  const mainH = rowHeights.reduce((sum, h) => sum + h + COL_GAP, -COL_GAP);
  const asideH = aside.length * (SHORT_H + ASIDE_STACK_GAP) - ASIDE_STACK_GAP;
  const height = Math.max(mainH, asideH);
  const nodes: MapNode[] = [];
  let rowY = y + (height - mainH) / 2;
  rows.forEach((row, index) => {
    row.forEach((role, col) => {
      nodes.push({ role, kind: 'main', x: LEFT + col * (MAIN_W + COL_GAP), y: rowY, width: MAIN_W, height: rowHeights[index]! });
    });
    rowY += rowHeights[index]! + COL_GAP;
  });
  aside.forEach((role, index) => {
    nodes.push({ role, kind: 'aside', x: asideX, y: y + (height - asideH) / 2 + index * (SHORT_H + ASIDE_STACK_GAP), width: ASIDE_W, height: SHORT_H });
  });
  return { nodes, height };
}

/** The tiers down the map, and the foundations taken out of them. */
function stackOf(data: MapData) {
  const bands = bandsOf(data);
  const footer = footerOf(bands);
  const tiers = bands.map((band) => band.filter((role) => !footer.includes(role))).filter((band) => band.length > 0);
  return { tiers, footer };
}

/** Deterministic tier layout, drawn at once while ELK works: the same view always gives the same picture. */
export function layoutMap(data: MapData, subModules: boolean): MapNode[] {
  const { tiers, footer } = stackOf(data);
  const cols = Math.min(MAX_MAIN_COLS, Math.max(1, ...tiers.map((band) => band.filter((role) => role.kind !== 'external').length)));
  const asideX = LEFT + cols * MAIN_W + (cols - 1) * COL_GAP + ASIDE_GAP;
  const nodes: MapNode[] = [];
  let y = 0;
  for (const band of tiers) {
    const tier = placeTier(band, y, asideX, subModules);
    nodes.push(...tier.nodes);
    y += tier.height + TIER_GAP;
  }
  const hasAside = nodes.some((node) => node.kind === 'aside');
  const width = hasAside ? asideX + ASIDE_W : asideX - ASIDE_GAP;
  const perRow = Math.max(3, Math.floor((width + FOOT_GAP) / (FOOT_W + FOOT_GAP)));
  footer.forEach((role, index) => {
    nodes.push({ role, kind: 'footer', x: (index % perRow) * (FOOT_W + FOOT_GAP), y: y + Math.floor(index / perRow) * (SHORT_H + FOOT_GAP), width: FOOT_W, height: SHORT_H });
  });
  return nodes;
}

/**
 * The connections worth drawing. A shared part is used by nearly everything, so only one of its users keeps a line to
 * it (the selected part when it is one, else the lowest on the map), labelled with how many use it.
 */
function visibleFlows({ roles, flows }: MapData, nodes: readonly MapNode[], selectedId: string | null): (MapFlow & { readonly note?: string })[] {
  const shared = new Set(roles.filter((role) => role.kind === 'shared').map((role) => role.id));
  const lowness = new Map(nodes.map((node) => [node.role.id, node.y]));
  const kept: (MapFlow & { readonly note?: string })[] = flows.filter((flow) => !shared.has(flow.toRoleId));
  for (const id of shared) {
    const incoming = flows.filter((flow) => flow.toRoleId === id);
    if (incoming.length === 0) continue;
    const users = new Set(incoming.map((flow) => flow.fromRoleId)).size;
    const chosen = incoming.find((flow) => flow.fromRoleId === selectedId)
      ?? incoming.reduce((low, flow) => ((lowness.get(flow.fromRoleId) ?? 0) > (lowness.get(low.fromRoleId) ?? 0) ? flow : low));
    const drawn = selectedId === id ? incoming : [chosen];
    kept.push(...drawn.map((flow) => (flow === chosen ? { ...flow, label: 'Shared types', note: `used by ${users}` } : { ...flow, label: '' })));
  }
  return kept;
}

/** Straight sides for the first paint, before ELK has routed the lines. */
function sidesOf(from: MapNode, to: MapNode): readonly [Side, Side] {
  if (to.y >= from.y + from.height) return ['bottom', 'top'];
  if (from.y >= to.y + to.height) return ['top', 'bottom'];
  return to.x > from.x ? ['right', 'left'] : ['left', 'right'];
}

export function mapEdges(data: MapData, nodes: readonly MapNode[], selectedId: string | null): MapEdge[] {
  const byId = new Map(nodes.map((node) => [node.role.id, node]));
  return visibleFlows(data, nodes, selectedId).flatMap((flow) => {
    const from = byId.get(flow.fromRoleId);
    const to = byId.get(flow.toRoleId);
    if (!from || !to) return [];
    const [sourceSide, targetSide] = sidesOf(from, to);
    const on = selectedId !== null && (flow.fromRoleId === selectedId || flow.toRoleId === selectedId);
    return [{
      id: flow.id, source: flow.fromRoleId, target: flow.toRoleId, sourceSide, targetSide, label: flow.label,
      ...(flow.note ? { note: flow.note } : {}), runtime: flow.runtime, on, dimmed: selectedId !== null && !on,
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
  'elk.spacing.edgeLabel': '6',
  'elk.spacing.labelNode': '10',
  'elk.spacing.labelLabel': '8',
  'elk.layered.spacing.nodeNodeBetweenLayers': '64',
  'elk.layered.spacing.edgeNodeBetweenLayers': '24',
  'elk.layered.spacing.edgeEdgeBetweenLayers': '18',
};

/**
 * Network simplex centres cards best, but its time climbs steeply with the lines (over a second at about 70) and layout
 * blocks the page. Past this many, linear segments give a map of much the same size in a fraction of the time.
 */
const MAX_SIMPLEX_FLOWS = 40;

/** The ELK partition of every part: tiers top to bottom, then the foundations, each wrapped into rows. */
function partitionsOf(data: MapData): Map<string, number> {
  const { tiers, footer } = stackOf(data);
  const partitions = new Map<string, number>();
  let next = 0;
  for (const band of [...tiers, footer]) {
    const main = band.filter((role) => role.kind !== 'external');
    main.forEach((role, index) => partitions.set(role.id, next + Math.floor(index / ELK_ROW)));
    for (const role of band) if (role.kind === 'external') partitions.set(role.id, next);
    if (band.length > 0) next += Math.max(1, Math.ceil(main.length / ELK_ROW));
  }
  return partitions;
}

const labelWidth = ({ label, note }: MapEdge) =>
  Math.min(LABEL_MAX_W, Math.ceil((note ? `${label} ${note}` : label).length * LABEL_CHAR_W) + LABEL_PAD);

function toElkGraph(data: MapData, nodes: readonly MapNode[], labelled: ReadonlyMap<string, MapEdge>): ElkNode {
  const partitions = partitionsOf(data);
  const labelsOf = (edge: MapEdge | undefined) => (edge?.label ? { labels: [{ text: edge.label, width: labelWidth(edge), height: LABEL_H }] } : {});
  return {
    id: 'system-map',
    layoutOptions: { ...ELK_OPTIONS, 'elk.layered.nodePlacement.strategy': data.flows.length > MAX_SIMPLEX_FLOWS ? 'LINEAR_SEGMENTS' : 'NETWORK_SIMPLEX' },
    children: nodes.map(({ role, width, height }) => ({
      id: role.id, width, height, layoutOptions: { 'elk.partitioning.partition': String(partitions.get(role.id) ?? 0) },
    })),
    edges: data.flows.map((flow) => ({ id: flow.id, sources: [flow.fromRoleId], targets: [flow.toRoleId], ...labelsOf(labelled.get(flow.id)) })),
  };
}

function routeOf(edge: ElkExtendedEdge | undefined): Point[] | undefined {
  const section = edge?.sections?.[0];
  return section && [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map(({ x, y }) => ({ x, y }));
}

export const boxesOverlap = (a: Box, b: Box) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** Places along a route, middles of its stretches first, where a label could sit on or beside the line. */
function* labelSpots(points: readonly Point[], width: number): Generator<Box> {
  for (const t of [0.5, 0.3, 0.7, 0.15, 0.85]) {
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]!;
      const b = points[i]!;
      const x = a.x + (b.x - a.x) * t - width / 2;
      const y = a.y + (b.y - a.y) * t - LABEL_H / 2;
      for (const shift of [0, width / 2 + 6, -width / 2 - 6]) yield { x: x + shift, y, width, height: LABEL_H };
    }
  }
}

/**
 * ELK's own label spot when it is clear, else the first clear one along the line. A label with nowhere clear to go is
 * left off rather than drawn over a card or another label.
 */
function placeLabel(edge: MapEdge, own: Box | undefined, taken: readonly Box[]): Box | undefined {
  const clear = (box: Box) => !taken.some((other) => boxesOverlap(box, other));
  if (own && clear(own)) return own;
  for (const spot of labelSpots(edge.points ?? [], labelWidth(edge))) if (clear(spot)) return spot;
  return undefined;
}

const boxOf = (label: { x?: number; y?: number; width?: number; height?: number } | undefined): Box | undefined =>
  label?.x === undefined || label.y === undefined ? undefined : { x: label.x, y: label.y, width: label.width ?? 0, height: label.height ?? 0 };

let elk: InstanceType<typeof ELK> | undefined;

/**
 * Layered, orthogonal layout: lines run round the cards and every label has its own room. Every connection is routed, so
 * selecting a part never moves a card; only the lines drawn with nothing selected reserve room for a label.
 */
export async function layoutMapWithElk(data: MapData, subModules: boolean): Promise<ElkMapLayout> {
  const initial = layoutMap(data, subModules);
  const resting = new Map(mapEdges(data, initial, null).map((edge) => [edge.id, edge]));
  elk ??= new ELK();
  const graph = await elk.layout(toElkGraph(data, initial, resting));
  const placed = new Map(graph.children?.map((child) => [child.id, child]));
  const nodes = initial.map((node) => ({ ...node, x: placed.get(node.role.id)?.x ?? node.x, y: placed.get(node.role.id)?.y ?? node.y }));
  const taken: Box[] = [...nodes];
  const routes = new Map<string, Route>();
  for (const routed of graph.edges ?? []) {
    const points = routeOf(routed);
    if (!points) continue;
    const edge = resting.get(routed.id);
    const labelBox = edge?.label ? placeLabel({ ...edge, points }, boxOf(routed.labels?.[0]), taken) : undefined;
    if (labelBox) taken.push(labelBox);
    routes.set(routed.id, { points, ...(labelBox ? { labelBox } : {}) });
  }
  return { nodes, routes };
}

/** The drawn lines on their routes. A shared part's label moves to the selected user's line, into room clear of the rest. */
export function routeEdges(edges: readonly MapEdge[], { nodes, routes }: ElkMapLayout): MapEdge[] {
  const taken: Box[] = [...nodes, ...edges.flatMap((edge) => routes.get(edge.id)?.labelBox ?? [])];
  return edges.map((edge) => {
    const routed = { ...edge, ...routes.get(edge.id) };
    if (!routed.points || routed.labelBox || !routed.label) return routed;
    const labelBox = placeLabel(routed, undefined, taken);
    if (!labelBox) return routed;
    taken.push(labelBox);
    return { ...routed, labelBox };
  });
}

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
