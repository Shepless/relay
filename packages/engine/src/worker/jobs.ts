// The worker's jobs: one at a time in each run's folder, each stopped by its own cancel or by the end of the session.
// Stopping aborts the signal the shared setup and check runners hold, and they kill their whole process groups; a job's
// promise settles only once that is done.
import type { JobId, RunId } from '@relay-v3/contract';
import type { InstallOptions } from '../execution/workspace-setup';
import type { createWorkerBoxes } from './boxes';
import type { Supervise } from './supervision';
import { prepareRunWorkspace, type RunWorkspace, type WorkspaceInput } from './workspace';

interface JobOptions extends Pick<InstallOptions, 'onOutput' | 'timeoutMs'> {
  /** The connection the job came over: when it ends the job stops. */
  readonly signal: AbortSignal;
  /** Present when the job's input asked for the safety box: the project it belongs to. */
  readonly sandbox?: { readonly projectId: string | undefined };
}

export interface WorkerJobs {
  /**
   * Waits for the run's earlier jobs, sets its folder up and runs `execute` in it. A stopped job rejects with the abort's
   * reason if it had not reached `execute`, which must itself stop when its signal aborts.
   */
  run<T>(input: WorkspaceInput, options: JobOptions, execute: (workspace: RunWorkspace, signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Stops the job, queued or running; an unknown or finished one is ignored. */
  cancel(jobId: JobId): void;
  /** How many jobs are queued or running now. */
  active(): number;
}

export function createWorkerJobs(home: string, supervise?: Supervise, boxes?: Pick<ReturnType<typeof createWorkerBoxes>, 'boxesFor'>): WorkerJobs {
  const running = new Map<JobId, AbortController>();
  /** Each run's last queued job, settled or not. */
  const tails = new Map<RunId, Promise<unknown>>();

  return {
    run(input, { signal, sandbox, ...install }, execute) {
      const { jobId, runId } = input;
      if (running.has(jobId)) return Promise.reject(new Error(`Job ${jobId} is already running`));
      const own = new AbortController();
      running.set(jobId, own);
      const stopped = AbortSignal.any([signal, own.signal]);
      const done = (tails.get(runId) ?? Promise.resolve()).then(async () => {
        stopped.throwIfAborted();
        const workspace = await prepareRunWorkspace(home, input, { ...install, signal: stopped, onLaunch: supervise, ...(sandbox && boxes ? { boxesFor: boxes.boxesFor(sandbox.projectId) } : {}) });
        stopped.throwIfAborted();
        return execute({ ...workspace, supervise }, stopped);
      });
      const tail: Promise<void> = done.then(() => undefined, () => undefined).then(() => {
        running.delete(jobId);
        if (tails.get(runId) === tail) tails.delete(runId);
      });
      tails.set(runId, tail);
      return done;
    },
    cancel: (jobId) => running.get(jobId)?.abort(),
    active: () => running.size,
  };
}
