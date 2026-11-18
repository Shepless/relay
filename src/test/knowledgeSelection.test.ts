import * as assert from 'assert';

import { KnowledgeSelection, knowledgeLabel } from '../chat/KnowledgeSelection';

suite('KnowledgeSelection', () => {
  test('set replaces the pins, drops blanks and duplicates, and emits changed', () => {
    const pins = new KnowledgeSelection();
    let events = 0;
    pins.on('changed', () => events++);
    pins.set(['a', '', 'b', 'a']);
    assert.deepStrictEqual(pins.get(), ['a', 'b']);
    assert.strictEqual(events, 1);
    pins.set(['c']);
    assert.deepStrictEqual(pins.get(), ['c']);
    assert.ok(pins.has('c'));
    assert.ok(!pins.has('a'));
    assert.strictEqual(events, 2);
  });

  test('toggle pins and unpins, returning the new state', () => {
    const pins = new KnowledgeSelection();
    let events = 0;
    pins.on('changed', () => events++);
    assert.strictEqual(pins.toggle('a'), true);
    assert.ok(pins.has('a'));
    assert.strictEqual(pins.toggle('a'), false);
    assert.ok(!pins.has('a'));
    assert.strictEqual(events, 2);
  });

  test('clear emits only when something was pinned', () => {
    const pins = new KnowledgeSelection();
    let events = 0;
    pins.on('changed', () => events++);
    pins.clear();
    assert.strictEqual(events, 0);
    pins.toggle('a');
    pins.clear();
    assert.deepStrictEqual(pins.get(), []);
    assert.strictEqual(events, 2);
  });

  test('get returns a copy', () => {
    const pins = new KnowledgeSelection();
    pins.set(['a']);
    pins.get().push('b');
    assert.deepStrictEqual(pins.get(), ['a']);
  });

  test('knowledgeLabel', () => {
    assert.strictEqual(knowledgeLabel([]), 'Knowledge');
    assert.strictEqual(knowledgeLabel(['a']), 'a');
    assert.strictEqual(knowledgeLabel(['a', 'b', 'c']), 'a +2');
  });
});
