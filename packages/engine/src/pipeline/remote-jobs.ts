// The engine's side of remote jobs: a job is started over IPC on the worker its lease is on, and lives until the worker
// says it is done, its signal aborts or its connection goes. The server passes each frame on, and serves the job's files
// from `jobsDir/<job id>`, which this side fills and clears.
import { engineToServer, type EngineToServer, type JobId, type ServerJobFrame, type ServerToEngine, type WorkerCaptureRequest, type WorkerFrame } from '@relay-v3/contract';
import type { WorkerJobLink } from '../acp/remote-process';
import type { VisualQaRequest, VisualQaResult } from '../visual-qa/types';

/** Longer than the worker's own limit on a capture, so it only ends a wait nothing will answer. */
const CAPTURE_WAIT_MS = 6 * 60_000;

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
  /** The project these jobs are for, sent so a worker can name the tools it saves. */
  readonly projectId?: string | undefined;
  readonly send: (message: EngineToServer) => void;
  /** Whether a job on this worker is to run in the OS safety box: the project's switch is on and the worker reported it can enforce one. */
  readonly sandboxFor?: (workerId: string) => Promise<boolean>;
}

/** As `runVisualQa` answers, its screenshots written into `request.outDir`; `design` says the target is a saved record. */
export type RemoteCapture = (request: VisualQaRequest, design: boolean) => Promise<VisualQaResult>;

type Done = Extract<WorkerFrame, { type: 'job.done' }>;

/** The link to one agent job's worker, and how that job ends. */
export interface AgentLink extends WorkerJobLink {
  /** The job's last frame; rejects with a lost `RemoteJobError` when the worker goes first. */
  readonly done: Promise<Done>;
  /** Asks the job's worker for a capture and answers its id once it is over; rejects when the job ends first. */
  capture(request: WorkerCaptureRequest): Promise<number>;
  /** Forgets the job, stopping it if it has not ended. */
  close(): void;
}

export type RemoteJobs = ReturnType<typeof createRemoteJobs>;

/**
 * Whether worker `workerId` reported it can box a job. Only such a worker is asked to: an older daemon reports no
 * `sandbox` capability and rejects the unknown `sandbox` key in a job's input.
 */
export const reportsSandbox = (workers: readonly { readonly id: string; readonly capabilities?: { readonly sandbox?: unknown } | null | undefined }[], workerId: string): boolean =>
  workers.some((worker) => worker.id === workerId && worker.capabilities?.sandbox !== undefined);

export function createRemoteJobs({ repoDir, jobsDir, projectId, send, sandboxFor }: RemoteJobsOptions) {
  const running = new Map<string, (frame: JobMessage['frame']) => void>();
  /** The `visual_qa` of each step now on a worker, by its dispatch. */
  const captures = new Map<string, RemoteCapture>();
  return {
    repoDir,
    jobsDir,
    ...(projectId ? { projectId } : {}),
    /** `{ sandbox: true }` for a job's input when it is to be boxed on `workerId`, else nothing. */
    async sandboxOf(workerId: string | undefined): Promise<{ sandbox?: true }> {
      return workerId !== undefined && (await sandboxFor?.(workerId)) ? { sandbox: true } : {};
    },
    /** Offers `capture` to dispatch `dispatchId`'s tool calls until the returned function is called. */
    offerCapture(dispatchId: string, capture: RemoteCapture): () => void {
      captures.set(dispatchId, capture);
      return () => void (captures.get(dispatchId) === capture && captures.delete(dispatchId));
    },
    /** Undefined once the step's turn on its worker is over. */
    captureFor: (dispatchId: string): RemoteCapture | undefined => captures.get(dispatchId),
    /** A link for one agent job on `leaseId`, which the session's runner process starts; `onOutput` hears that it is alive. */
    open(leaseId: string, jobId: JobId, onOutput: () => void): AgentLink {
      const lost = new AbortController();
      let listener: ((frame: WorkerFrame) => void) | undefined;
      const tell = (frame: ServerJobFrame): void => send(engineToServer.parse({ type: 'worker.job', leaseId, frame }));
      const shots = new Map<number, (error?: Error) => void>();
      let asked = 0;
      const endShots = (): void => {
        for (const settle of shots.values()) settle(new Error('The step has ended: its screenshots are not kept'));
      };
      const done = new Promise<Done>((resolve, reject) => {
        running.set(jobId, (frame) => {
          if (frame === null) {
            running.delete(jobId);
            endShots();
            lost.abort();
            reject(new RemoteJobError('The worker disconnected', true));
            return;
          }
          if (frame.type === 'job.captured') return shots.get(frame.captureId)?.();
          if (frame.type === 'job.output') onOutput();
          if (frame.type === 'job.done') {
            running.delete(jobId);
            endShots();
          }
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
        capture: (request) => new Promise((resolve, reject) => {
          if (!running.has(jobId)) throw new Error('The step has ended: its screenshots are not kept');
          const captureId = ++asked;
          tell({ type: 'job.capture', jobId, captureId, request });
          const timer = setTimeout(() => shots.get(captureId)?.(new Error('The worker did not finish the screenshots in time')), CAPTURE_WAIT_MS);
          timer.unref();
          shots.set(captureId, (error) => {
            clearTimeout(timer);
            shots.delete(captureId);
            if (error) reject(error);
            else resolve(captureId);
          });
        }),
        close: () => {
          endShots();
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
          else if (frame.type !== 'job.done') return; // only an AI tool's job calls tools or captures, and none is started here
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
