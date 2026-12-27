// What a job on the worker may use. No governor runs here: the job already holds the slot the main computer granted, so
// it gets the whole machine at normal priority.
import { availableParallelism, loadavg } from 'node:os';
import type { ResourceBudget } from '../pipeline/containment';

export function wholeMachineBudget(cpuCores = availableParallelism()): ResourceBudget {
  return { cpuCores, nice: 0, pressure: 'normal', hostLoad1m: loadavg()[0] ?? 0, hostCpuPercent: 0 };
}
