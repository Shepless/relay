// A check job on the worker: the shared check core, given this machine's own processors. The job already holds the slot
// the main computer granted, so none is claimed here; nothing is recorded, the results go back as they are.
import type { ProjectCheck } from '@relay-v3/contract';
import { runChecks, type RanCheck } from '../execution/check-execution';
import type { Leased } from '../pipeline/containment';
import type { JobBoxes } from './boxes';
import { wholeMachineBudget } from './budget';
import type { Supervise } from './supervision';

export interface WorkerCheckRun {
  readonly checks: readonly ProjectCheck[];
  /** The run's checkout and log folder (`workspace`). */
  readonly dir: string;
  readonly logDir: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly idleTimeoutMs?: number | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly onOutput?: (chunk: string) => void;
  /** Whether separate folders may run side by side (the project's setting). */
  readonly parallel: boolean;
  readonly cpuCores?: number;
  readonly supervise?: Supervise | undefined;
  /** The project's prepared tools, from `workspace`. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** The safety boxes of a job that asked for one: its checks run in the command box. */
  readonly boxes?: JobBoxes | undefined;
}

export interface WorkerCheckResult {
  /** In the order of `checks`, each with its capped output, counts and timings. */
  readonly ran: RanCheck[];
  /** A folder failed only because another ran beside it: the main computer keeps count. */
  readonly collided: boolean;
}

export async function runWorkerChecks(run: WorkerCheckRun): Promise<WorkerCheckResult> {
  const { checks, dir, logDir, timeoutMs, signal, idleTimeoutMs, changedFiles, onOutput, parallel, cpuCores, supervise, env, boxes } = run;
  let collided = false;
  // shared out between side-by-side folders
  const budget = wholeMachineBudget(cpuCores);
  const wholeMachine: Leased = (work) => work({ leaseId: null, budget, waitMs: 0 });
  const ran = await runChecks({
    checks, rootDir: dir, logDir, timeoutMs, signal, idleTimeoutMs, changedFiles, env, lease: wholeMachine,
    ...(boxes?.command ? { box: boxes.command } : {}),
    ...(onOutput ? { onOutput } : {}),
    ...(supervise ? { onLaunch: (pid: number | undefined) => supervise(pid, dir) } : {}),
    ...(parallel ? { parallel: () => ({ onCollision: () => { collided = true; } }) } : {}),
  });
  return { ran, collided };
}
