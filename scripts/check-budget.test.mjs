// node --test relay-v3/scripts/: `npm run check` keeps to a bounded CPU budget and never overruns it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBudget, nodeTestConcurrency, slotPool } from './check-budget.mjs';

test('the budget defaults to a quarter of the cores between 2 and 8 (never exceeding cores) with at most 4 Vitest workers, and the env overrides it', () => {
  assert.deepEqual(checkBudget({}, 20), { budget: 5, workers: 4 });
  assert.deepEqual(checkBudget({}, 4), { budget: 2, workers: 2 });
  assert.deepEqual(checkBudget({}, 2), { budget: 2, workers: 2 });
  assert.deepEqual(checkBudget({}, 1), { budget: 1, workers: 1 });
  assert.deepEqual(checkBudget({}, 128), { budget: 8, workers: 4 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '3' }, 20), { budget: 3, workers: 3 });
  assert.deepEqual(checkBudget({ VITEST_MAX_WORKERS: '2' }, 20), { budget: 5, workers: 2 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '3', VITEST_MAX_WORKERS: '12' }, 20), { budget: 3, workers: 3 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '8', VITEST_MAX_WORKERS: '6' }, 20), { budget: 8, workers: 6 });
  assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: '8' }, 20), { budget: 8, workers: 4 });
  for (const bad of ['0', '-2', 'many', '1.5', '']) assert.deepEqual(checkBudget({ RELAY_CPU_BUDGET: bad }, 20), { budget: 5, workers: 4 });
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

/** A task that records when it starts and ends only when `finish` is called, so ordering is tested without timers. */
function held(starts, name) {
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  return { run: () => (starts.push(name), done), finish };
}

test('a front task starts ahead of everyone waiting but behind running ones, and equal priority stays first-come-first-served', async () => {
  const pool = slotPool(2);
  const starts = [];
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => held(starts, name));
  const all = [pool.run(2, a.run), pool.run(1, b.run), pool.run(1, c.run), pool.run(1, d.run, { front: true })];
  await new Promise(setImmediate);
  assert.deepEqual(starts, ['a']);

  a.finish();
  await new Promise(setImmediate);
  assert.deepEqual(starts, ['a', 'd', 'b']);
  for (const task of [b, c, d]) task.finish();
  await Promise.all(all);
  assert.deepEqual(starts, ['a', 'd', 'b', 'c']);
});

test('a task queued by the end of another (build then test) goes ahead of the gates waiting, within the capacity', async () => {
  const pool = slotPool(3);
  const starts = [];
  const [build, hold, gate, test] = ['build', 'hold', 'gate', 'test'].map((name) => held(starts, name));
  // `build` and `hold` run; `gate` (2 slots) waits for them; `test` (2 slots) is queued only when `build` ends.
  const all = [
    pool.run(1, build.run).then(() => pool.run(2, test.run, { front: true })),
    pool.run(1, hold.run),
    pool.run(2, gate.run),
  ];
  await new Promise(setImmediate);
  assert.deepEqual(starts, ['build', 'hold']);

  build.finish();
  await new Promise(setImmediate);
  assert.deepEqual(starts, ['build', 'hold', 'test']);
  hold.finish();
  test.finish();
  await new Promise(setImmediate);
  assert.deepEqual(starts, ['build', 'hold', 'test', 'gate']);
  gate.finish();
  await Promise.all(all);
});

test('a scoped check run through the slot pool never holds more than the budget, its Vitest run taking every slot', async () => {
  const { checkPhases, runPhases } = await import('./check-run.mjs');
  const { budget, workers } = checkBudget({ RELAY_CPU_BUDGET: '3' }, 20);
  const pool = slotPool(budget);
  // engine builds its bundles too, so the fast phase holds more weight-1 gates than the budget has slots.
  const phases = checkPhases([`--scope=${JSON.stringify({ packages: ['engine', 'server'], guards: [] })}`], workers, Math.floor(budget / 2));
  let busy = 0;
  let peak = 0;
  const report = await runPhases(phases, ({ script, weight }) => pool.run(weight, async () => {
    busy += Math.min(weight, budget);
    peak = Math.max(peak, busy);
    await new Promise(setImmediate);
    busy -= Math.min(weight, budget);
    return { script, ok: true };
  }));
  assert.equal(peak, budget);
  assert.deepEqual(report.results.map((result) => result.script), phases.flat().map((gate) => gate.script));
  // the pooled run, then the latency benchmark on its own
  assert.equal(report.results.filter((result) => result.script === 'test').length, 2);
});
