// An agent job on the worker: fetches its files, runs the AI tool in its run's warm folder, and when the main computer
// says the turn is over, commits what was left and sends the new commits back as a bundle before saying it is done. A
// job stops with its own cancel or with its connection, sending nothing.
import { WORKER_AGENT_FILES, workerAgentInput, type ServerFrame, type WorkerAgentInput } from '@relay-v3/contract';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkpointWorkspace } from '../execution/setup-runner';
import { unpackFiles } from '../execution/staged-files';
import { createBundle, JOB_REF } from '../git/bundle';
import { revParse, runGit } from '../git/git';
import type { AgentTurn, createWorkerAgents } from './agent';
import { captureOnWorker } from './capture';
import { jobFiles, type JobFilesOptions } from './job-files';
import type { WorkerJobs } from './jobs';
import type { WorkerSession } from './link';

type Start = Extract<ServerFrame, { type: 'job.start' }>;

/** How often a job says it is alive before its AI tool starts: setting up and waiting for the folder print nothing. */
const SIGN_OF_LIFE_MS = 5_000;

interface Running {
  readonly turn: AgentTurn;
  readonly cancel: AbortController;
  readonly finish: AbortController;
  /** Set while the AI tool runs: takes a capture it asked for. */
  capture?: ((frame: Extract<ServerFrame, { type: 'job.capture' }>) => void) | undefined;
}

interface AgentJobsOptions extends JobFilesOptions {
  readonly home: string;
  readonly jobs: WorkerJobs;
  readonly agents: Pick<ReturnType<typeof createWorkerAgents>, 'turn'>;
  /** Where a failure that does not end the job is noted. */
  readonly report?: (message: string, error: unknown) => void;
}

/** Commits what the turn left, as the main computer would, and answers where the checkout now stands. */
export async function commitLeft(dir: string, message: string): Promise<string> {
  if ((await runGit(dir, ['status', '--porcelain'])).trim() !== '') {
    await runGit(dir, ['add', '-A']);
    await runGit(dir, ['commit', '--quiet', '--no-verify', '-m', message]);
  }
  return revParse(dir, 'HEAD');
}

export function createAgentJobs({ home, jobs, agents, report = console.error, ...transfer }: AgentJobsOptions) {
  const running = new Map<string, Running>();
  const ends = new Set<Promise<void>>();

  /** Runs the job's turn and answers the commit it ended on. */
  const execute = async (start: Start, job: Running, session: WorkerSession, signal: AbortSignal): Promise<string> => {
    const { jobId, runId, inputCommit } = start;
    const { turn, finish } = job;
    const files = jobFiles(transfer, jobId, signal);
    const incoming = join(home, 'jobs', 'incoming', jobId);
    const fetched = async (name: string): Promise<string> => {
      await files.download(name, join(incoming, name));
      return join(incoming, name);
    };
    const alive = setInterval(() => session.send({ type: 'job.output', jobId, stream: 'stderr', chunk: 'Setting up\n' }), SIGN_OF_LIFE_MS);
    await mkdir(incoming, { recursive: true, mode: 0o700 });
    try {
      const input: WorkerAgentInput = workerAgentInput.parse(JSON.parse(await readFile(await fetched(WORKER_AGENT_FILES.input), 'utf8')));
      const bundle = await fetched(WORKER_AGENT_FILES.bundle);
      const stagedFilesDir = join(incoming, 'staged');
      await unpackFiles(await fetched(WORKER_AGENT_FILES.staged), input.staged, stagedFilesDir, signal);
      return await jobs.run(
        { jobId, runId, inputCommit, setup: input.setup, projectId: input.projectId, bundle: { file: bundle }, stagedFilesDir },
        { signal },
        async ({ dir, env, stampFile }, stopped) => {
          const inputs = join(dir, '..', 'inputs');
          await rm(inputs, { recursive: true, force: true });
          await mkdir(inputs, { mode: 0o700 });
          for (const name of input.inputs) await files.download(name, join(inputs, name));
          if (input.commit) {
            await runGit(dir, ['config', 'user.name', input.commit.name], stopped);
            await runGit(dir, ['config', 'user.email', input.commit.email], stopped);
            // This machine's own git settings must not leave a file out of the commit, or make it fail.
            await runGit(dir, ['config', 'core.excludesFile', ''], stopped);
            await runGit(dir, ['config', 'commit.gpgsign', 'false'], stopped);
            await writeFile(join(dir, '.git', 'info', 'exclude'), input.commit.exclude);
          }
          clearInterval(alive);
          const ending = AbortSignal.any([stopped, finish.signal]);
          const turnOver = new AbortController();
          const shooting = new Set<Promise<void>>();
          job.capture = ({ captureId, request }) => {
            const shot: Promise<void> = captureOnWorker({
              captureId, request, dir, scratch: incoming, files, signal: AbortSignal.any([ending, turnOver.signal]),
            })
              .catch((error: unknown) => report(`relay-worker: capture ${captureId} of job ${jobId} failed:`, error))
              .then(() => session.send({ type: 'job.captured', jobId, captureId }))
              .finally(() => shooting.delete(shot));
            shooting.add(shot);
          };
          const outcome = await turn.run(dir, ending, env).finally(async () => {
            job.capture = undefined;
            turnOver.abort();
            await Promise.all(shooting);
          });
          stopped.throwIfAborted();
          if (!finish.signal.aborted && outcome.status !== 'succeeded') throw new Error(outcome.error ?? 'The AI tool failed');
          if (!input.commit) return inputCommit;
          const tip = await commitLeft(dir, input.commit.message);
          if (tip === inputCommit) return tip;
          // The turn's own commit is not a change setup must answer to: the next job starting there skips it.
          await checkpointWorkspace(dir, stampFile);
          const file = join(incoming, WORKER_AGENT_FILES.result);
          await createBundle(dir, { file, ref: JOB_REF(jobId), tip, base: inputCommit }, stopped);
          await files.uploadFile(WORKER_AGENT_FILES.result, file);
          return tip;
        },
      );
    } finally {
      clearInterval(alive);
      await rm(incoming, { recursive: true, force: true });
    }
  };

  const run = async (start: Start, job: Running, session: WorkerSession): Promise<void> => {
    const { jobId, inputCommit } = start;
    const signal = AbortSignal.any([session.signal, job.cancel.signal]);
    const done = { type: 'job.done', jobId, inputCommit, exitCode: null } as const;
    try {
      session.send({ ...done, status: 'succeeded', resultCommit: await execute(start, job, session, signal) });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      session.send({ ...done, status: signal.aborted ? 'cancelled' : 'failed', resultCommit: null, error: why.slice(-2000) || 'Unknown error' });
    } finally {
      running.delete(jobId);
    }
  };

  return {
    /** Takes an agent job's frames; false for any other frame. */
    handle(frame: ServerFrame, session: WorkerSession): boolean {
      if (frame.type === 'job.start') {
        if (frame.work.kind !== 'agent') return false;
        if (running.has(frame.jobId)) return true;
        const turn = agents.turn({ jobId: frame.jobId, runner: frame.work.runner, send: (said) => session.send(said) });
        const job: Running = { turn, cancel: new AbortController(), finish: new AbortController() };
        running.set(frame.jobId, job);
        const end = run(frame, job, session).finally(() => ends.delete(end));
        ends.add(end);
        return true;
      }
      const job = 'jobId' in frame ? running.get(frame.jobId) : undefined;
      if (!job) return false;
      if (frame.type === 'job.cancel') job.cancel.abort();
      else if (frame.type === 'job.finish') job.finish.abort();
      else if (frame.type === 'job.input' || frame.type === 'job.tool.result') job.turn.receive(frame);
      else if (frame.type === 'job.capture') job.capture?.(frame);
      return true;
    },
    /** Resolves once every job has ended, its processes gone; their connection must have ended first. */
    settled: async (): Promise<void> => void (await Promise.all(ends)),
  };
}
