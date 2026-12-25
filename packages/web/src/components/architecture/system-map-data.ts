// What the System Map draws: the parts and connections of a view, grouped the way the map shows them.
import type { ArchitectureLink, ArchitecturePart, ArchitectureView, BlueprintRole } from './tone';

type BlueprintTier = NonNullable<ArchitectureView['tiers']>[number];
type ViewFlow = NonNullable<ArchitectureView['flows']>[number];
export type MapJourney = NonNullable<ArchitectureView['journeys']>[number];
export interface MapFlow {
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
  /** The "How it works" walkthroughs; absent or empty for a scan-only or older map. */
  readonly journeys?: readonly MapJourney[];
}

/** What the chosen walkthrough does to the map: the numbers on its cards, and the cards and lines it lights. */
export interface Walk {
  readonly numbers: ReadonlyMap<string, readonly number[]>;
  readonly roles: ReadonlySet<string>;
  readonly flows: ReadonlySet<string>;
}
/** One card's share of a walk: its step numbers, and whether it is lit or dimmed. */
export interface WalkMark {
  readonly numbers: readonly number[];
  readonly lit: boolean;
}

export const markOf = (walk: Walk | null, roleId: string): WalkMark | undefined =>
  walk ? { numbers: walk.numbers.get(roleId) ?? [], lit: walk.roles.has(roleId) } : undefined;

/** The whole walkthrough is lit, or only the chosen step; every card keeps its numbers either way. */
export function walkOf({ steps }: MapJourney, { flows }: MapData, step: number | null): Walk {
  const numbers = new Map<string, number[]>();
  steps.forEach(({ roleId }, index) => numbers.set(roleId, [...(numbers.get(roleId) ?? []), index + 1]));
  const lit = step === null ? steps : steps.slice(step, step + 1);
  return {
    numbers,
    roles: new Set(lit.flatMap(({ roleId, toRoleId }) => (toRoleId ? [roleId, toRoleId] : [roleId]))),
    flows: new Set(lit.flatMap(({ roleId, toRoleId, flowId }) => {
      if (flowId) return [flowId];
      return flows.filter((flow) => flow.fromRoleId === roleId && flow.toRoleId === toRoleId).map((flow) => flow.id);
    })),
  };
}

/** A walkthrough naming a part or connection the map does not have is left out whole, never shown with a gap. */
function shownJourneys(journeys: readonly MapJourney[], roles: ReadonlySet<string>, flows: readonly MapFlow[]): MapJourney[] {
  const flowIds = new Set(flows.map((flow) => flow.id));
  return journeys.filter(({ steps }) => steps.every(({ roleId, toRoleId, flowId }) =>
    roles.has(roleId) && (!toRoleId || roles.has(toRoleId)) && (!flowId || flowIds.has(flowId))));
}

/** `main` sits in a labelled layer, `aside` in the External services column. */
type NodeKind = 'main' | 'aside';
export interface MapNode {
  readonly role: BlueprintRole;
  readonly kind: NodeKind;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Box extends Point {
  readonly width: number;
  readonly height: number;
}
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
  return { tiers: [...tiers].sort((a, b) => a.order - b.order), roles, flows, journeys: shownJourneys(view.journeys ?? [], ids, flows) };
}

/** The card boxes: narrower and tighter when the map area cannot hold the full ones. */
export const CARD_SIZES = {
  full: { main: { width: 232, height: 112 }, aside: { width: 172, height: 56 } },
  compact: { main: { width: 180, height: 116 }, aside: { width: 136, height: 40 } },
} as const;
/** Internal parts in one row of a layer, so a large one wraps instead of becoming one very wide row. */
export const ROW_SIZE = 3;
/** Between cards in a row: room for a short line and its label. */
export const COL_GAP = 112;

export const LABEL_MAX_W = 210;
/** A generous width for one character of the 11px label text, so the box reserved is never smaller than the pill. */
export const labelWidth = (label: string) => Math.min(LABEL_MAX_W, Math.ceil(label.length * 6.5) + 14);

/** Each row's best-connected part moves to its middle, so its lines to the row run short and straight. */
function centred(roles: readonly BlueprintRole[], flows: readonly MapFlow[]): BlueprintRole[] {
  return Array.from({ length: Math.ceil(roles.length / ROW_SIZE) }, (_, index) => {
    const row = roles.slice(index * ROW_SIZE, (index + 1) * ROW_SIZE);
    if (row.length < ROW_SIZE) return row;
    const ids = new Set(row.map((role) => role.id));
    const links = (id: string) => flows.filter((flow) => (flow.fromRoleId === id && ids.has(flow.toRoleId)) || (flow.toRoleId === id && ids.has(flow.fromRoleId))).length;
    const hub = row.reduce((best, role) => (links(role.id) > links(best.id) ? role : best));
    const [first, last] = row.filter((role) => role !== hub);
    return [first!, hub, last!];
  }).flat();
}

/** The layers top to bottom, each with the parts it shows; a part naming no known layer joins the last one. */
export function tierGroups({ tiers, roles, flows }: MapData): { readonly tier: BlueprintTier; readonly roles: readonly BlueprintRole[] }[] {
  const internal = roles.filter((role) => role.kind !== 'external' && role.kind !== 'shared');
  const known = new Set(tiers.map((tier) => tier.id));
  const groups = tiers
    .map((tier) => ({ tier, roles: centred(internal.filter((role) => role.tierId === tier.id), flows) }))
    .filter((group) => group.roles.length > 0);
  const orphans = internal.filter((role) => !known.has(role.tierId));
  if (orphans.length === 0) return groups;
  const last = groups.pop() ?? { tier: { id: 'other', order: 0, label: 'Parts', subtitle: '' }, roles: [] };
  return [...groups, { tier: last.tier, roles: centred([...last.roles, ...orphans], flows) }];
}

/** The supporting parts nearly everything uses: listed under the map, never wired into it. */
export const supportingRoles = ({ roles }: MapData): BlueprintRole[] => roles.filter((role) => role.kind === 'shared');

export const boxesOverlap = (a: Box, b: Box) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/** Whether a horizontal or vertical stretch of a line passes through the inside of a box. */
const crosses = (a: Point, b: Point, box: Box) =>
  boxesOverlap({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) },
    { x: box.x + 0.5, y: box.y + 0.5, width: box.width - 1, height: box.height - 1 });

export const lineCrosses = (points: readonly Point[], box: Box) => points.slice(1).some((point, i) => crosses(points[i]!, point, box));
