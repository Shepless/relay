// node --test relay-v3/scripts/: `npm run check` keeps to a bounded CPU budget and never overruns it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBudget, nodeTestConcurrency, slotPool } from './check-budget.mjs';

test('the budget defaults to a quarter of the cores between 2 and 8 (never exceeding cores), and the env overrides it', () => {
  assert.deepEqual(checkBudget({}, 20), { budget: 5, workers: 5 });
  assert.deepEqual(checkBudget({}, 4), { budget: 2, workers: 2 });
  assert.deepEqual(checkBudget({}, 2), { budget: 2, workers: 2 });
  assert.deepEqual(checkBudget({}, 1), { budget: 1, workers: 1 });
  assert.deepEqual(checkBudget({}, 128), { budget: 8, workers: 8 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '3' }, 20), { budget: 3, workers: 3 });
  assert.deepEqual(checkBudget({ VITEST_MAX_WORKERS: '2' }, 20), { budget: 5, workers: 2 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '3', VITEST_MAX_WORKERS: '12' }, 20), { budget: 3, workers: 3 });
  for (const bad of ['0', '-2', 'many', '1.5', '']) assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: bad }, 20), { budget: 5, workers: 5 });
});

test('node --test gates run as many files at once as the budget, or fewer when told, never more', () => {
  assert.equal(nodeTestConcurrency({}, 20), 5);
  assert.equal(nodeTestConcurrency({ RELAY_CPU_BUDGET: '3' }, 20), 3);
  assert.equal(nodeTestConcurrency({ RELAY_NODE_TEST_CONCURRENCY: '2' }, 20), 2);
  assert.equal(nodeTestConcurrency({ RELAY_CPU_BUDGET: '3', RELAY_NODE_TEST_CONCURRENCY: '12' }, 20), 3);
  assert.equal(nodeTestConcurrency({ RELAY_NODE_TEST_CONCURRENCY: 'many' }, 20), 5);
});

test('the slot pool never runs more than its capacity, and a heavy task waits for its share in turn', async () => {
  const pool = slotPool(3);
  let busy = 0;
  let peak = 0;
  const order = [];
  const task = (name, weight, ms) => pool.run(weight, async () => {
    busy += Math.min(weight, 3);
    peak = Math.max(peak, busy);
    order.push(name);
    await new Promise((resolve) => setTimeout(resolve, ms));
    busy -= Math.min(weight, 3);
    return name;
  });
  const results = await Promise.all([task('a', 1, 20), task('b', 1, 5), task('heavy', 9, 5), task('c', 1, 5)]);
  assert.deepEqual(results, ['a', 'b', 'heavy', 'c']);
  assert.equal(peak, 3);
  assert.deepEqual(order, ['a', 'b', 'heavy', 'c']);
  await assert.rejects(pool.run(1, () => { throw new Error('boom'); }), /boom/);
  assert.equal(await pool.run(3, () => 'freed'), 'freed');
});
