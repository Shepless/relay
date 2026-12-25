import { expect, test } from 'vitest';
import { boxesOverlap, CARD_SIZES, LABEL_MAX_W, lineCrosses, supportingRoles, type MapData, type MapNode } from './system-map-data';
import { headingBoxes, mapFrame, type MapFrame } from './system-map-frame';
import { layoutMap, layoutMapWithElk, mapEdges, roundedOrthogonalPath, routeEdges, type MapEdge } from './system-map-layout';
import type { BlueprintRole } from './tone';

const role = (id: string, tierId: string, over: Partial<BlueprintRole> = {}): BlueprintRole => ({
  id, tierId, kind: 'internal', optional: false, name: id, summary: '', paths: [], owns: [], staysOutOf: [],
  flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', ...over,
});
const flow = (from: string, to: string) => ({ id: `${from}->${to}`, fromRoleId: from, toRoleId: to, label: 'x', runtime: false });
const tier = (id: string, order: number) => ({ id, order, label: id, subtitle: '' });
const DATA: MapData = {
  tiers: [tier('a', 1), tier('b', 2), tier('c', 3)],
  roles: [
    role('web', 'a'),
    role('server', 'b', { subModules: ['auth', 'ws', 'proxy'].map((name) => ({ name, fileCount: 2 })) }),
    role('docker', 'b', { kind: 'external' }),
    role('storage', 'c'),
    role('contract', 'c', { kind: 'shared' }),
  ],
  flows: [flow('web', 'server'), flow('server', 'docker'), flow('server', 'storage'), flow('web', 'contract'), flow('server', 'contract')],
};
const at = (nodes: readonly MapNode[], id: string) => nodes.find((node) => node.role.id === id)!;

test('layers stack downward, externals sit in their own column and supporting parts stay off the map', () => {
  for (const compact of [false, true]) {
    const nodes = layoutMap(DATA, compact);
    expect(nodes).toEqual(layoutMap(DATA, compact));
    expect(Object.fromEntries(nodes.map((node) => [node.role.id, node.kind]))).toEqual({ web: 'main', server: 'main', storage: 'main', docker: 'aside' });
    expect(supportingRoles(DATA).map((each) => each.id)).toEqual(['contract']);
    expect(at(nodes, 'web').width).toBe(CARD_SIZES[compact ? 'compact' : 'full'].main.width);
    const { bands, column } = mapFrame(DATA, nodes);
    expect(bands.map((band) => band.label)).toEqual(['a', 'b', 'c']);
    bands.slice(1).forEach((band, i) => expect(band.box.y).toBeGreaterThan(bands[i]!.box.y + bands[i]!.box.height));
    expect(column!.x).toBeGreaterThan(Math.max(...bands.map((band) => band.box.x + band.box.width)));
  }
  expect(mapEdges(DATA, layoutMap(DATA, false), null).map((edge) => edge.target)).toEqual(['server', 'docker', 'storage']);
});

// Bidirectional API <-> Worker, a sibling edge inside a tier, a tier that wraps, dashed edges skipping tiers, a cycle.
const STRESS: MapData = {
  tiers: [tier('a', 1), tier('b', 2), tier('c', 3), tier('d', 4)],
  roles: [
    role('web', 'a'), role('mobile', 'a'), role('cdn', 'a', { kind: 'external' }),
    role('api', 'b', { subModules: ['auth', 'ws', 'proxy', 'rpc'].map((name) => ({ name, fileCount: 2 })) }),
    role('worker', 'b'), role('gateway', 'b'), role('scheduler', 'b'), role('mailer', 'b'), role('billing', 'b'), role('idle', 'b'),
    role('engine', 'c'), role('runner', 'c'), role('docker', 'c', { kind: 'external' }), role('github', 'c', { kind: 'external' }),
    role('storage', 'd'), role('contract', 'd', { kind: 'shared' }), role('utils', 'd', { kind: 'shared' }),
  ],
  flows: [
    flow('web', 'api'), flow('mobile', 'api'), flow('web', 'cdn'), flow('api', 'worker'), flow('worker', 'api'), flow('gateway', 'api'),
    flow('scheduler', 'worker'), flow('mailer', 'billing'), flow('api', 'engine'), flow('worker', 'runner'), flow('engine', 'runner'),
    flow('runner', 'scheduler'), flow('engine', 'docker'), flow('runner', 'github'), flow('engine', 'storage'), flow('billing', 'storage'),
    { ...flow('web', 'storage'), runtime: true }, { ...flow('mobile', 'docker'), runtime: true, label: 'a very long label '.repeat(5) },
    flow('api', 'contract'), flow('web', 'contract'), flow('engine', 'utils'), flow('worker', 'utils'),
  ],
};

/** 24 parts in 4 tiers, each using both shared parts and two of the others: enough lines for the faster card placement. */
const DENSE: MapData = {
  tiers: STRESS.tiers,
  roles: [
    ...Array.from({ length: 24 }, (_, i) => role(`p${i}`, 'abcd'[Math.floor(i / 6)]!, i % 7 === 6 ? { kind: 'external' } : {})),
    role('contract', 'd', { kind: 'shared' }), role('utils', 'd', { kind: 'shared' }),
  ],
  flows: Array.from({ length: 24 }, (_, i) => [`p${(i + 5) % 24}`, `p${(i * 7 + 3) % 24}`, 'contract', 'utils'].filter((to) => to !== `p${i}`).map((to) => flow(`p${i}`, to))).flat(),
};

function collisions(nodes: readonly MapNode[], edges: readonly MapEdge[], frame: MapFrame): string[] {
  const found: string[] = [];
  const labels = edges.flatMap((edge) => (edge.labelBox ? [{ id: edge.id, box: edge.labelBox }] : []));
  const headings = headingBoxes(frame);
  nodes.forEach((a, i) => nodes.slice(i + 1).forEach((b) => { if (boxesOverlap(a, b)) found.push(`nodes ${a.role.id}/${b.role.id}`); }));
  headings.forEach((heading, i) => {
    for (const node of nodes) if (boxesOverlap(heading, node)) found.push(`heading ${i} on ${node.role.id}`);
    for (const edge of edges) if (lineCrosses(edge.points!, heading)) found.push(`line ${edge.id} through heading ${i}`);
  });
  for (const edge of edges) {
    for (const node of nodes) {
      if (node.role.id !== edge.source && node.role.id !== edge.target && lineCrosses(edge.points!, node)) found.push(`line ${edge.id} through ${node.role.id}`);
    }
  }
  labels.forEach((a, i) => {
    for (const node of nodes) if (boxesOverlap(a.box, node)) found.push(`label ${a.id} on ${node.role.id}`);
    for (const heading of headings) if (boxesOverlap(a.box, heading)) found.push(`label ${a.id} on a heading`);
    for (const b of labels.slice(i + 1)) if (boxesOverlap(a.box, b.box)) found.push(`labels ${a.id}/${b.id}`);
  });
  return found;
}

test.each([['small', DATA], ['stress', STRESS], ['dense', DENSE]] as const)('the %s map keeps layer order with no collisions for any selection, the same every time', async (_, data) => {
  for (const compact of [false, true]) {
    const layout = await layoutMapWithElk(data, compact);
    expect(layout).toEqual(await layoutMapWithElk(data, compact));
    const { bands, column, bounds } = layout.frame;
    for (const selected of [null, ...data.roles.map((each) => each.id)]) {
      const edges = routeEdges(mapEdges(data, layoutMap(data, compact), selected), layout);
      expect(collisions(layout.nodes, edges, layout.frame)).toEqual([]);
      for (const edge of edges) {
        expect(edge.points!.length).toBeGreaterThan(1);
        expect(Boolean(edge.labelBox)).toBe(edge.label !== '');
        expect(edge.labelBox?.width ?? 0).toBeLessThanOrEqual(LABEL_MAX_W);
      }
    }
    // Every card sits inside its own layer or the external column, and the bands never touch.
    const inside = (node: MapNode, box: { x: number; y: number; width: number; height: number }) =>
      node.x >= box.x && node.y >= box.y && node.x + node.width <= box.x + box.width && node.y + node.height <= box.y + box.height;
    for (const node of layout.nodes) {
      expect(inside(node, node.kind === 'aside' ? column! : bands.find((band) => band.id === node.role.tierId)!.box)).toBe(true);
    }
    bands.slice(1).forEach((band, i) => expect(band.box.y).toBeGreaterThan(bands[i]!.box.y + bands[i]!.box.height));
    for (const box of [...bands.flatMap((band) => [band.box, band.header]), column!]) {
      expect(box.x >= bounds!.x && box.y >= bounds!.y && box.x + box.width <= bounds!.x + bounds!.width && box.y + box.height <= bounds!.y + bounds!.height).toBe(true);
    }
  }
});

test('parts of one layer sit side by side, the hub in the middle, joined by straight lines', async () => {
  const data: MapData = {
    tiers: [tier('a', 1)],
    roles: [role('server', 'a'), role('signin', 'a'), role('previews', 'a')],
    flows: [{ ...flow('server', 'signin'), label: 'Checks you' }, { ...flow('server', 'previews'), label: 'Starts' }],
  };
  const layout = await layoutMapWithElk(data, false);
  expect(new Set(layout.nodes.map((node) => node.y)).size).toBe(1);
  expect([...layout.nodes].sort((a, b) => a.x - b.x).map((node) => node.role.id)).toEqual(['signin', 'server', 'previews']);
  for (const edge of routeEdges(mapEdges(data, layout.nodes, null), layout)) {
    expect(edge.points).toHaveLength(2);
    expect(edge.points![0]!.y).toBe(edge.points![1]!.y);
    expect(edge.labelBox).toBeDefined();
  }
});

test('a route keeps its exact ends, rounds corners by 12 and clamps to half of a short stretch', () => {
  expect(roundedOrthogonalPath([{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 10, y: 100 }, { x: 10, y: 200 }]))
    .toBe('M 0 0 L 0 95 Q 0 100 5 100 L 5 100 Q 10 100 10 105 L 10 200');
  expect(roundedOrthogonalPath([{ x: 0, y: 0 }, { x: 0, y: 100 }, { x: 100, y: 100 }])).toBe('M 0 0 L 0 88 Q 0 100 12 100 L 100 100');
});

test('selecting a part lights its lines and dims the rest; a supporting part leaves them alone', () => {
  const nodes = layoutMap(DATA, false);
  const edges = mapEdges(DATA, nodes, 'web');
  expect(edges.filter((edge) => edge.on).map((edge) => edge.target)).toEqual(['server']);
  expect(edges.every((edge) => edge.dimmed === !edge.on)).toBe(true);
  for (const selected of [null, 'contract']) expect(mapEdges(DATA, nodes, selected).some((edge) => edge.on || edge.dimmed)).toBe(false);
});
