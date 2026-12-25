// The System Map's surroundings: the External services column, the lines into it and the labelled layer bands.
import { CARD_SIZES, labelWidth, lineCrosses, tierGroups, type Box, type MapData, type MapFlow, type MapNode, type Point } from './system-map-data';

interface Band {
  readonly id: string;
  readonly label: string;
  readonly subtitle: string;
  readonly box: Box;
  /** Where the layer's name sits, clear of every line. */
  readonly header: Box;
}
export interface MapFrame {
  readonly bands: readonly Band[];
  /** The dashed External services column, when the map has external parts. */
  readonly column: Box | null;
  /** Everything drawn, which Fit frames. */
  readonly bounds: Box | null;
}

/** Room between the layers and the external column, for the lines and their labels. */
const COLUMN_GAP = 136;
export const COLUMN_PAD = 10;
/** The column's two-line heading. */
const COLUMN_HEAD = 40;
const CARD_GAP = 16;
const BAND_PAD = 16;
const BAND_TOP = 34;
const BAND_BOTTOM = 14;
const HEADER_H = 16;
/** Generous widths of one character of a layer's name (13px) and subtitle (12px). */
const NAME_CHAR_W = 7.5;
const SUBTITLE_CHAR_W = 6.5;

const right = (box: Box) => box.x + box.width;
const bottom = (box: Box) => box.y + box.height;
const centreY = (box: Box) => box.y + box.height / 2;

/** The rightmost edge of the layered parts and their lines. */
const contentRight = (mains: readonly MapNode[], lines: readonly (readonly Point[])[]) =>
  Math.max(0, ...mains.map(right), ...lines.flatMap((line) => line.map((point) => point.x)));

/** External parts in one column on the right, each as level with the parts it talks to as the others allow. */
export function placeExternals(data: MapData, mains: readonly MapNode[], lines: readonly (readonly Point[])[], compact: boolean): MapNode[] {
  const size = CARD_SIZES[compact ? 'compact' : 'full'].aside;
  const byId = new Map(mains.map((node) => [node.role.id, node]));
  const top = Math.min(...mains.map((node) => node.y), 0);
  const wanted = data.roles.filter((role) => role.kind === 'external').map((role) => {
    const linked = data.flows.flatMap((flow) => {
      if (flow.fromRoleId !== role.id && flow.toRoleId !== role.id) return [];
      return byId.get(flow.fromRoleId === role.id ? flow.toRoleId : flow.fromRoleId) ?? [];
    });
    const centre = linked.length > 0 ? linked.reduce((sum, node) => sum + centreY(node), 0) / linked.length : top;
    return { role, centre };
  }).sort((a, b) => a.centre - b.centre);
  const x = contentRight(mains, lines) + (mains.length > 0 ? COLUMN_GAP : 0);
  let next = top + COLUMN_HEAD;
  return wanted.map(({ role, centre }) => {
    const y = Math.max(next, centre - size.height / 2);
    next = y + size.height + CARD_GAP;
    return { role, kind: 'aside', x, y, ...size };
  });
}

/** The bottom of the row of cards a card stands in; nothing but lines runs just under it. */
function rowBottom(card: MapNode, mains: readonly MapNode[]): number {
  let low = bottom(card);
  for (const node of [...mains].sort((a, b) => a.y - b.y)) if (node.y < low && bottom(node) > card.y) low = Math.max(low, bottom(node));
  return low;
}

/** Lines ELK never sees: to and from the external column, and between two cards of one row. */
const routedByHand = (from: MapNode, to: MapNode): boolean => from.kind === 'aside' || to.kind === 'aside' || Math.abs(from.y - to.y) < 1;

interface Run {
  readonly mains: readonly MapNode[];
  readonly index: number;
  /** Where lines heading for the column turn. */
  readonly channel: number;
  /** This line's place among those sharing its two ends, or its external end. */
  readonly port: number;
  readonly count: number;
}

/** The clear strip under a card's row, a little lower for each line so they stay apart. */
const under = (card: MapNode, { mains, index }: Run) => rowBottom(card, mains) + 10 + (index % 4) * 7;

/** Straight across to the next card of the row when the label fits between them, else along the strip under the row. */
function alongRow(from: MapNode, to: MapNode, label: string, run: Run): Point[] {
  const rightward = to.x > from.x;
  const [first, second] = rightward ? [from, to] : [to, from];
  const y = centreY(from) + (run.port - (run.count - 1) / 2) * 26;
  const straight = rightward ? [{ x: right(from), y }, { x: to.x, y }] : [{ x: from.x, y }, { x: right(to), y }];
  if (second.x - right(first) >= labelWidth(label) + 8 && !run.mains.some((node) => node !== from && node !== to && lineCrosses(straight, node))) return straight;
  const inset = 22 + (run.index % 4) * 14;
  const start = rightward ? right(from) - inset : from.x + inset;
  const end = rightward ? to.x + inset : right(to) - inset;
  const low = under(from, run);
  return [{ x: start, y: bottom(from) }, { x: start, y: low }, { x: end, y: low }, { x: end, y: bottom(to) }];
}

/** From a card to an external part: straight across when nothing is in the way, else under the row to the column. */
function toColumn(card: MapNode, end: MapNode, run: Run): Point[] {
  const endY = end.y + (end.height * (run.port + 1)) / (run.count + 1);
  const straight = [{ x: right(card), y: endY }, { x: end.x, y: endY }];
  const level = endY >= card.y + 8 && endY <= bottom(card) - 8;
  if (level && !run.mains.some((node) => node !== card && lineCrosses(straight, node))) return straight;
  const exit = right(card) - 18 - (run.index % 4) * 14;
  const low = under(card, run);
  const lane = run.channel + (run.index % 6) * 9;
  return [{ x: exit, y: bottom(card) }, { x: exit, y: low }, { x: lane, y: low }, { x: lane, y: endY }, { x: end.x, y: endY }];
}

/** Down the left of the column, between two external parts. */
function withinColumn(from: MapNode, to: MapNode): Point[] {
  const lane = from.x - 18;
  return [{ x: from.x, y: centreY(from) }, { x: lane, y: centreY(from) }, { x: lane, y: centreY(to) }, { x: to.x, y: centreY(to) }];
}

export function routeByHand(flows: readonly MapFlow[], nodes: readonly MapNode[], lines: readonly (readonly Point[])[]): Map<string, Point[]> {
  const byId = new Map(nodes.map((node) => [node.role.id, node]));
  const mains = nodes.filter((node) => node.kind === 'main');
  const channel = contentRight(mains, lines) + 16;
  const direct = flows.flatMap((flow) => {
    const from = byId.get(flow.fromRoleId);
    const to = byId.get(flow.toRoleId);
    return from && to && routedByHand(from, to) ? [{ flow, from, to }] : [];
  });
  /** Lines into one external part share its side; others share with the lines between the same two cards. */
  const sharing = ({ from, to }: (typeof direct)[number]) =>
    [from, to].find((node) => node.kind === 'aside')?.role.id ?? [from.role.id, to.role.id].sort().join(' ');
  const taken = new Map<string, number>();
  return new Map(direct.map((each, index) => {
    const { flow, from, to } = each;
    const key = sharing(each);
    const port = taken.get(key) ?? 0;
    taken.set(key, port + 1);
    const run: Run = { mains, index, channel, port, count: direct.filter((other) => sharing(other) === key).length };
    if (from.kind === 'main' && to.kind === 'main') return [flow.id, alongRow(from, to, flow.label, run)];
    if (from.kind === 'aside' && to.kind === 'aside') return [flow.id, withinColumn(from, to)];
    return [flow.id, from.kind === 'main' ? toColumn(from, to, run) : toColumn(to, from, run).reverse()];
  }));
}

/** The first place along the top of a band that no line runs through; failing that, left of everything drawn. */
function headerSpot(label: string, subtitle: string, band: Box, lines: readonly (readonly Point[])[]): Box {
  const width = Math.ceil(label.length * NAME_CHAR_W + (subtitle ? subtitle.length * SUBTITLE_CHAR_W + 10 : 0));
  const at = (x: number): Box => ({ x, y: band.y + 9, width, height: HEADER_H });
  const clear = (box: Box) => !lines.some((line) => lineCrosses(line, { x: box.x - 12, y: box.y - 2, width: box.width + 24, height: box.height + 4 }));
  for (let x = band.x + BAND_PAD; x + width <= right(band) - BAND_PAD; x += 8) if (clear(at(x))) return at(x);
  return at(band.x - width);
}

function bandsOf(data: MapData, mains: readonly MapNode[], lines: readonly (readonly Point[])[]): Band[] {
  const xs = [...mains.flatMap((node) => [node.x, right(node)]), ...lines.flatMap((line) => line.map((point) => point.x))];
  const left = Math.min(...xs) - BAND_PAD;
  const byId = new Map(mains.map((node) => [node.role.id, node]));
  const mainRight = Math.max(...mains.map(right));
  // Lines heading for the external column leave the band; only the layered parts set its width.
  const width = mainRight + BAND_PAD - left;
  const bands = tierGroups(data).map(({ tier, roles }) => {
    const cards = roles.flatMap((role) => byId.get(role.id) ?? []);
    const y = Math.min(...cards.map((node) => node.y)) - BAND_TOP;
    const box = { x: left, y, width, height: Math.max(...cards.map(bottom)) + BAND_BOTTOM - y };
    return { id: tier.id, label: tier.label, subtitle: tier.subtitle, box, header: headerSpot(tier.label, tier.subtitle, box, lines) };
  });
  // A heading that had to move out to the left widens every band with it, so the layers stay aligned.
  const start = Math.min(left, ...bands.map((band) => band.header.x - BAND_PAD));
  return bands.map((band) => ({ ...band, box: { ...band.box, x: start, width: band.box.width + left - start } }));
}

function columnOf(asides: readonly MapNode[]): Box | null {
  const [first] = asides;
  if (!first) return null;
  const y = first.y - COLUMN_HEAD - COLUMN_PAD;
  return { x: first.x - COLUMN_PAD, y, width: first.width + COLUMN_PAD * 2, height: Math.max(...asides.map(bottom)) + COLUMN_PAD - y };
}

function unionOf(boxes: readonly Box[]): Box | null {
  if (boxes.length === 0) return null;
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return { x, y, width: Math.max(...boxes.map(right)) - x, height: Math.max(...boxes.map(bottom)) - y };
}

export function mapFrame(data: MapData, nodes: readonly MapNode[], lines: readonly (readonly Point[])[] = []): MapFrame {
  const mains = nodes.filter((node) => node.kind === 'main');
  const bands = mains.length > 0 ? bandsOf(data, mains, lines) : [];
  const column = columnOf(nodes.filter((node) => node.kind === 'aside'));
  const points = lines.flatMap((line) => line.map((point) => ({ ...point, width: 0, height: 0 })));
  return { bands, column, bounds: unionOf([...nodes, ...bands.map((band) => band.box), ...(column ? [column] : []), ...points]) };
}

/** The boxes a line's label must stay off besides the cards: every heading. */
export const headingBoxes = ({ bands, column }: MapFrame): Box[] => [
  ...bands.map((band) => band.header),
  ...(column ? [{ ...column, height: COLUMN_HEAD + COLUMN_PAD }] : []),
];
