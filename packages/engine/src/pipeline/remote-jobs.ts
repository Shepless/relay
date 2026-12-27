// The engine's side of remote jobs: a job is started over IPC on the worker its lease is on, and lives until the worker
// says it is done, its signal aborts or its connection goes. The server passes each frame on, and serves the job's files
// from `jobsDir/<job id>`, which this side fills and clears.
import { engineToServer, type EngineToServer, type JobId, type ServerJobFrame, type ServerToEngine, type WorkerFrame } from '@relay-v3/contract';
import type { WorkerJobLink } from '../acp/remote-process';

type JobMessage = Extract<ServerToEngine, { type: 'worker.job' }>;

/** A job that brought no result; whatever it was for can still run elsewhere. */
export class RemoteJobError extends Error {
  /** `lost`: its worker went away, as opposed to one that cannot do the job. */
  constructor(message: string, readonly lost: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RemoteJobError';
  }
}

interface RemoteJob {
  readonly leaseId: string;
  readonly start: Extract<ServerJobFrame, { type: 'job.start' }>;
  readonly signal: AbortSignal;
  readonly onOutput?: ((chunk: string) => void) | undefined;
}

interface RemoteJobsOptions {
  readonly repoDir: string;
  readonly jobsDir: string;
  readonly send: (message: EngineToServer) => void;
  /** Whether this project's work may only run on workers. */
  readonly workersOnly: () => Promise<boolean>;
}

type Done = Extract<WorkerFrame, { type: 'job.done' }>;

/** The link to one agent job's worker, and how that job ends. */
export interface AgentLink extends WorkerJobLink {
  /** The job's last frame; rejects with a lost `RemoteJobError` when the worker goes first. */
  readonly done: Promise<Done>;
  /** Forgets the job, stopping it if it has not ended. */
  close(): void;
}

export type RemoteJobs = ReturnType<typeof createRemoteJobs>;

export function createRemoteJobs({ repoDir, jobsDir, send, workersOnly }: RemoteJobsOptions) {
  const running = new Map<string, (frame: JobMessage['frame']) => void>();
  return {
    repoDir,
    jobsDir,
    workersOnly,
    /** A link for one agent job on `leaseId`, which the session's runner process starts; `onOutput` hears that it is alive. */
    open(leaseId: string, jobId: JobId, onOutput: () => void): AgentLink {
      const lost = new AbortController();
      let listener: ((frame: WorkerFrame) => void) | undefined;
      const tell = (frame: ServerJobFrame): void => send(engineToServer.parse({ type: 'worker.job', leaseId, frame }));
      const done = new Promise<Done>((resolve, reject) => {
        running.set(jobId, (frame) => {
          if (frame === null) {
            running.delete(jobId);
            lost.abort();
            reject(new RemoteJobError('The worker disconnected', true));
            return;
          }
          if (frame.type === 'job.output') onOutput();
          if (frame.type === 'job.done') running.delete(jobId);
          listener?.(frame);
          if (frame.type === 'job.done') resolve(frame);
        });
      });
      done.catch(() => undefined); // heard only by a turn that gets as far as asking for its work
      return {
        lost: lost.signal,
        done,
        send: (frame) => tell(frame as ServerJobFrame),
        listen: (heard) => {
          listener = heard;
          return () => { listener = undefined; };
        },
        close: () => {
          if (running.delete(jobId)) tell({ type: 'job.cancel', jobId });
        },
      };
    },
    /** Resolves once the worker has done the job and sent its files; rejects with a `RemoteJobError`, or the signal's reason. */
    run({ leaseId, start, signal, onOutput }: RemoteJob): Promise<void> {
      const { jobId, inputCommit } = start;
      // checked here: the server only logs a message it refuses, and the job would wait for ever
      const tell = (frame: ServerJobFrame): void => send(engineToServer.parse({ type: 'worker.job', leaseId, frame }));
      return new Promise<void>((resolve, reject) => {
        signal.throwIfAborted();
        const settle = (error?: unknown): void => {
          running.delete(jobId);
          signal.removeEventListener('abort', stop);
          if (error === undefined) resolve();
          else reject(error);
        };
        const stop = (): void => {
          tell({ type: 'job.cancel', jobId: jobId as JobId });
          settle(signal.reason);
        };
        tell(start);
        signal.addEventListener('abort', stop, { once: true });
        running.set(jobId, (frame) => {
          if (frame === null) settle(new RemoteJobError('The worker disconnected', true));
          else if (frame.type === 'job.output') onOutput?.(frame.chunk);
          else if (frame.type === 'job.tool') return; // only an AI tool's job calls tools, and none is started here
          else if (frame.status === 'succeeded' && frame.inputCommit === inputCommit) settle();
          else settle(new RemoteJobError(`The worker could not do the job: ${frame.error ?? frame.status}`, false));
        });
      });
    },
    /** Takes what the server passes on; anything about a job that is over is dropped. */
    receive({ jobId, frame }: JobMessage): void {
      running.get(jobId)?.(frame);
    },
  };
}
