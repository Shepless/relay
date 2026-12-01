import * as assert from 'node:assert/strict';
import { tasksDone } from './tasks';

suite('A slice\'s tasks, ticked by one rule', () => {
  const plan = [
    { text: 'Add the store', checked: false },
    { text: 'Add the screen', checked: true },
    { text: 'Write the tests', checked: false },
  ];
  const done = (input: Parameters<typeof tasksDone>[1]) => tasksDone(plan, input).map((task) => task.done);

  test('while it is built: a task ticked in the plan, or by its builder as it went (task_done, by its number)', () => {
    assert.deepEqual(done({ ticked: [], merged: false }), [false, true, false]);
    assert.deepEqual(done({ ticked: [3], merged: false }), [false, true, true]);
    assert.deepEqual(done({ ticked: new Set([1, 9]), merged: false }), [true, true, false], 'a number past the list ticks nothing');
  });

  test('once it is merged, every task is done, whether or not its builder ticked it', () => {
    assert.deepEqual(done({ ticked: [], merged: true }), [true, true, true]);
    assert.deepEqual(tasksDone(plan, { ticked: [], merged: true }).map((task) => task.text), ['Add the store', 'Add the screen', 'Write the tests'], 'its words as the plan has them');
  });
});
