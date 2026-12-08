import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';

// Tests always run as `test`: a host or container that exports NODE_ENV=production would otherwise resolve React and
// Node built-ins for production under jsdom (no `act`, empty `node:path`), failing every web test.
process.env.NODE_ENV = 'test';

function positiveInt(value: string | undefined): number | null {
  const text = (value ?? '').trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 ? n : null;
}

// Honor RELAY_CPU_BUDGET / VITEST_MAX_WORKERS even when `vitest` runs directly outside `scripts/check.mjs`.
function defaultMaxWorkers(): number {
  const usable = Math.max(1, availableParallelism());
  const fallback = Math.min(usable, 8, Math.max(2, Math.floor(usable / 4)));
  const budget = positiveInt(process.env.RELAY_CPU_BUDGET) ?? fallback;
  return Math.min(positiveInt(process.env.VITEST_MAX_WORKERS) ?? budget, budget);
}

// One runner for all five packages. Tests run in Node; fake timers come from `vi.useFakeTimers()`.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}'],
    environment: 'node',
    minWorkers: 1,
    maxWorkers: defaultMaxWorkers(),
  },
});
