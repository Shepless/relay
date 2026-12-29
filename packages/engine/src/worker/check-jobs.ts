// The check jobs the server sends this worker: each fetches its files, runs in its run's warm folder, sends its report
// back as a file and only then says it is done. A job stops with its own cancel or with its connection.
import {
  WORKER_CHECK_FILES, workerCheckInput, type ServerFrame, type WorkerCheckInput, type WorkerCheckReport, type WorkerFrame,
} from '@relay-v3/contract';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { RanCheck } from '../execution/check-execution';
import { unpackFiles } from '../execution/staged-files';
import { runWorkerChecks } from './checks';
import { jobFiles, type JobFilesOptions } from './job-files';
import type { WorkerJobs } from './jobs';
import type { WorkerSession } from './link';

type Start = Extract<ServerFrame, { type: 'job.start' }>;
type CheckWork = Extract<Start['work'], { kind: 'check' }>;

/** A check's output goes back whole in its report; what is sent meanwhile only shows it is alive, so this often is enough. */
const SIGN_OF_LIFE_MS = 1_000;
const SIGN_OF_LIFE_CHARS = 1_000;

const reported = ({ check, result }: RanCheck): WorkerCheckReport['ran'][number] => {
  const { passed, classification, exitCode, signal, output, summary, counts, durationMs, telemetry } = result;
  return { check: { cwd: check.cwd, command: check.command }, result: { passed, classification, exitCode, signal, output, summary, counts, durationMs, ...(telemetry ? { telemetry } : {}) } };
};

export function createCheckJobs({ home, jobs, ...transfer }: JobFilesOptions & { readonly home: string; readonly jobs: WorkerJobs }) {
  const running = new Map<string, AbortController>();
  const ends = new Set<Promise<void>>();

  const execute = async (start: Start, work: CheckWork, session: WorkerSession, signal: AbortSignal): Promise<void> => {
    const { jobId, runId, inputCommit } = start;
    const files = jobFiles(transfer, jobId, signal);
    const incoming = join(home, 'jobs', 'incoming', jobId);
    let shownAt = -Infinity;
    const alive = (chunk: string): void => {
      const now = performance.now();
      if (chunk === '' || now - shownAt < SIGN_OF_LIFE_MS) return;
      shownAt = now;
      session.send({ type: 'job.output', jobId, stream: 'stdout', chunk: chunk.slice(0, SIGN_OF_LIFE_CHARS) });
    };
    const fetched = async (name: string): Promise<string> => {
      await files.download(name, join(incoming, name));
      return join(incoming, name);
    };
    await mkdir(incoming, { recursive: true, mode: 0o700 });
    try {
      const input: WorkerCheckInput = workerCheckInput.parse(JSON.parse(await readFile(await fetched(WORKER_CHECK_FILES.input), 'utf8')));
      const bundle = await fetched(WORKER_CHECK_FILES.bundle);
      const stagedFilesDir = join(incoming, 'staged');
      await unpackFiles(await fetched(WORKER_CHECK_FILES.staged), input.staged, stagedFilesDir, signal);
      const { ran, collided } = await jobs.run(
        { jobId, runId, inputCommit, recipe: input.recipe, projectId: input.projectId, bundle: { file: bundle }, stagedFilesDir },
        { signal, onOutput: () => alive('Setting up\n'), ...(input.sandbox ? { sandbox: { projectId: input.projectId } } : {}) },
        (workspace, stopped) => {
          if (workspace.boxes.skipped) session.send({ type: 'job.output', jobId, stream: 'stderr', chunk: `${workspace.boxes.skipped}\n` });
          return runWorkerChecks({
            ...workspace, checks: work.checks, timeoutMs: work.timeoutMs, signal: stopped, onOutput: alive,
            idleTimeoutMs: input.idleTimeoutMs, changedFiles: input.changedFiles, parallel: input.parallel,
          });
        },
      );
      signal.throwIfAborted(); // a stopped check still ends with a result, which is not one to report
      await files.upload(WORKER_CHECK_FILES.result, JSON.stringify({ ran: ran.map(reported), collided } satisfies WorkerCheckReport));
    } finally {
      await rm(incoming, { recursive: true, force: true });
    }
  };

  const run = async (start: Start, work: CheckWork, session: WorkerSession): Promise<void> => {
    const { jobId, inputCommit } = start;
    if (running.has(jobId)) return;
    const own = new AbortController();
    running.set(jobId, own);
    const signal = AbortSignal.any([session.signal, own.signal]);
    const done = (end: Pick<Extract<WorkerFrame, { type: 'job.done' }>, 'status' | 'error'>): void =>
      session.send({ type: 'job.done', jobId, inputCommit, resultCommit: null, exitCode: null, ...end });
    try {
      await execute(start, work, session, signal);
      done({ status: 'succeeded' });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      done({ status: signal.aborted ? 'cancelled' : 'failed', error: why.slice(-2000) || 'Unknown error' });
    } finally {
      running.delete(jobId);
    }
  };

  return {
    /** Takes a check job's frames; false for any other frame. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      if (frame.type === 'job.start' && frame.work.kind === 'check') {
        const end = run(frame, frame.work, session).finally(() => ends.delete(end));
        ends.add(end);
      } else if (frame.type === 'job.cancel') running.get(frame.jobId)?.abort();
      else return false;
      return true;
    },
    /** Resolves once every job has ended, its processes gone; their connection must have ended first. */
    settled: async (): Promise<void> => void (await Promise.all(ends)),
  };
}
