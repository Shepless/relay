import { configDefaults, defineConfig } from 'vitest/config';
import { BENCH_TESTS, checkBudget } from './scripts/check-budget.mjs';
import { SlowestFirstSequencer } from './scripts/vitest-sequencer.mjs';

// Tests always run as `test`: a host or container that exports NODE_ENV=production would otherwise resolve React and
// Node built-ins for production under jsdom (no `act`, empty `node:path`), failing every web test. Relay's own build
// host exports it, so `npm run check` could not pass there without this line; it is not part of the CPU budget.
process.env.NODE_ENV = 'test';

// One runner for all five packages. Tests run in Node; fake timers come from `vi.useFakeTimers()`.
export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    environment: 'node',
    // One directory of pre-migrated database templates per run, shared by every test worker.
    globalSetup: ['./scripts/vitest-db-template.mjs'],
    // Heavy Git and SQLite tests overrun Vitest's 5 s / 10 s defaults on macOS or a loaded host.
    testTimeout: 15_000,
    hookTimeout: 20_000,
    // Honors RELAY_CPU_BUDGET / VITEST_MAX_WORKERS even when `vitest` runs directly, outside `scripts/check.mjs`.
    maxWorkers: checkBudget().workers,
    // Heaviest files start first so worker cores finish together (see vitest-sequencer.mjs).
    sequence: { sequencer: SlowestFirstSequencer },
    // `bench` is a later group, so it starts only once every other test file has ended (see BENCH_TESTS).
    // One worker there, so the benchmarks never run beside each other.
    projects: [
      { extends: true, test: { name: 'unit', include: ['packages/*/src/**/*.test.{ts,tsx}', 'packages/*/tests/**/*.test.{ts,tsx}'], exclude: [...configDefaults.exclude, ...BENCH_TESTS] } },
      { extends: true, test: { name: 'bench', include: BENCH_TESTS, maxWorkers: 1, sequence: { groupOrder: 1 } } },
    ],
  },
});
