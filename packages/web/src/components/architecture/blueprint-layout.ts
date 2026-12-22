// Geometry of the parts diagram: which connections it shows, where each card sits and where every label fits.
import { isDashedRole, type ArchitectureLink, type ArchitecturePart, type ArchitectureView, type BlueprintRole } from './tone';

type BlueprintTier = NonNullable<ArchitectureView['tiers']>[number];
type ViewFlow = NonNullable<ArchitectureView['flows']>[number];
export interface BlueprintFlow extends Omit<ViewFlow, 'verified'> {
  /** Backed by real imports between the two parts; otherwise only the AI review says the connection exists. */
  readonly confirmed: boolean;
}
export interface PlacedBand { readonly tier: BlueprintTier; readonly y: number; readonly height: number; readonly roles: readonly BlueprintRole[] }
interface PlacedRole { readonly role: BlueprintRole; readonly bandIndex: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly compact: boolean }
interface Point { readonly x: number; readonly y: number }
interface Box { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
interface PlacedPill extends Point { readonly flow: BlueprintFlow; readonly width: number }
interface Curve {
  readonly flow: BlueprintFlow;
  readonly d: string;
  readonly dashed: boolean;
  /** Where the label may sit, one point for each gap between bands the line can be read in. */
  readonly anchors: readonly Point[];
}

export const STAGE_W = 920;
const BAND_PAD_Y = 14;
const BAND_GAP = 56;
const CONTENT_LEFT = 167;
const CONTENT_W = 736;
const CARD_H = 136;
const SEC_H = 116;
const ROW_GAP = 14;
const PILL_H = 24;
const PILL_MARGIN = 2;

/** The labels the engine gives a connection it only read from imports; no AI review has described it. */
const IMPORT_ONLY_LABEL = /^(\d+ links?|Shared types \(\d+\))$/;
export const IMPORTS_LABEL = 'Imports';

const FALLBACK_TIERS: readonly (BlueprintTier & { readonly test: RegExp })[] = [
  { id: 'client', order: 1, label: 'Client', subtitle: 'Browser & app', test: /web|ui|front|client|app|mobile/i },
  { id: 'service', order: 2, label: 'Control & services', subtitle: 'APIs & host', test: /server|api|host|gateway|auth|proxy/i },
  { id: 'core', order: 3, label: 'Core execution', subtitle: 'Main logic & workers', test: /engine|core|worker|runtime|pipeline/i },
  { id: 'foundation', order: 4, label: 'Storage & shared', subtitle: 'On disk · used by all', test: /storage|db|data|sql|contract|shared|types|root/i },
];
const hasFlowBetween = (flows: readonly BlueprintFlow[], a: string, b: string): boolean =>
  flows.some((f) => (f.fromRoleId === a && f.toRoleId === b) || (f.fromRoleId === b && f.toRoleId === a));

function synthesizeFromParts(parts: readonly ArchitecturePart[], links: readonly ArchitectureLink[]) {
  const tierMap = new Map<string, BlueprintTier>();
  const roles: BlueprintRole[] = parts.map((part) => {
    const matched = FALLBACK_TIERS.find((t) => t.test.test(`${part.id} ${part.path} ${part.name}`)) ?? FALLBACK_TIERS[2]!;
    tierMap.set(matched.id, { id: matched.id, order: matched.order, label: matched.label, subtitle: matched.subtitle });
    const shared = /contract|shared|common|types/i.test(`${part.id} ${part.path}`);
    return {
      id: part.id, tierId: matched.id, kind: shared ? 'shared' : 'internal', optional: false,
      name: part.name, summary: part.summary, paths: [part.path], owns: [], staysOutOf: [],
      flowSteps: [], patternIds: [], troubleCount: part.troubleCount, watchCount: part.watchCount,
      tone: part.tone, statusLabel: part.statusLabel, partId: part.id,
    };
  });
  const roleById = new Map(roles.map((r) => [r.id, r]));
  const flows: BlueprintFlow[] = links
    .filter((l) => l.from !== l.to && roleById.has(l.from) && roleById.has(l.to))
    .map((l) => ({ id: `${l.from}->${l.to}`, fromRoleId: l.from, toRoleId: l.to, label: IMPORTS_LABEL, busy: l.busy, dashed: roleById.get(l.to)!.kind === 'shared', count: l.count, confirmed: true }));
  return { tiers: [...tierMap.values()].sort((a, b) => a.order - b.order), roles, flows };
}

/** Sets how far a connection can be trusted: read from imports, described by AI and backed by imports, or only claimed by AI. */
function withProvenance({ verified, ...flow }: ViewFlow): BlueprintFlow {
  // Whether a link is busy is measured from imports, so an unconfirmed one cannot be.
  if (verified !== true) return { ...flow, busy: false, confirmed: false };
  return { ...flow, label: IMPORT_ONLY_LABEL.test(flow.label) ? IMPORTS_LABEL : flow.label, confirmed: true };
}

/** The bands, parts and connections to draw: the AI review's when it has mapped them, else the parts and imports the scan found. */
export function resolveBlueprintData(view: ArchitectureView) {
  if (view.tiers && view.tiers.length > 0 && view.roles && view.roles.length > 0) {
    return { tiers: [...view.tiers].sort((a, b) => a.order - b.order), roles: view.roles, flows: (view.flows ?? []).map(withProvenance) };
  }
  return synthesizeFromParts(view.parts, view.links);
}

function placeBandRoles(bandRoles: readonly BlueprintRole[], bandIndex: number, startY: number, flows: readonly BlueprintFlow[]): PlacedRole[] {
  if (bandRoles.length === 1) {
    return [{ role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width: 352, height: CARD_H, compact: false }];
  }
  if (bandRoles.length === 2 && isDashedRole(bandRoles[1]!) && hasFlowBetween(flows, bandRoles[0]!.id, bandRoles[1]!.id)) {
    return [
      { role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width: 352, height: CARD_H, compact: false },
      { role: bandRoles[1]!, bandIndex, x: 666, y: startY + BAND_PAD_Y + Math.round((CARD_H - SEC_H) / 2), width: 237, height: SEC_H, compact: true },
    ];
  }
  if (bandRoles.length === 2) {
    const gap = hasFlowBetween(flows, bandRoles[0]!.id, bandRoles[1]!.id) ? 140 : 32;
    const width = Math.floor((CONTENT_W - gap) / 2);
    return [
      { role: bandRoles[0]!, bandIndex, x: CONTENT_LEFT, y: startY + BAND_PAD_Y, width, height: CARD_H, compact: false },
      { role: bandRoles[1]!, bandIndex, x: CONTENT_LEFT + width + gap, y: startY + BAND_PAD_Y, width, height: CARD_H, compact: false },
    ];
  }
  const cols = Math.min(3, bandRoles.length);
  const gap = 16;
  const width = Math.floor((CONTENT_W - gap * (cols - 1)) / cols);
  return bandRoles.map((role, i) => ({
    role, bandIndex, x: CONTENT_LEFT + (i % cols) * (width + gap),
    y: startY + BAND_PAD_Y + Math.floor(i / cols) * (CARD_H + ROW_GAP), width, height: CARD_H, compact: cols >= 3,
  }));
}

export function layoutStage(tiers: readonly BlueprintTier[], roles: readonly BlueprintRole[], flows: readonly BlueprintFlow[]) {
  const usedTierIds = new Set<string>();
  const orderedTiers = tiers.filter((tier) => {
    const used = roles.some((r) => r.tierId === tier.id);
    if (used) usedTierIds.add(tier.id);
    return used;
  });
  const orphans = roles.filter((r) => !usedTierIds.has(r.tierId));
  if (orphans.length > 0 && orderedTiers.length === 0) orderedTiers.push({ id: 'roles', order: 1, label: 'Parts', subtitle: 'Of this project' });

  const placedBands: PlacedBand[] = [];
  const placedRoles: PlacedRole[] = [];
  let y = 0;
  for (let bandIndex = 0; bandIndex < orderedTiers.length; bandIndex += 1) {
    const tier = orderedTiers[bandIndex]!;
    const bandRoles = [...roles.filter((r) => r.tierId === tier.id), ...(bandIndex === orderedTiers.length - 1 ? orphans : [])];
    const nodes = placeBandRoles(bandRoles, bandIndex, y, flows);
    placedRoles.push(...nodes);
    const maxBottom = Math.max(y + CARD_H + BAND_PAD_Y, ...nodes.map((n) => n.y + n.height));
    const height = maxBottom - y + BAND_PAD_Y;
    placedBands.push({ tier, y, height, roles: bandRoles });
    y += height + (bandIndex < orderedTiers.length - 1 ? BAND_GAP : 0);
  }
  return { height: Math.max(y, 164), bands: placedBands, roles: placedRoles };
}

/** Half the room a label needs, with its "?" when unconfirmed. */
const pillHalfWidth = ({ label, confirmed }: BlueprintFlow): number => Math.min(180, Math.max(40, Math.round(label.length * 3.3 + (confirmed ? 12 : 18))));

const gapMiddle = (band: PlacedBand): number => band.y + band.height + BAND_GAP / 2;

/** The x where the S-curve from (x1, y1) to (x2, y2), leaving and arriving vertically, crosses height `y`. */
function xAtY(from: Point, to: Point, y: number): number {
  const cY = (from.y + to.y) / 2;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 16; step += 1) {
    const t = (low + high) / 2;
    const at = (1 - t) ** 3 * from.y + 3 * (1 - t) * t * cY + t ** 3 * to.y;
    if (at < y === to.y > from.y) low = t;
    else high = t;
  }
  return from.x + (to.x - from.x) * low * low * (3 - 2 * low);
}

const overlaps = (a: Box, b: Box): boolean => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
const boxOf = (node: PlacedRole): Box => ({ x1: node.x, y1: node.y, x2: node.x + node.width, y2: node.y + node.height });

/** Straight across between two parts of one band, or null when they are not side by side or another card is in the way. */
function straightRoute(from: PlacedRole, to: PlacedRole, others: readonly PlacedRole[]) {
  const right = to.x > from.x;
  const x1 = right ? from.x + from.width : from.x;
  const x2 = right ? to.x - 3 : to.x + to.width + 3;
  if (right !== x2 > x1) return null;
  const y1 = from.y + from.height / 2;
  const y2 = to.y + to.height / 2;
  const span: Box = { x1: Math.min(x1, x2), x2: Math.max(x1, x2), y1: Math.min(y1, y2) - 1, y2: Math.max(y1, y2) + 1 };
  if (others.some((node) => overlaps(span, boxOf(node)))) return null;
  const dx = (x2 - x1) * 0.4;
  return { d: `M${x1} ${y1} C${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`, anchors: [{ x: (x1 + x2) / 2, y: (y1 + y2) / 2 }], room: span.x2 - span.x1 };
}

/** Looped through the gap below or above the band, or null when neither gap can be reached without crossing a card. */
function loopRoute(from: PlacedRole, to: PlacedRole, bands: readonly PlacedBand[], bandNodes: readonly PlacedRole[]) {
  const reaches = (node: PlacedRole, below: boolean) => {
    const x = node.x + node.width / 2;
    return !bandNodes.some((other) => other !== node && x > other.x && x < other.x + other.width && (below ? other.y > node.y : other.y < node.y));
  };
  const below = [true, false].find((side) => (side ? from.bandIndex < bands.length - 1 : from.bandIndex > 0) && reaches(from, side) && reaches(to, side));
  if (below === undefined) return null;
  const middle = gapMiddle(bands[below ? from.bandIndex : from.bandIndex - 1]!);
  const start = { x: from.x + from.width / 2, y: below ? from.y + from.height : from.y };
  const end = { x: to.x + to.width / 2, y: below ? to.y + to.height + 3 : to.y - 3 };
  // A cubic reaches three quarters of the way to its control points, so aim past the middle of the gap.
  const bend = start.y + (middle - start.y) / 0.75;
  return { d: `M${start.x} ${start.y} C${start.x} ${bend}, ${end.x} ${bend}, ${end.x} ${end.y}`, anchors: [{ x: (start.x + end.x) / 2, y: middle }] };
}

/** Two parts in one band: straight across when the label fits between them, else looped through a gap beside the band. */
function sideRoute(from: PlacedRole, to: PlacedRole, bands: readonly PlacedBand[], roles: readonly PlacedRole[], halfW: number) {
  const bandNodes = roles.filter((node) => node.bandIndex === from.bandIndex);
  const straight = straightRoute(from, to, bandNodes.filter((node) => node !== from && node !== to));
  if (straight && straight.room >= (halfW + PILL_MARGIN) * 2) return straight;
  return loopRoute(from, to, bands, bandNodes) ?? straight;
}

/** The curve is monotone on both axes, so its horizontal extent within a card's height is set by the two edges. */
function crossesCard(start: Point, end: Point, card: PlacedRole): boolean {
  const top = Math.max(Math.min(start.y, end.y), card.y);
  const bottom = Math.min(Math.max(start.y, end.y), card.y + card.height);
  if (top >= bottom) return false;
  const a = xAtY(start, end, top);
  const b = xAtY(start, end, bottom);
  return Math.min(a, b) <= card.x + card.width && Math.max(a, b) >= card.x;
}

/** Parts in different bands: the label can sit in any gap the line crosses. */
function downRoute(from: PlacedRole, to: PlacedRole, bands: readonly PlacedBand[], roles: readonly PlacedRole[]) {
  const down = from.bandIndex < to.bandIndex;
  const start = { x: from.x + from.width / 2, y: down ? from.y + from.height : from.y };
  const end = { x: to.x + to.width / 2, y: down ? to.y - 3 : to.y + to.height + 3 };
  if (roles.some((node) => node !== from && node !== to && crossesCard(start, end, node))) return null;
  const cY = (start.y + end.y) / 2;
  const crossed = bands.slice(Math.min(from.bandIndex, to.bandIndex), Math.max(from.bandIndex, to.bandIndex));
  return {
    d: `M${start.x} ${start.y} C${start.x} ${cY}, ${end.x} ${cY}, ${end.x} ${end.y}`,
    anchors: crossed.map((band) => ({ x: xAtY(start, end, gapMiddle(band)), y: gapMiddle(band) })),
  };
}

/** The lines to draw. A connection no line can show without running behind another card is left out, for the list under the diagram. */
export function routeFlows(flows: readonly BlueprintFlow[], roles: readonly PlacedRole[], bands: readonly PlacedBand[]): Curve[] {
  const placed = new Map(roles.map((node) => [node.role.id, node]));
  return flows.flatMap((flow) => {
    const from = placed.get(flow.fromRoleId)!;
    const to = placed.get(flow.toRoleId)!;
    const route = from.bandIndex === to.bandIndex ? sideRoute(from, to, bands, roles, pillHalfWidth(flow)) : downRoute(from, to, bands, roles);
    if (!route) return [];
    return [{ flow, dashed: Boolean(flow.dashed || isDashedRole(to.role) || to.role.kind === 'shared'), d: route.d, anchors: route.anchors }];
  });
}

/** Puts each label on its line, clear of every card and other label; one with no free spot is left to the list under the diagram. */
export function placePills(curves: readonly Curve[], roles: readonly PlacedRole[]): PlacedPill[] {
  const taken = roles.map(boxOf);
  const placed: PlacedPill[] = [];
  // Lines with the fewest places to go choose first.
  for (const { flow, anchors } of [...curves].sort((a, b) => a.anchors.length - b.anchors.length)) {
    const halfW = pillHalfWidth(flow);
    const boxAt = ({ x, y }: Point): Box => ({ x1: x - halfW - PILL_MARGIN, y1: y - PILL_H / 2, x2: x + halfW + PILL_MARGIN, y2: y + PILL_H / 2 });
    // Centred on the line, else to either side but still touching it.
    for (const shift of [0, halfW - 10, 10 - halfW]) {
      const spot = anchors
        .map((anchor) => ({ x: Math.round(Math.min(CONTENT_LEFT + CONTENT_W - halfW, Math.max(CONTENT_LEFT + halfW, anchor.x + shift))), y: Math.round(anchor.y) }))
        .find((point) => !taken.some((box) => overlaps(boxAt(point), box)));
      if (!spot) continue;
      taken.push(boxAt(spot));
      placed.push({ flow, ...spot, width: halfW * 2 });
      break;
    }
  }
  return placed;
}
