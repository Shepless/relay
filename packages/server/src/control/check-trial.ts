// The one try each suggested check gets while a project is being added, so one that already fails today is said so before
// it blocks every slice. It runs the repository's own scripts in place, so only the owner asking for it starts it.
import { concurrencyHints, type CheckTrial, type ProjectCheck } from '@relay-v3/contract';
import { join } from 'node:path';
import { productEnv } from '../previews/local-process';
import { findBinaryOnPath, sanitizeEnv } from '../providers/launch';
import { commandSpawner, type SpawnedCommand } from '../updater/commands';
import type { ResourceBudget } from './governor';

interface TrialOptions {
  /** What the test slot the trial runs on may use. */
  readonly budget?: ResourceBudget | undefined;
  readonly perCheckMs?: number;
  readonly totalMs?: number;
}

/** The check never got to judge the code: the shell found no such command, or a tool or package is not installed. */
const COULD_NOT_RUN = /command not found|: not found|Cannot find (?:module|package) '[^./]|No module named/;

/** `sh -c`, held to the budget's CPUs and priority by whichever of `taskset` (Linux only) and `nice` this host has. */
function shellWithin(budget: ResourceBudget | undefined): readonly [string, ...string[]] {
  const shell = ['sh', '-c'] as const;
  if (budget === undefined || process.env['RELAY_CONTAINMENT'] === 'off') return shell;
  const path = process.env['PATH'] ?? '';
  const nice = findBinaryOnPath('nice', path);
  const taskset = process.platform === 'linux' && budget.cpuSet !== undefined ? findBinaryOnPath('taskset', path) : null;
  const [program, ...args] = [
    ...(taskset === null || budget.cpuSet === undefined ? [] : [taskset, '-c', budget.cpuSet]),
    ...(nice === null ? [] : [nice, '-n', String(budget.nice)]),
    ...shell,
  ];
  return [program ?? 'sh', ...args];
}

function outcomeOf({ code, output, timedOut }: Awaited<SpawnedCommand['done']>): CheckTrial['outcome'] {
  if (timedOut) return 'timed_out';
  if (code === 0) return 'passed';
  return code === 126 || code === 127 || COULD_NOT_RUN.test(output) ? 'did_not_run' : 'failed';
}

/**
 * Runs `checks` one after another in their folders under `top`, each in its own process group and within both time limits.
 * Their output is dropped: it may hold anything the scripts print.
 */
export async function trialChecks(top: string, checks: readonly ProjectCheck[], options: TrialOptions = {}): Promise<CheckTrial[]> {
  const { budget, perCheckMs = 120_000, totalMs = 300_000 } = options;
  const env = sanitizeEnv(productEnv(), { CI: '1' });
  const spawn = commandSpawner({ ...env, ...(budget === undefined ? {} : concurrencyHints(budget.cpuCores, budget.memoryMb, env)) });
  const [program, ...args] = shellWithin(budget);
  const deadline = Date.now() + totalMs;
  const trials: CheckTrial[] = [];
  for (const { cwd, command } of checks) {
    const timeoutMs = Math.min(perCheckMs, deadline - Date.now());
    if (timeoutMs <= 0) {
      trials.push({ cwd, command, outcome: 'timed_out' });
      continue;
    }
    const ended = await spawn(program, [...args, command], { cwd: join(top, cwd), timeoutMs }).done;
    trials.push({ cwd, command, outcome: outcomeOf(ended) });
  }
  return trials;
}
