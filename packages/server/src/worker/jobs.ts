// Remote jobs as they pass through the server: an engine starts one on the worker its lease is on, and what each side
// says is handed to the other. A job lives no longer than its lease or its worker's connection, and its files are served
// only that long.
import { isId, type EngineToServer, type JobId, type ServerToEngine, type WorkerId } from '@relay-v3/contract';
import type { WorkerChannel, WorkerLink } from './link';

type EngineMessage = Extract<EngineToServer, { type: 'worker.job' }>;
type WorkerMessage = Extract<ServerToEngine, { type: 'worker.job' }>;

interface Job {
  readonly projectId: string;
  readonly leaseId: string;
  readonly channel: WorkerChannel;
  /** Forgets the job and closes its files. */
  end(): void;
}

interface JobRelayOptions {
  readonly link: Pick<WorkerLink, 'channel'>;
  readonly files: { open(job: { jobId: JobId; workerId: WorkerId; dir: string }): void; end(jobId: string): void };
  /** The worker a lease `projectId` holds is on; undefined for any other lease. */
  readonly placement: (projectId: string, leaseId: string) => string | undefined;
  /** Where a job's files are, on the disk the engine shares. */
  readonly dirOf: (projectId: string, jobId: JobId) => string;
  readonly send: (projectId: string, message: WorkerMessage) => void;
}

export function createJobRelay({ link, files, placement, dirOf, send }: JobRelayOptions) {
  const jobs = new Map<string, Job>();

  const start = (projectId: string, leaseId: string, frame: Extract<EngineMessage['frame'], { type: 'job.start' }>): void => {
    const { jobId } = frame;
    const tell = (said: WorkerMessage['frame']): void => send(projectId, { type: 'worker.job', jobId, frame: said });
    const workerId = placement(projectId, leaseId);
    const channel = workerId === undefined ? null : link.channel(workerId);
    // the lease or its worker went while the engine was asking; a lease runs one job at a time
    const taken = jobs.has(jobId) || [...jobs.values()].some((job) => job.leaseId === leaseId);
    if (workerId === undefined || !isId('worker', workerId) || !channel || taken) return tell(null);
    try {
      files.open({ jobId, workerId, dir: dirOf(projectId, jobId) });
    } catch (error) {
      console.error(`relay-server: could not open the files of remote job ${jobId}:`, error);
      return tell(null); // it waits for an answer
    }
    const lost = (): void => {
      end();
      tell(null);
    };
    const stopListening = channel.listen((said) => {
      if (said.jobId !== jobId) return;
      if (said.type === 'job.done') end(); // before the engine hears of it: it reads the files and removes them
      tell(said);
    });
    const end = (): void => {
      jobs.delete(jobId);
      stopListening();
      channel.signal.removeEventListener('abort', lost);
      files.end(jobId);
    };
    channel.signal.addEventListener('abort', lost, { once: true });
    jobs.set(jobId, { projectId, leaseId, channel, end });
    channel.send(frame);
  };

  return {
    /** Takes an engine's word to a job of its own; one about a job that is over is dropped. */
    receive(projectId: string, { leaseId, frame }: EngineMessage): void {
      if (frame.type === 'job.start') return start(projectId, leaseId, frame);
      const job = jobs.get(frame.jobId);
      if (job?.projectId !== projectId || job.leaseId !== leaseId) return;
      job.channel.send(frame);
      if (frame.type === 'job.cancel') job.end();
    },
    /** Call when a lease ends, however it does: a job still running under it (its engine died, say) is stopped. */
    leaseEnded(leaseId: string): void {
      for (const [jobId, job] of jobs) {
        if (job.leaseId !== leaseId) continue;
        job.channel.send({ type: 'job.cancel', jobId: jobId as JobId });
        job.end();
      }
    },
  };
}
