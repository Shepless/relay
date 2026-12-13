import { defineConfig } from 'vitest/config';
import { checkBudget } from './scripts/check-budget.mjs';

// Tests always run as `test`: a host or container that exports NODE_ENV=production would otherwise resolve React and
// Node built-ins for production under jsdom (no `act`, empty `node:path`), failing every web test. Relay's own build
// host exports it, so `npm run check` could not pass there without this line; it is not part of the CPU budget.
process.env.NODE_ENV = 'test';

// One runner for all five packages. Tests run in Node; fake timers come from `vi.useFakeTimers()`.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  define: { __RELAY_BUILD_VERSION__: JSON.stringify('0.0.0-test') },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}'],
    environment: 'node',
    minWorkers: 1,
    // Honors RELAY_CPU_BUDGET / VITEST_MAX_WORKERS even when `vitest` runs directly, outside `scripts/check.mjs`.
    maxWorkers: checkBudget().workers,
  },
});
