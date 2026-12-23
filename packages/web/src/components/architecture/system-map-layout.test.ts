import { expect, test } from 'vitest';
import { boxesOverlap, COMPACT_H, LABEL_MAX_W, layoutMap, layoutMapWithElk, mapEdges, type Box, type ElkMapLayout, type MapData, type MapNode, type Point } from './system-map-layout';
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

test('tiers stack downward, externals sit aside and foundations form the footer, with no overlap in either mode', () => {
  for (const expanded of [false, true]) {
    const nodes = layoutMap(DATA, expanded);
    expect(nodes).toEqual(layoutMap(DATA, expanded));
    expect(Object.fromEntries(nodes.map((node) => [node.role.id, node.kind]))).toEqual({ web: 'main', server: 'main', docker: 'aside', storage: 'footer', contract: 'footer' });
    expect(at(nodes, 'docker').x).toBeGreaterThan(at(nodes, 'server').x + at(nodes, 'server').width);
    expect(at(nodes, 'storage').y).toBeGreaterThan(at(nodes, 'server').y + at(nodes, 'server').height);
    for (const a of nodes) for (const b of nodes) if (a !== b) expect(boxesOverlap(a, b)).toBe(false);
  }
  expect(at(layoutMap(DATA, false), 'server').height).toBe(COMPACT_H);
  expect(at(layoutMap(DATA, true), 'server').height).toBe(136);
});

test('a shared part keeps one line, from the selected part when it uses it, labelled with its user count', () => {
  const nodes = layoutMap(DATA, true);
  const shared = (selected: string | null) => mapEdges(DATA, nodes, selected).filter((edge) => edge.target === 'contract');
  expect(shared(null).map((edge) => [edge.source, edge.label, edge.note])).toEqual([['server', 'Shared types', 'used by 2']]);
  expect(shared('web').map((edge) => [edge.source, edge.on])).toEqual([['web', true]]);
  expect(shared('contract').map((edge) => edge.source).sort()).toEqual(['server', 'web']);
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

/** Whether a horizontal or vertical stretch of a line passes through the inside of a box. */
const crosses = (a: Point, b: Point, box: Box) =>
  boxesOverlap({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) },
    { x: box.x + 0.5, y: box.y + 0.5, width: box.width - 1, height: box.height - 1 });

function collisions({ nodes, edges }: ElkMapLayout): string[] {
  const found: string[] = [];
  const labels = edges.flatMap((edge) => (edge.labelBox ? [{ id: edge.id, box: edge.labelBox }] : []));
  nodes.forEach((a, i) => nodes.slice(i + 1).forEach((b) => { if (boxesOverlap(a, b)) found.push(`nodes ${a.role.id}/${b.role.id}`); }));
  for (const edge of edges) {
    const others = nodes.filter((node) => node.role.id !== edge.source && node.role.id !== edge.target);
    edge.points!.slice(1).forEach((point, i) => {
      for (const node of others) if (crosses(edge.points![i]!, point, node)) found.push(`line ${edge.id} through ${node.role.id}`);
    });
  }
  labels.forEach((a, i) => {
    for (const node of nodes) if (boxesOverlap(a.box, node)) found.push(`label ${a.id} on ${node.role.id}`);
    for (const b of labels.slice(i + 1)) if (boxesOverlap(a.box, b.box)) found.push(`labels ${a.id}/${b.id}`);
  });
  return found;
}

test.each([['small', DATA], ['stress', STRESS]] as const)('the %s map lays out in tier order with no collisions, the same every time', async (_, data) => {
  for (const [expanded, selected] of [[false, null], [true, null], [true, 'contract']] as const) {
    const layout = await layoutMapWithElk(data, expanded, selected);
    expect(collisions(layout)).toEqual([]);
    expect(layout).toEqual(await layoutMapWithElk(data, expanded, selected));
    for (const edge of layout.edges) {
      expect(edge.points!.length).toBeGreaterThan(1);
      expect(Boolean(edge.labelBox)).toBe(edge.label !== '');
      expect(edge.labelBox?.width ?? 0).toBeLessThanOrEqual(LABEL_MAX_W);
    }
    const tops = data.tiers.map((each) => layout.nodes.filter((node) => node.role.tierId === each.id && node.kind === 'main').map((node) => node.y));
    tops.slice(1).forEach((ys, i) => { if (ys.length && tops[i]!.length) expect(Math.min(...ys)).toBeGreaterThan(Math.max(...tops[i]!)); });
    const lowest = Math.max(...layout.nodes.filter((node) => node.kind !== 'footer').map((node) => node.y));
    for (const node of layout.nodes) if (node.kind === 'footer') expect(node.y).toBeGreaterThan(lowest);
  }
});

test('selecting a part lights its lines and dims the rest', () => {
  const edges = mapEdges(DATA, layoutMap(DATA, true), 'web');
  expect(edges.filter((edge) => edge.on).map((edge) => edge.target).sort()).toEqual(['contract', 'server']);
  expect(edges.every((edge) => edge.dimmed === !edge.on)).toBe(true);
  expect(mapEdges(DATA, layoutMap(DATA, true), null).some((edge) => edge.on || edge.dimmed)).toBe(false);
});
