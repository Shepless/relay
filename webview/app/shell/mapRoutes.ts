import type { PlanSlice } from '../../../src/shared/contracts/plan';

/** The Roadmap's dependency graph: where each slice's node stands and how its arrows run (geometry only, no canvas). */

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
