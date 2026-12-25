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

/** Least room between the layers and the external column, for the lines and their labels. */
const COLUMN_GAP = 136;
export const COLUMN_PAD = 10;
/** The column's two-line heading. */
const COLUMN_HEAD = 40;
const CARD_GAP = 16;
const BAND_PAD = 16;
const BAND_TOP = 34;
const BAND_BOTTOM = 14;
const HEADER_H = 16;
/** Between two rails, so a label on one stays off the next, and between two lines ending on one card. */
const RAIL = 14;
/** Between two lines turning beside the external column. */
const LANE = 9;
/** ELK already keeps this much of its own gap under a row clear, so the first rail costs next to nothing. */
const FREE_UNDER_ROW = 10;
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
  const external = new Set(wanted.map(({ role }) => role.id));
  const arriving = data.flows.filter((flow) => external.has(flow.fromRoleId) || external.has(flow.toRoleId)).length;
  // Every line into the column may need its own lane beside it.
  const gap = Math.max(COLUMN_GAP, (arriving + 1) * LANE + COLUMN_PAD + 24);
  const x = contentRight(mains, lines) + (mains.length > 0 ? gap : 0);
  let next = top + COLUMN_HEAD;
  return wanted.map(({ role, centre }) => {
    const y = Math.max(next, centre - size.height / 2);
    next = y + size.height + CARD_GAP;
    return { role, kind: 'aside', x, y, ...size };
  });
}

interface HandFlow {
  readonly flow: MapFlow;
  readonly from: MapNode;
  readonly to: MapNode;
}

/** The lines ELK never sees: to and from the external column, and between two cards of one row. */
function handFlows(flows: readonly MapFlow[], nodes: readonly MapNode[]): HandFlow[] {
  const byId = new Map(nodes.map((node) => [node.role.id, node]));
  return flows.flatMap((flow) => {
    const from = byId.get(flow.fromRoleId);
    const to = byId.get(flow.toRoleId);
    if (!from || !to) return [];
    return from.kind === 'aside' || to.kind === 'aside' || Math.abs(from.y - to.y) < 1 ? [{ flow, from, to }] : [];
  });
}

const isSibling = ({ from, to }: HandFlow) => from.kind === 'main' && to.kind === 'main';
const pairOf = ({ from, to }: HandFlow) => [from.role.id, to.role.id].sort().join(' ');

/** Straight across to the next card of the row, when the label fits between them. */
function straightToSibling(each: HandFlow, all: readonly HandFlow[], nodes: readonly MapNode[]): Point[] | null {
  const { flow, from, to } = each;
  const pair = all.filter((other) => pairOf(other) === pairOf(each));
  const y = centreY(from) + (pair.indexOf(each) - (pair.length - 1) / 2) * 26;
  const [first, second] = to.x > from.x ? [from, to] : [to, from];
  const line = first === from ? [{ x: right(from), y }, { x: to.x, y }] : [{ x: from.x, y }, { x: right(to), y }];
  const fits = second.x - right(first) >= labelWidth(flow.label) + 8 && y > from.y + 8 && y < bottom(from) - 8;
  return fits && !nodes.some((node) => node !== from && node !== to && lineCrosses(line, node)) ? line : null;
}

export interface Rails {
  /** Each line's own rail under its row, counted down from the cards, by connection ID. */
  readonly byFlow: ReadonlyMap<string, number>;
  /** The extra room the rails need under each row, by the row's place in the first-paint layout. */
  readonly strips: ReadonlyMap<number, number>;
}

/**
 * Gives every line that may run under a row a rail of its own there, before ELK runs: ELK then lays its lines out below
 * the strip, so none of them can share a rail.
 */
export function planRails(flows: readonly MapFlow[], nodes: readonly MapNode[]): Rails {
  const all = handFlows(flows, nodes);
  const counts = new Map<number, number>();
  const byFlow = new Map<string, number>();
  for (const each of all) {
    const card = [each.from, each.to].find((node) => node.kind === 'main');
    if (!card || (isSibling(each) && straightToSibling(each, all, nodes))) continue;
    const rail = counts.get(card.y) ?? 0;
    byFlow.set(each.flow.id, rail);
    counts.set(card.y, rail + 1);
  }
  return { byFlow, strips: new Map([...counts].map(([y, count]) => [y, count * RAIL - FREE_UNDER_ROW])) };
}

/** The place nearest the wanted one with room to every line already there, else the roomiest; it is then taken too. */
function claim(taken: number[], wanted: number, low: number, high: number, room: number): number {
  let best = wanted;
  let most = -1;
  for (let step = 0; step <= high - low && most < room; step += 1) {
    for (const at of [wanted - step, wanted + step]) {
      const clear = Math.min(room, ...taken.map((other) => Math.abs(other - at)));
      if (at >= low && at <= high && clear > most) { best = at; most = clear; }
    }
  }
  taken.push(best);
  return best;
}

/** Routes the lines ELK never sees, each on its own rail, lane and card ends. `lines` are the ones ELK routed. */
export function routeByHand(flows: readonly MapFlow[], nodes: readonly MapNode[], lines: readonly (readonly Point[])[], { byFlow }: Rails): Map<string, Point[]> {
  const mains = nodes.filter((node) => node.kind === 'main');
  const all = handFlows(flows, nodes);
  const railY = ({ flow }: HandFlow, card: MapNode) => bottom(card) + RAIL * ((byFlow.get(flow.id) ?? 0) + 1);
  let lane = contentRight(mains, lines) + LANE;
  const nextLane = () => (lane += LANE);

  const exits = new Map(mains.map((card) => [card, lines.flatMap((line) =>
    [line[0]!, line[line.length - 1]!].filter((end) => Math.abs(end.y - bottom(card)) < 1 && end.x > card.x && end.x < right(card)).map((end) => end.x))]));
  const exitX = (card: MapNode, rightward: boolean) =>
    claim(exits.get(card)!, rightward ? right(card) - 22 : card.x + 22, card.x + 12, right(card) - 12, RAIL);

  // A line's last stretch into the column runs level with the rails, so it keeps off every one of them.
  const levels = all.flatMap((each) => {
    const card = [each.from, each.to].find((node) => node.kind === 'main');
    return card && byFlow.has(each.flow.id) ? [railY(each, card)] : [];
  });
  const arrived = new Map<MapNode, number>();
  const endY = (end: MapNode) => {
    const count = all.reduce((sum, { from, to }) => sum + Number(from === end) + Number(to === end), 0);
    const port = (arrived.get(end) ?? 0) + 1;
    arrived.set(end, port);
    return claim(levels, end.y + (end.height * port) / (count + 1), end.y + 5, bottom(end) - 5, RAIL / 2);
  };

  /** Straight across to an external part when nothing is in the way, else under the row to the column. */
  const toColumn = (each: HandFlow, card: MapNode, end: MapNode): Point[] => {
    const y = endY(end);
    const straight = [{ x: right(card), y }, { x: end.x, y }];
    const level = y >= card.y + 8 && y <= bottom(card) - 8;
    if (level && !mains.some((node) => node !== card && lineCrosses(straight, node))) return straight;
    const exit = exitX(card, true);
    const low = railY(each, card);
    const turn = nextLane();
    return [{ x: exit, y: bottom(card) }, { x: exit, y: low }, { x: turn, y: low }, { x: turn, y }, { x: end.x, y }];
  };
  const alongRow = (each: HandFlow): Point[] => {
    const { from, to } = each;
    const rightward = to.x > from.x;
    const start = exitX(from, rightward);
    const end = exitX(to, !rightward);
    const low = railY(each, from);
    return [{ x: start, y: bottom(from) }, { x: start, y: low }, { x: end, y: low }, { x: end, y: bottom(to) }];
  };
  const withinColumn = ({ from, to }: HandFlow): Point[] => {
    const [start, end, turn] = [endY(from), endY(to), nextLane()];
    return [{ x: from.x, y: start }, { x: turn, y: start }, { x: turn, y: end }, { x: to.x, y: end }];
  };
  return new Map(all.map((each) => {
    const { flow, from, to } = each;
    if (isSibling(each)) return [flow.id, straightToSibling(each, all, mains) ?? alongRow(each)];
    if (from.kind === to.kind) return [flow.id, withinColumn(each)];
    return [flow.id, from.kind === 'main' ? toColumn(each, from, to) : toColumn(each, to, from).reverse()];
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
