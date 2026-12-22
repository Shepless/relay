import { expect, test } from 'vitest';
import { COMPACT_H, layoutMap, mapEdges, type MapData, type MapNode } from './system-map-layout';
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
const overlaps = (a: MapNode, b: MapNode) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

test('tiers stack downward, externals sit aside and foundations form the footer, with no overlap in either mode', () => {
  for (const expanded of [false, true]) {
    const nodes = layoutMap(DATA, expanded);
    expect(nodes).toEqual(layoutMap(DATA, expanded));
    expect(Object.fromEntries(nodes.map((node) => [node.role.id, node.kind]))).toEqual({ web: 'main', server: 'main', docker: 'aside', storage: 'footer', contract: 'footer' });
    expect(at(nodes, 'docker').x).toBeGreaterThan(at(nodes, 'server').x + at(nodes, 'server').width);
    expect(at(nodes, 'storage').y).toBeGreaterThan(at(nodes, 'server').y + at(nodes, 'server').height);
    for (const a of nodes) for (const b of nodes) if (a !== b) expect(overlaps(a, b)).toBe(false);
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
