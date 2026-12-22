// What the System Map draws: the parts and connections of a view, and where each one sits.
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
export interface MapEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly sourceSide: Side;
  readonly targetSide: Side;
  readonly label: string;
  /** Muted note after the label, e.g. `used by 4`. */
  readonly note?: string;
  readonly runtime: boolean;
  /** Touches the selected part. */
  readonly on: boolean;
  /** Edges into one part stack their labels so they stay readable. */
  readonly labelRow: number;
}

const MAIN_W = 288;
const ASIDE_W = 176;
const FOOT_W = 212;
const SHORT_H = 64;
export const COMPACT_H = 108;
const CHIP_ROW_H = 32;
export const MAX_NODE_CHIPS = 4;
const LEFT = 60;
const COL_GAP = 24;
const ASIDE_GAP = 140;
const ASIDE_STACK_GAP = 16;
const TIER_GAP = 76;
const FOOT_GAP = 14;
const MAX_MAIN_COLS = 2;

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

function mainHeight(role: BlueprintRole, subModules: boolean): number {
  const chips = Math.min(MAX_NODE_CHIPS, role.subModules?.length ?? 0);
  return subModules && chips > 0 ? SHORT_H + 8 + Math.ceil(chips / 2) * CHIP_ROW_H : COMPACT_H;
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

/** Deterministic tier layout: the same view always draws the same picture. */
export function layoutMap(data: MapData, subModules: boolean): MapNode[] {
  const bands = bandsOf(data);
  const footer = footerOf(bands);
  const tiers = bands.map((band) => band.filter((role) => !footer.includes(role))).filter((band) => band.length > 0);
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

/** Which sides a line leaves and arrives on, so it runs round the cards instead of behind them. */
function sidesOf(from: MapNode, to: MapNode, nodes: readonly MapNode[]): readonly [Side, Side] {
  const below = to.y >= from.y + from.height;
  const above = from.y >= to.y + to.height;
  if (!below && !above) return to.x > from.x ? ['right', 'left'] : ['left', 'right'];
  if (above) return ['top', 'bottom'];
  const x = from.x + from.width / 2;
  const blocked = nodes.some((node) => node !== from && node !== to && node.y > from.y && node.y < to.y && x > node.x && x < node.x + node.width);
  return blocked ? ['left', 'top'] : ['bottom', 'top'];
}

export function mapEdges(data: MapData, nodes: readonly MapNode[], selectedId: string | null): MapEdge[] {
  const byId = new Map(nodes.map((node) => [node.role.id, node]));
  const arrivals = new Map<string, number>();
  return visibleFlows(data, nodes, selectedId).flatMap((flow) => {
    const from = byId.get(flow.fromRoleId);
    const to = byId.get(flow.toRoleId);
    if (!from || !to) return [];
    const [sourceSide, targetSide] = sidesOf(from, to, nodes);
    const labelRow = arrivals.get(flow.toRoleId) ?? 0;
    arrivals.set(flow.toRoleId, labelRow + 1);
    return [{
      id: flow.id, source: flow.fromRoleId, target: flow.toRoleId, sourceSide, targetSide, label: flow.label,
      ...(flow.note ? { note: flow.note } : {}), runtime: flow.runtime, labelRow,
      on: selectedId !== null && (flow.fromRoleId === selectedId || flow.toRoleId === selectedId),
    }];
  });
}
