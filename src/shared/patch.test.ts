import * as assert from 'node:assert';
import { applyPatch, diff } from './patch';

suite('A screen is sent only what changed', () => {
  test('one field of one item in a list: that field alone, and the rest of the list kept as it was', () => {
    const before = { slices: [{ id: 'a', state: 'building', title: 'Keypad' }, { id: 'b', state: 'planned', title: 'Display' }], count: 2 };
    const after = { slices: [{ id: 'a', state: 'done', title: 'Keypad' }, { id: 'b', state: 'planned', title: 'Display' }], count: 2 };
    const ops = diff(before, after);
    assert.deepEqual(ops, [{ path: ['slices', 0, 'state'], value: 'done' }]);
    const patched = applyPatch(before, ops);
    assert.deepEqual(patched, after);
    assert.strictEqual(patched.slices[1], before.slices[1], 'an item that did not change is the same object');
    assert.notStrictEqual(patched.slices[0], before.slices[0]);
  });

  test('a list whose items came, went or moved is sent whole', () => {
    const before = { list: [{ id: 'a' }, { id: 'b' }] };
    assert.deepEqual(diff(before, { list: [{ id: 'b' }, { id: 'a' }] }), [{ path: ['list'], value: [{ id: 'b' }, { id: 'a' }] }]);
    assert.deepEqual(diff(before, { list: [{ id: 'a' }] }), [{ path: ['list'], value: [{ id: 'a' }] }]);
  });

  test('a key that is gone is removed; the same value is no change at all', () => {
    const before = { a: 1, b: { c: [1, 2] } };
    assert.deepEqual(diff(before, { b: { c: [1, 2] } }), [{ path: ['a'], remove: true }]);
    assert.deepEqual(applyPatch(before, diff(before, { b: { c: [1, 2] } })), { b: { c: [1, 2] } });
    assert.deepEqual(diff(before, JSON.parse(JSON.stringify(before))), []);
  });

  test('anything to anything: the patch always gives the new value', () => {
    const values: unknown[] = [null, 0, 'x', [], [1], { a: [{ id: 1, v: 'x' }] }, { a: [{ id: 1, v: 'y' }], b: null }, { a: 'flat' }];
    for (const before of values) {
      for (const after of values) {
        assert.deepEqual(applyPatch(before, diff(before, after)), after, `${JSON.stringify(before)} → ${JSON.stringify(after)}`);
      }
    }
  });
});
