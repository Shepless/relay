import type { PlanMilestone, PlanSlice } from '../../../src/shared/contracts/plan';

/**
 * Where the Roadmap's arrows go (the owner, 2026-11-30): around the boxes, never over them.
 *
 * A milestone's slices stand in columns, with a gap between two columns and a gap between two boxes of a column. An
 * arrow leaves its slice at the right edge, runs in those gaps only, and enters the slice that needs it at the left
 * edge: down or up the gap between two columns (a channel), and across a column only through a gap between its boxes,
 * or above its first or below its last (a lane). Arrows that share a channel or a lane are spread a little apart, and
 * so are the ends of several arrows on one box. No part of an arrow is over a box other than its own two.
 *
 * This is geometry only, with no canvas: `mapRoutes` gives each arrow as corner points, `pathOf` as a rounded line.
 */

/** A slice's box, and the room between boxes and around a milestone's slices (the canvas's one set of sizes). */
export const W = 210;
export const H = 90;
export const GAP_X = 56;
/** (room for a lane of arrows between two boxes of a column) */
export const GAP_Y = 24;
export const PAD = 20;
export const HEAD = 46;

export interface Point {
  x: number;
  y: number;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** One arrow: from the slice that is needed to the slice that needs it, as the corners of its line. */
export interface MapRoute {
  id: string;
  from: string;
  to: string;
  points: Point[];
}
/** What `mapLayout` gives: each milestone's band, and each placed slice's corner inside its band. */
export interface MapPlaces {
  bands: { id: string; kind: string; x: number; y: number; w: number; h: number }[];
  at: Map<string, Point>;
}

/** How far an arrow keeps from a box it passes. */
const CLEAR = 3;
/** How far a lane's middle is from the box beside it, and how far arrows in it may be spread either side. */
const LANE = 10;
const LANE_ROOM = LANE - CLEAR - 1;
/** How far apart arrows are spread: in a lane, in a channel, and where they meet a box. */
const LANE_STEP = 4;
const SLOT_STEP = 7;
const PORT_STEP = 9;
/** The room an arrow's head needs before the box it points at. */
const ARROW = 18;

interface Placed extends Rect {
  id: string;
  band: number;
  col: number;
}
interface Band extends Rect {
  /** Its boxes by column, top to bottom. */
  cols: Placed[][];
}
/** A height an arrow runs across at: its own end's, or a lane shared with others (then spread by `off`). */
interface Level {
  y: number;
  lane?: string;
}
/** A run down or up a channel, between two heights. */
interface Run {
  band: number;
  channel: number;
  from: Level;
  to: Level;
}
interface Draft {
  id: string;
  from: Placed;
  to: Placed;
  start: Level;
  end: Level;
  runs: Run[];
}

const colLeft = (band: Rect, col: number) => band.x + PAD + col * (W + GAP_X);
const colRight = (band: Rect, col: number) => colLeft(band, col) + W;

/** The part of a channel arrows may run in: channel `k` is left of column `k` (0: left of the first; one past the last: right of it). */
function channelSpan(band: Band, k: number): [number, number] {
  const last = Math.max(1, band.cols.length);
  if (k <= 0) {
    // (left of the first column there is only the milestone's own edge: an arrow that must come in there, from another
    // milestone or round a loop, runs just outside its box, which leaves its head room before the slice)
    return [band.x - ARROW, band.x - CLEAR];
  }
  if (k >= last) {
    return [colRight(band, last - 1) + CLEAR, Math.min(colRight(band, last - 1) + GAP_X, band.x + band.w) - CLEAR];
  }
  return [colRight(band, k - 1) + 8, colLeft(band, k) - ARROW];
}

/** Whether a line across a column at this height is clear of every box in it. */
const clearAt = (boxes: Placed[], y: number, room: number) => boxes.every((box) => y + room <= box.y - CLEAR || y - room >= box.y + box.h + CLEAR);

/** The lanes of a column: above its first box, between each two, below its last. */
function lanesOf(boxes: Placed[]): number[] {
  if (!boxes.length) {
    return [];
  }
  const between = boxes.slice(1).map((box, index) => (boxes[index].y + boxes[index].h + box.y) / 2);
  return [boxes[0].y - LANE, ...between, (boxes.at(-1) as Placed).y + (boxes.at(-1) as Placed).h + LANE];
}

/** Things spread evenly about a middle: `n` of them, `step` apart, never more than `room` either side. */
function spread(n: number, step: number, room: number): number[] {
  const gap = n > 1 ? Math.min(step, (2 * room) / (n - 1)) : 0;
  return Array.from({ length: n }, (_, index) => (index - (n - 1) / 2) * gap);
}

/**
 * Every arrow of the roadmap: one for each slice a placed slice needs that is placed too (none into or out of a
 * milestone drawn as one line), routed through the gaps.
 */
export function mapRoutes(milestones: PlanMilestone[], places: MapPlaces): MapRoute[] {
  const bands: Band[] = places.bands.map((band) => ({ x: band.x, y: band.y, w: band.w, h: band.h, cols: [] }));
  const placed = new Map<string, Placed>();
  milestones.forEach((milestone) => {
    const index = places.bands.findIndex((band) => band.id === milestone.id);
    const band = bands[index];
    for (const slice of milestone.slices) {
      const at = places.at.get(slice.specPath);
      if (!band || !at) {
        continue;
      }
      const col = Math.max(0, Math.round((at.x - PAD) / (W + GAP_X)));
      const box: Placed = { id: slice.specPath, band: index, col, x: band.x + at.x, y: band.y + at.y, w: W, h: H };
      placed.set(slice.specPath, box);
      (band.cols[col] ??= []).push(box);
    }
  });
  for (const band of bands) {
    band.cols = Array.from(band.cols, (col) => (col ?? []).sort((a, b) => a.y - b.y));
  }

  const drafts: Draft[] = [];
  for (const milestone of milestones) {
    for (const slice of milestone.slices) {
      for (const need of slice.needs) {
        const from = placed.get(need);
        const to = placed.get(slice.specPath);
        if (from && to && from !== to) {
          drafts.push({ id: `${need}->${slice.specPath}`, from, to, start: { y: 0 }, end: { y: 0 }, runs: [] });
        }
      }
    }
  }

  // Where each arrow meets its two boxes: several on one side are spread about its middle, in the order of where
  // they come from or go to, so they do not cross at the box
  const middle = (box: Placed) => box.y + box.h / 2;
  const ends = (side: 'from' | 'to') => {
    const other = side === 'from' ? 'to' : 'from';
    const byBox = new Map<Placed, Draft[]>();
    drafts.forEach((draft) => byBox.set(draft[side], [...(byBox.get(draft[side]) ?? []), draft]));
    for (const [box, list] of byBox) {
      list.sort((a, b) => middle(a[other]) - middle(b[other]) || a[other].x - b[other].x);
      const offs = spread(list.length, PORT_STEP, (H - 30) / 2);
      list.forEach((draft, index) => (draft[side === 'from' ? 'start' : 'end'] = { y: middle(box) + offs[index] }));
    }
  };
  ends('from');
  ends('to');

  // Each arrow's way: the channels it runs down or up, and the height it crosses each column between them at
  for (const draft of drafts) {
    const { from, to } = draft;
    const exit = from.col + 1;
    const entry = to.col;
    if (from.band !== to.band) {
      // Another milestone: out into the channel, to the gap between two milestones beside the one it goes to, along
      // that gap, and in by the channel left of its slice. (It leaves one milestone's box and enters another's.)
      const target = bands[to.band];
      const gap: Level = from.band < to.band ? { y: target.y - 6, lane: `gap:${to.band}:above` } : { y: target.y + target.h + 6, lane: `gap:${to.band}:below` };
      draft.runs.push({ band: from.band, channel: exit, from: draft.start, to: gap }, { band: to.band, channel: entry, from: gap, to: draft.end });
      continue;
    }
    const band = bands[from.band];
    let level = draft.start;
    let channel = exit;
    while (channel !== entry) {
      // (forward: across the column right of this channel; back, for a loop in what needs what: across the one left of it)
      const forward = entry > channel;
      const boxes = band.cols[forward ? channel : channel - 1] ?? [];
      let next = level;
      // (straight on where that keeps well clear of the column's boxes; else through the lane that costs least)
      if (!clearAt(boxes, level.y, LANE_ROOM)) {
        const here = level.y;
        const y = lanesOf(boxes).reduce((best, lane) => (Math.abs(lane - here) + Math.abs(lane - draft.end.y) < Math.abs(best - here) + Math.abs(best - draft.end.y) ? lane : best));
        next = { y, lane: `${from.band}:${Math.round(y)}` };
      }
      draft.runs.push({ band: from.band, channel, from: level, to: next });
      level = next;
      channel += forward ? 1 : -1;
    }
    draft.runs.push({ band: from.band, channel: entry, from: level, to: draft.end });
  }

  // Arrows in one lane are spread about its middle
  const inLane = new Map<string, Draft[]>();
  for (const draft of drafts) {
    for (const lane of new Set(draft.runs.flatMap((run) => [run.from.lane, run.to.lane]).filter((key): key is string => !!key))) {
      inLane.set(lane, [...(inLane.get(lane) ?? []), draft]);
    }
  }
  const off = new Map<string, number>();
  for (const [lane, list] of inLane) {
    list.sort((a, b) => a.start.y - b.start.y || a.end.y - b.end.y);
    const offs = spread(list.length, LANE_STEP, lane.startsWith('gap:') ? 3 : LANE_ROOM);
    list.forEach((draft, index) => off.set(`${lane}|${draft.id}`, offs[index]));
  }
  const yOf = (draft: Draft, level: Level) => level.y + (level.lane ? (off.get(`${level.lane}|${draft.id}`) ?? 0) : 0);

  // Arrows that go down or up one channel each have a place of their own across it, ordered so that two that go the
  // same way do not cross
  const inChannel = new Map<string, { draft: Draft; run: Run }[]>();
  for (const draft of drafts) {
    for (const run of draft.runs) {
      if (yOf(draft, run.from) !== yOf(draft, run.to)) {
        const key = `${run.band}:${run.channel}`;
        inChannel.set(key, [...(inChannel.get(key) ?? []), { draft, run }]);
      }
    }
  }
  const slot = new Map<Run, number>();
  for (const list of inChannel.values()) {
    const { band, channel } = list[0].run;
    const [left, right] = channelSpan(bands[band], channel);
    const down = (one: { draft: Draft; run: Run }) => yOf(one.draft, one.run.to) > yOf(one.draft, one.run.from);
    list.sort((a, b) => Number(!down(a)) - Number(!down(b)) || (down(a) ? yOf(b.draft, b.run.from) - yOf(a.draft, a.run.from) : yOf(a.draft, a.run.from) - yOf(b.draft, b.run.from)));
    const offs = spread(list.length, SLOT_STEP, (right - left) / 2);
    list.forEach((one, index) => slot.set(one.run, (left + right) / 2 + offs[index]));
    // Two arrows at one height, one coming into the channel from its left and one leaving it to the right (an arrow out
    // of a box beside an arrow into its neighbour in the same row), would lie on one another between their two places:
    // those two change places. (A few passes: a change of places can set up another.)
    for (let pass = 0; pass < list.length; pass += 1) {
      let changed = false;
      for (const a of list) {
        for (const b of list) {
          const [xa, xb] = [slot.get(a.run) as number, slot.get(b.run) as number];
          if (a.draft !== b.draft && xb < xa && sides(a.draft, a.run).left.some((ya) => sides(b.draft, b.run).right.some((yb) => Math.abs(yOf(a.draft, ya) - yOf(b.draft, yb)) < 2))) {
            slot.set(a.run, xb);
            slot.set(b.run, xa);
            changed = true;
          }
        }
      }
      if (!changed) {
        break;
      }
    }
  }

  return drafts.map((draft) => {
    const points: Point[] = [{ x: draft.from.x + draft.from.w, y: yOf(draft, draft.start) }];
    for (const run of draft.runs) {
      const x = slot.get(run);
      if (x !== undefined) {
        points.push({ x, y: yOf(draft, run.from) }, { x, y: yOf(draft, run.to) });
      }
    }
    points.push({ x: draft.to.x, y: yOf(draft, draft.end) });
    return { id: draft.id, from: draft.from.id, to: draft.to.id, points: tidy(points) };
  });
}

/** The heights at which an arrow's run in a channel is joined from the channel's left, and from its right. */
function sides(draft: Draft, run: Run): { left: Level[]; right: Level[] } {
  const index = draft.runs.indexOf(run);
  const before = draft.runs[index - 1];
  const after = draft.runs[index + 1];
  // (it comes from its own box, or from the channel before; it goes on to the next channel, or into the box it points at.
  // Another milestone's arrow turns in the gap between milestones, where nothing else is at its height)
  const fromLeft = !before || before.band !== run.band || before.channel < run.channel;
  const toRight = !after || after.band !== run.band || after.channel > run.channel;
  return { left: [...(fromLeft ? [run.from] : []), ...(toRight ? [] : [run.to])], right: [...(fromLeft ? [] : [run.from]), ...(toRight ? [run.to] : [])] };
}

/** The corners of a line without the points that turn nothing: one said twice, or one in the middle of a straight run. */
function tidy(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out.at(-1);
    const before = out.at(-2);
    if (last && last.x === point.x && last.y === point.y) {
      continue;
    }
    if (last && before && ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))) {
      out[out.length - 1] = point;
      continue;
    }
    out.push(point);
  }
  return out;
}

/** An arrow's line for the canvas: straight runs with each corner rounded, inside the corner itself. */
export function pathOf(points: Point[], radius = 6): string {
  if (points.length < 2) {
    return '';
  }
  const n = (value: number) => String(Math.round(value * 10) / 10);
  const parts = [`M ${n(points[0].x)} ${n(points[0].y)}`];
  for (let index = 1; index < points.length - 1; index += 1) {
    const [before, corner, after] = [points[index - 1], points[index], points[index + 1]];
    const into = Math.hypot(corner.x - before.x, corner.y - before.y);
    const out = Math.hypot(after.x - corner.x, after.y - corner.y);
    const r = Math.min(radius, into / 2, out / 2);
    const a = { x: corner.x - ((corner.x - before.x) / (into || 1)) * r, y: corner.y - ((corner.y - before.y) / (into || 1)) * r };
    const b = { x: corner.x + ((after.x - corner.x) / (out || 1)) * r, y: corner.y + ((after.y - corner.y) / (out || 1)) * r };
    parts.push(`L ${n(a.x)} ${n(a.y)}`, `Q ${n(corner.x)} ${n(corner.y)} ${n(b.x)} ${n(b.y)}`);
  }
  const end = points.at(-1) as Point;
  parts.push(`L ${n(end.x)} ${n(end.y)}`);
  return parts.join(' ');
}

/** Whether a straight run between two corners passes over a box, nearer than `clear` to it (for the tests, and nothing else). */
export function crosses(a: Point, b: Point, box: Rect, clear = 0): boolean {
  const [left, right, top, bottom] = [Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y)];
  return right > box.x - clear && left < box.x + box.w + clear && bottom > box.y - clear && top < box.y + box.h + clear;
}

export type GraphOrientation = 'horizontal' | 'vertical';

export interface GraphNodePlace {
  specPath: string;
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
}

export interface GraphEdgePath {
  id: string;
  from: string;
  to: string;
  d: string;
  points: Point[];
}

export interface MilestoneGraphLayout {
  orientation: GraphOrientation;
  width: number;
  height: number;
  viewBox: string;
  nodes: GraphNodePlace[];
  edges: GraphEdgePath[];
}

function tidyGraphPoints(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out.at(-1);
    const before = out.at(-2);
    if (last && last.x === point.x && last.y === point.y) {
      continue;
    }
    if (last && before && ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))) {
      out[out.length - 1] = point;
      continue;
    }
    out.push(point);
  }
  return out;
}

/**
 * Computes a responsive per-milestone SVG dependency graph layout: left-to-right on desktop (`horizontal`) and
 * top-to-bottom on mobile (`vertical`, wrapping layers to at most 2 columns so 390px viewports never scroll sideways).
 * Edges are orthogonally routed through inter-column and inter-row gaps around non-endpoint nodes, with `viewBox`
 * sized to enclose all nodes, curves, and arrowheads without clipping.
 */
export function milestoneGraphLayout(
  slices: readonly Pick<PlanSlice, 'specPath' | 'needs'>[],
  orientation: GraphOrientation,
): MilestoneGraphLayout {
  if (!slices.length) {
    return { orientation, width: 1, height: 1, viewBox: '0 0 1 1', nodes: [], edges: [] };
  }
  const inside = new Set(slices.map((slice) => slice.specPath));
  const byPath = new Map(slices.map((slice) => [slice.specPath, slice]));
  const depth = new Map<string, number>();
  const depthOf = (specPath: string, seen: Set<string> = new Set()): number => {
    const known = depth.get(specPath);
    if (known !== undefined) {
      return known;
    }
    const slice = byPath.get(specPath);
    const before = (slice?.needs ?? []).filter((need) => inside.has(need) && !seen.has(need));
    const value = before.length ? 1 + Math.max(...before.map((need) => depthOf(need, new Set([...seen, specPath])))) : 0;
    depth.set(specPath, value);
    return value;
  };
  const layers: string[][] = [];
  for (const slice of slices) {
    (layers[depthOf(slice.specPath)] ??= []).push(slice.specPath);
  }
  const filled = layers.filter(Boolean);
  const nodeW = orientation === 'vertical' ? 156 : 164;
  const nodeH = 38;
  const pos = new Map<string, GraphNodePlace>();
  let maxNodeX = 0;
  let maxNodeY = 0;

  if (orientation === 'horizontal') {
    const gapX = 46;
    const gapY = 18;
    filled.forEach((layer, colIndex) => {
      layer.forEach((specPath, rowIndex) => {
        const x = colIndex * (nodeW + gapX);
        const y = rowIndex * (nodeH + gapY);
        pos.set(specPath, { specPath, x, y, w: nodeW, h: nodeH, depth: colIndex });
        maxNodeX = Math.max(maxNodeX, x + nodeW);
        maxNodeY = Math.max(maxNodeY, y + nodeH);
      });
    });
  } else {
    const gapX = 20;
    const gapY = 18;
    const layerGapY = 26;
    const colsPerRow = 2;
    let currentY = 0;
    filled.forEach((layer, layerIndex) => {
      const rowsInLayer = Math.max(1, Math.ceil(layer.length / colsPerRow));
      layer.forEach((specPath, idx) => {
        const subCol = idx % colsPerRow;
        const subRow = Math.floor(idx / colsPerRow);
        const x = subCol * (nodeW + gapX);
        const y = currentY + subRow * (nodeH + gapY);
        pos.set(specPath, { specPath, x, y, w: nodeW, h: nodeH, depth: layerIndex });
        maxNodeX = Math.max(maxNodeX, x + nodeW);
        maxNodeY = Math.max(maxNodeY, y + nodeH);
      });
      currentY += rowsInLayer * nodeH + (rowsInLayer - 1) * gapY + layerGapY;
    });
  }

  const allNodes = slices.map((slice) => pos.get(slice.specPath)).filter((node): node is GraphNodePlace => !!node);
  const cols: GraphNodePlace[][] = [];
  if (orientation === 'horizontal') {
    for (const node of allNodes) {
      (cols[node.depth] ??= []).push(node);
    }
    for (const col of cols) {
      col.sort((a, b) => a.y - b.y);
    }
  }

  const horizClear = (boxes: GraphNodePlace[], y: number) =>
    boxes.every((box) => y + 3 <= box.y - 3 || y - 3 >= box.y + box.h + 3);
  const horizLanes = (boxes: GraphNodePlace[]): number[] => {
    if (!boxes.length) {
      return [];
    }
    const between = boxes.slice(1).map((box, idx) => (boxes[idx].y + boxes[idx].h + box.y) / 2);
    return [boxes[0].y - 9, ...between, (boxes.at(-1) as GraphNodePlace).y + (boxes.at(-1) as GraphNodePlace).h + 9];
  };
  const channelX = (k: number): number => {
    const gapX = 46;
    if (k <= 0) {
      return -16;
    }
    if (k >= filled.length) {
      return maxNodeX + 16;
    }
    return k * (nodeW + gapX) - gapX / 2;
  };
  const vertClear = (x: number, yA: number, yB: number, from: GraphNodePlace, to: GraphNodePlace) =>
    allNodes.every(
      (box) =>
        box === from ||
        box === to ||
        !crosses({ x, y: Math.min(yA, yB) }, { x, y: Math.max(yA, yB) }, box, 3),
    );
  const horizSegClear = (y: number, xA: number, xB: number, from: GraphNodePlace, to: GraphNodePlace) =>
    allNodes.every(
      (box) =>
        box === from ||
        box === to ||
        !crosses({ x: Math.min(xA, xB), y }, { x: Math.max(xA, xB), y }, box, 3),
    );

  // Count incoming/outgoing ports to spread multi-edge endpoints cleanly
  const outEdges = new Map<string, string[]>();
  const inEdges = new Map<string, string[]>();
  for (const slice of slices) {
    const to = pos.get(slice.specPath);
    if (!to) {
      continue;
    }
    for (const need of slice.needs) {
      const from = pos.get(need);
      if (!from || from === to) {
        continue;
      }
      outEdges.set(need, [...(outEdges.get(need) ?? []), slice.specPath]);
      inEdges.set(slice.specPath, [...(inEdges.get(slice.specPath) ?? []), need]);
    }
  }
  const portSpread = (list: string[], item: string, room: number): number => {
    if (list.length <= 1) {
      return 0;
    }
    const idx = list.indexOf(item);
    const step = Math.min(5, (2 * room) / (list.length - 1));
    return (idx - (list.length - 1) / 2) * step;
  };

  let backCount = 0;
  let vertBypassCount = 0;
  const edges: GraphEdgePath[] = [];

  for (const slice of slices) {
    const to = pos.get(slice.specPath);
    if (!to) {
      continue;
    }
    for (const need of slice.needs) {
      const from = pos.get(need);
      if (!from || from === to) {
        continue;
      }
      const outOff = portSpread(outEdges.get(need) ?? [], slice.specPath, 8);
      const inOff = portSpread(inEdges.get(slice.specPath) ?? [], need, 8);
      let points: Point[];

      if (orientation === 'horizontal') {
        const y1 = from.y + from.h / 2 + outOff;
        const y2 = to.y + to.h / 2 + inOff;
        if (to.depth > from.depth) {
          points = [{ x: from.x + from.w, y: y1 }];
          let curY = y1;
          for (let col = from.depth + 1; col < to.depth; col += 1) {
            const boxes = cols[col] ?? [];
            if (!horizClear(boxes, curY)) {
              const cx = channelX(col);
              const nextY = horizLanes(boxes).reduce((best, lane) =>
                Math.abs(lane - curY) + Math.abs(lane - y2) < Math.abs(best - curY) + Math.abs(best - y2) ? lane : best,
              );
              points.push({ x: cx, y: curY }, { x: cx, y: nextY });
              curY = nextY;
            }
          }
          const entryX = channelX(to.depth);
          if (Math.abs(curY - y2) > 0.5) {
            points.push({ x: entryX, y: curY }, { x: entryX, y: y2 });
          }
          points.push({ x: to.x - 3, y: y2 });
        } else {
          const exitX = channelX(from.depth + 1);
          const entryX = channelX(to.depth);
          const idx = backCount++;
          const useTop = (y1 + y2) / 2 < maxNodeY / 2;
          const bypassY = useTop ? -12 - idx * 5 : maxNodeY + 12 + idx * 5;
          points = [
            { x: from.x + from.w, y: y1 },
            { x: exitX, y: y1 },
            { x: exitX, y: bypassY },
            { x: entryX, y: bypassY },
            { x: entryX, y: y2 },
            { x: to.x - 3, y: y2 },
          ];
        }
      } else {
        const x1 = from.x + from.w / 2 + outOff;
        const x2 = to.x + to.w / 2 + inOff;
        const fromBottom = from.y + from.h;
        const toTop = to.y - 3;
        const fromGapY = fromBottom + 9;
        const toGapY = to.y - 9;

        if (to.y > from.y && Math.abs(fromGapY - toGapY) <= 4 && horizSegClear((fromBottom + to.y) / 2, x1, x2, from, to)) {
          const midY = (fromBottom + to.y) / 2;
          points = [
            { x: x1, y: fromBottom },
            { x: x1, y: midY },
            { x: x2, y: midY },
            { x: x2, y: toTop },
          ];
        } else {
          const midGapX = maxNodeX > nodeW ? nodeW + 10 : maxNodeX + 14;
          const leftGutter = -14;
          const rightGutter = maxNodeX + 14;
          const candidates = [x1, x2, midGapX, rightGutter, leftGutter];
          let chanX = candidates.find((cx) => vertClear(cx, fromGapY, toGapY, from, to));
          if (chanX === undefined) {
            const idx = vertBypassCount++;
            chanX = rightGutter + idx * 5;
          } else if (chanX === midGapX && vertBypassCount > 0) {
            // Slight stagger when multiple bypass edges share the center channel
            chanX = midGapX + ((vertBypassCount % 3) - 1) * 3;
            vertBypassCount += 1;
          } else if (chanX !== x1 && chanX !== x2) {
            vertBypassCount += 1;
          }
          points = [
            { x: x1, y: fromBottom },
            { x: x1, y: fromGapY },
            { x: chanX, y: fromGapY },
            { x: chanX, y: toGapY },
            { x: x2, y: toGapY },
            { x: x2, y: toTop },
          ];
        }
      }

      const clean = tidyGraphPoints(points);
      edges.push({ id: `${need}->${slice.specPath}`, from: need, to: slice.specPath, d: pathOf(clean, 6), points: clean });
    }
  }

  let minX = 0;
  let minY = 0;
  let maxX = maxNodeX;
  let maxY = maxNodeY;
  for (const node of allNodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + node.w);
    maxY = Math.max(maxY, node.y + node.h);
  }
  for (const edge of edges) {
    for (const pt of edge.points) {
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  const pad = 10;
  const vx = Math.floor(minX - pad);
  const vy = Math.floor(minY - pad);
  const width = Math.ceil(maxX - minX + pad * 2);
  const height = Math.ceil(maxY - minY + pad * 2);
  return { orientation, width, height, viewBox: `${vx} ${vy} ${width} ${height}`, nodes: allNodes, edges };
}
