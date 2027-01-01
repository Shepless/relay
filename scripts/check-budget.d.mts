// Types for check-budget.mjs, so vitest.config.ts can import the one budget rule under strict `tsc`.
export const BENCH_TESTS: string[];
export function checkBudget(env?: Record<string, string | undefined>, cores?: number): { budget: number; workers: number };
export function nodeTestConcurrency(env?: Record<string, string | undefined>, cores?: number): number;
export function slotPool(capacity: number): { run<T>(weight: number, task: () => T | Promise<T>, options?: { front?: boolean }): Promise<T> };
