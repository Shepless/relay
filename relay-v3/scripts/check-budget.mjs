// The CPU budget `npm run check` keeps to, so several worktrees running it at once never saturate the host.
// RELAY_CPU_BUDGET caps the cores one check may use (gates at once, and Vitest workers); VITEST_MAX_WORKERS
// overrides the Vitest share alone. With neither, a check takes a quarter of the host's cores, between 2 and 8
// (and never more than the host's available cores).
import { availableParallelism } from 'node:os';

const MIN_DEFAULT = 2;
const MAX_DEFAULT = 8;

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
  const workers = Math.min(positiveInt(env.VITEST_MAX_WORKERS) ?? budget, budget);
  return { budget, workers };
}

/**
 * A first-come-first-served pool of `capacity` slots: `run(weight, task)` waits until `weight` slots are free
 * (and every earlier caller has started), so a heavy task is never starved and never shares the cores it needs.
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
    run(weight, task) {
      const need = Math.min(Math.max(1, weight), limit);
      return new Promise((resolve, reject) => {
        waiting.push({
          weight: need,
          start: () => Promise.resolve().then(task).then(resolve, reject).finally(() => { free += need; drain(); }),
        });
        drain();
      });
    },
  };
}
