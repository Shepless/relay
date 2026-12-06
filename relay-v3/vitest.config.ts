import { defineConfig } from 'vitest/config';

// One runner for all five packages. Tests run in Node; fake timers come from `vi.useFakeTimers()`.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
