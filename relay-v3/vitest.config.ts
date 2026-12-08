import { defineConfig } from 'vitest/config';

// Tests always run as `test`: a host or container that exports NODE_ENV=production would otherwise resolve React and
// Node built-ins for production under jsdom (no `act`, empty `node:path`), failing every web test.
process.env.NODE_ENV = 'test';

// One runner for all five packages. Tests run in Node; fake timers come from `vi.useFakeTimers()`.
export default defineConfig({
  esbuild: { jsx: 'automatic' },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}'],
    environment: 'node',
  },
});
