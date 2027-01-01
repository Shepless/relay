// The CPU budget one `npm run check` keeps to, so a single run no longer takes every core of the host.
// RELAY_CPU_BUDGET caps the cores one check may use (gates at once, and Vitest workers); VITEST_MAX_WORKERS
// overrides the Vitest share alone. With neither, a check takes a quarter of the host's cores, between 2 and 8
// (and never more than the host's available cores), and runs at most 4 Vitest workers: each is a heavy process,
// and more of them across parallel worktree checks spiked memory and queued the `test` leases.
// The budget is per run: nothing here coordinates separate processes, so enough worktrees checking at once can
// still oversubscribe the host (five or more at the default). Bounding parallel runs is the job of whoever starts
// them: in Relay, the server's LeaseArbiter `test` leases (M43), which also set RELAY_CPU_BUDGET for each run.
import { availableParallelism } from 'node:os';

/**
 * The event-loop latency benchmarks. Parallel test workers saturate the host and show up in their p99, so each runs alone:
 * one file at a time in a Vitest project of their own (vitest.config.ts), in the check's last phase (check-run.mjs).
 */
export const BENCH_TESTS = [
  'packages/server/src/control/m43-governor-bench.test.ts',
  'packages/engine/src/guardrails/performance.test.ts',
];

const MIN_DEFAULT = 2;
const MAX_DEFAULT = 8;
const MAX_DEFAULT_WORKERS = 4;

/** A whole number of at least 1 from an env value, or null when it is unset or not one. */
function positiveInt(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 ? n : null;
}

/** How many cores one check may use, and how many Vitest workers it runs (never more than its cores). */
export function checkBudget(env = process.env, cores = availableParallelism()) {
  const usable = Math.max(1, Math.floor(cores));
  const fallback = Math.min(usable, MAX_DEFAULT, Math.max(MIN_DEFAULT, Math.floor(usable / 4)));
  const budget = positiveInt(env.RELAY_CPU_BUDGET) ?? fallback;
  const workers = Math.min(positiveInt(env.VITEST_MAX_WORKERS) ?? Math.min(budget, MAX_DEFAULT_WORKERS), budget);
  return { budget, workers };
}

/**
 * How many test files one `node --test` gate runs at once (Node's own default is every core but one).
 * RELAY_NODE_TEST_CONCURRENCY sets it (`check.mjs` does, to the slots it gives the gate); otherwise the budget.
 */
export function nodeTestConcurrency(env = process.env, cores = availableParallelism()) {
  const { budget } = checkBudget(env, cores);
  return Math.min(positiveInt(env.RELAY_NODE_TEST_CONCURRENCY) ?? budget, budget);
}

/**
 * A first-come-first-served pool of `capacity` slots: `run(weight, task)` waits until `weight` slots are free
 * (and every earlier caller has started), so a heavy task is never starved and never shares the cores it needs.
 * `{ front: true }` puts the caller ahead of everyone still waiting (never ahead of a task already running), for work
 * that blocks the critical path: it still waits for its own `weight` slots, so the capacity is never exceeded.
 */
export function slotPool(capacity) {
  const limit = Math.max(1, Math.floor(capacity));
  let free = limit;
  const waiting = [];
  const drain = () => {
    while (waiting.length > 0 && waiting[0].weight <= free) {
      const next = waiting.shift();
      free -= next.weight;
      next.start();
    }
  };
  return {
    run(weight, task, { front = false } = {}) {
      const need = Math.min(Math.max(1, weight), limit);
      return new Promise((resolve, reject) => {
        const entry = {
          weight: need,
          start: () => Promise.resolve().then(task).then(resolve, reject).finally(() => { free += need; drain(); }),
        };
        if (front) waiting.unshift(entry);
        else waiting.push(entry);
        drain();
      });
    },
  };
}
