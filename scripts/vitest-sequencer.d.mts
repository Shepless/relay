// Types for vitest-sequencer.mjs, so vitest.config.ts can import the sequencer under strict `tsc`.
import type { TestSequencer } from 'vitest/node';
export function orderTestSpecs<T extends { moduleId: string }>(specs: T[], sizeOf?: (path: string) => number): T[];
export const SlowestFirstSequencer: new (...args: never[]) => TestSequencer;
