import * as assert from 'node:assert/strict';
import { fitTo, layoutGraph, READABLE } from './layout';

const eight = () => {
  const ids = ['lead', 'a', 'b', 'c', 'd', 'e', 'f', 'g'];
  return layoutGraph({ nodes: ids.map((id) => ({ id, data: id })), edges: ids.slice(1).map((to) => ({ from: 'lead', to, kind: 'then' })) }, { direction: 'TB', width: 220, height: 78 });
};

suite('Fitting a graph to its canvas', () => {
  test('the opening scale has a floor and a large graph opens whole on its root', () => {
    const placed = eight();
    for (const [width, height] of [[390, 700], [820, 900], [1440, 900]]) {
      const look = fitTo(placed, { width, height }, 16, READABLE);
      assert.ok(look.k >= READABLE, `scale ${look.k} at ${width}`);
      const root = placed.nodes[0];
      assert.ok(root.x * look.k + look.x >= 0 && (root.x + root.width) * look.k + look.x <= width, 'root inside across');
      assert.ok(root.y * look.k + look.y >= 0 && (root.y + root.height) * look.k + look.y <= height, 'root inside down');
    }
  });
  test('a small graph is centred and not enlarged', () => {
    assert.deepEqual(fitTo({ width: 200, height: 100, nodes: [{ x: 0, y: 0, width: 200, height: 100 }] }, { width: 1000, height: 600 }, 16, READABLE), { k: 1, x: 400, y: 250 });
  });
});
