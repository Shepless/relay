import { expect, test } from 'vitest';
import { layoutStage, placePills, routeFlows, type BlueprintFlow } from './blueprint-layout';
import type { BlueprintRole } from './tone';

const role = (id: string, tierId: string): BlueprintRole => ({
  id, tierId, kind: 'internal', optional: false, name: id, summary: '', paths: [], owns: [], staysOutOf: [],
  flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', partId: id,
});
const flow = (fromRoleId: string, toRoleId: string): BlueprintFlow => ({ id: `${fromRoleId}->${toRoleId}`, fromRoleId, toRoleId, label: 'Submits orders', busy: false, confirmed: true });
const tier = (id: string, order: number) => ({ id, order, label: id, subtitle: '' });

function draw(roles: readonly BlueprintRole[], flows: readonly BlueprintFlow[]) {
  const layout = layoutStage([tier('top', 1), tier('low', 2)], roles, flows);
  const curves = routeFlows(flows, layout.roles, layout.bands);
  return { cards: layout.roles, curves, pills: placePills(curves, layout.roles) };
}

test('a link past the middle of three cards loops through the gap between bands, its label clear of every card', () => {
  const { cards, pills } = draw([role('a', 'top'), role('b', 'top'), role('c', 'top'), role('d', 'low')], [flow('a', 'c'), flow('a', 'b'), flow('c', 'd')]);
  expect(pills.map((pill) => pill.flow.id)).toContain('a->c');
  for (const { x, y, width } of pills) {
    const hit = cards.filter((card) => x - width / 2 < card.x + card.width && x + width / 2 > card.x && y - 12 < card.y + card.height && y + 12 > card.y);
    expect(hit).toEqual([]);
  }
});

test('with no gap to use, a link past another card is not drawn and a neighbour link keeps its line but no label', () => {
  const { curves, pills } = draw([role('a', 'top'), role('b', 'top'), role('c', 'top')], [flow('a', 'c'), flow('b', 'a')]);
  expect(curves.map((curve) => curve.flow.id)).toEqual(['b->a']);
  expect(pills).toEqual([]);
});
