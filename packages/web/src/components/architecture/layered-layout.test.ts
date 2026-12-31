import type { AuditLayout } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { layeredLayout } from './layered-layout';

function separated(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
}

const ids = ['interface', 'core', 'data', 'external', 'unknown'];
const layout = {
  layers: ids.map(id => ({ id })),
  nodes: Array.from({ length: 10 }, (_, i) => ({ id: String(i), layerId: ids[Math.floor(i / 2)]!, order: i, role: 'Read orders', label: 'Store' })),
  edges: [[0, 0], [0, 2], [0, 2], [1, 0], [4, 0], [2, 5], [6, 8], [9, 1], [9, 0]].map(([from, to], i) =>
    ({ id: 'edge' + i, fromId: String(from), toId: String(to), label: 'Calls', siteCount: 1, overlay: {} })),
  ports: [],
} as unknown as AuditLayout;

test.each([true, false])('ordered bands, measured wrapping and separated orthogonal tracks (mobile %s)', mobile => {
  const heights = new Map([['0', 310], ['edge:edge0', 78]]);
  const drawing = layeredLayout(layout, mobile, heights);
  expect(layeredLayout({ ...layout, nodes: [...layout.nodes].reverse(), edges: [...layout.edges].reverse() }, mobile, heights)).toEqual(drawing);
  expect(drawing.bands.map(b => b.layer.id)).toEqual(ids);
  expect(drawing.paths).toHaveLength(layout.edges.length);
  const boxes = drawing.boxes.flatMap(box => [box, ...box.labels.map(l => ({ ...l, width: box.width, x: box.x }))]);

  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) expect(separated(a, b)).toBe(true);
  }
  checkRoutes(drawing, boxes);
});

test('opposite columns separate coincident measured source tracks', () => {
  const edges = layout.edges.slice(0, 2).map((edge, i) => ({ ...edge, fromId: String(i), toId: i ? '2' : '4' }));
  const heights = new Map([['0', 80], ['1', 82], ['edge:edge0', 42], ['edge:edge1', 28]]);
  const drawing = layeredLayout({ ...layout, edges }, false, heights);
  checkRoutes(drawing, drawing.boxes);
});

type Track = { vertical: boolean; axis: number; low: number; high: number };

function tracksSeparated(a: Track, b: Track) {
  return a.vertical !== b.vertical || a.axis !== b.axis || a.high < b.low || a.low > b.high;
}

function checkRoutes(drawing: ReturnType<typeof layeredLayout>, boxes: Parameters<typeof separated>[0][]) {
  const tracks: Track[] = [];
  for (const { points } of drawing.paths) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!;
      expect(a.x === b.x || a.y === b.y).toBe(true);
      const segment = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
      for (const box of boxes) expect(separated(segment, box)).toBe(true);
      const vertical = a.x === b.x;
      const low = vertical ? segment.y : segment.x;
      tracks.push({ vertical, axis: vertical ? a.x : a.y, low, high: low + (vertical ? segment.height : segment.width) });
    }
  }
  for (const [i, a] of tracks.entries()) {
    for (const b of tracks.slice(i + 1)) expect(tracksSeparated(a, b)).toBe(true);
  }
}
