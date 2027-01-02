// What `tests_run` answers, kept small enough for an agent's context and quick enough for its client's timeout: the
// outputs of all its checks together stay within one bound, and a run started with `wait: false` answers at once with a
// job id that is read back later. Each check is kept in `check_runs` (excerpt and full log in `blobs/`) as it ends, so a job
// forgotten here, or lost with the engine, loses only its handle, never a result.
import type { ProjectCheck } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';

/** At most how many characters of check output one `tests_run` answer holds, shared evenly between its checks. */
export const TESTS_OUTPUT_CHARS = 16_000;
/** At most how many jobs are remembered: the oldest finished one is forgotten first, and none starts past it while all run. */
const JOBS_KEPT = 20;

/** One check `tests_run` ran: where, in which folder, its `check_runs` id, how it ended and (clipped) what it printed. */
interface TestsResult {
  readonly sliceId: string | null;
  readonly where: string;
  readonly cwd: string;
  readonly command: string;
  readonly checkRunId: number;
  readonly passed: boolean;
  readonly classification: string;
  readonly durationMs: number;
  readonly output: string;
}
export interface TestsReport {
  /** The checks as labelled (`folder: command`), joined by "; ". */
  readonly command: string;
  readonly checks: readonly ProjectCheck[];
  /** Whether every check passed. */
  readonly passed: boolean;
  readonly results: readonly TestsResult[];
}

/**
 * `output` within `room` characters: its head and (twice as long, as the final summary is there) its tail around a note
 * of what was cut, which names the check run that keeps it whole.
 */
export function clipOutput(output: string, room: number, checkRunId: number): string {
  if (room <= 0) return '';
  if (output.length <= room) return output;
  const noteFor = (cut: number): string => `\n…[${cut} characters cut: check run ${checkRunId} keeps the whole output]…\n`;
  let note = noteFor(output.length - room);
  for (let i = 0; i < 4; i += 1) {
    const kept = room - note.length;
    if (kept <= 0) return output.slice(0, room);
    const next = noteFor(output.length - kept);
    if (next === note) {
      const head = Math.floor(kept / 3);
      return `${output.slice(0, head)}${note}${output.slice(output.length - (kept - head))}`;
    }
    note = next;
  }
  return output.slice(0, room);
}

type Job = { readonly state: 'running' } | ({ readonly state: 'done' } & TestsReport) | { readonly state: 'failed'; readonly error: string };

/** The `tests_run` jobs started with `wait: false`, by id, oldest first; every running job (and tracked synchronous run) is aborted and awaited on `drain()`. */
export class TestsJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Set<Promise<void>>();
  private readonly abort = new AbortController();

  /** Signal aborted when the engine drains, so in-flight checks stop before the database closes. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  /** Starts `run` as a new job, answering its id at once; refused once draining or while `JOBS_KEPT` jobs all still run. */
  start(run: (signal: AbortSignal) => Promise<TestsReport>): { jobId: string; state: 'running' } {
    if (this.abort.signal.aborted) throw new Error('The engine is draining: nothing new is started');
    this.forgetOldestFinished();
    if (this.jobs.size >= JOBS_KEPT) throw new Error(`${JOBS_KEPT} tests_run jobs are already running: read one with jobId until it ends`);
    const jobId = randomUUID();
    this.jobs.set(jobId, { state: 'running' });
    const settled = new Promise<TestsReport>((resolve) => resolve(run(this.abort.signal)))
      .then(
        (report) => { this.jobs.set(jobId, { state: 'done', ...report }); },
        (error: unknown) => { this.jobs.set(jobId, { state: 'failed', error: error instanceof Error ? error.message : String(error) }); },
      )
      .finally(() => { this.running.delete(settled); });
    this.running.add(settled);
    return { jobId, state: 'running' };
  }

  /** Runs `run` to its answer like a job without remembering it: `drain()` aborts and awaits it, and it is refused once draining. */
  track(run: (signal: AbortSignal) => Promise<TestsReport>): Promise<TestsReport> {
    if (this.abort.signal.aborted) return Promise.reject(new Error('The engine is draining: nothing new is started'));
    const answer = new Promise<TestsReport>((resolve) => resolve(run(this.abort.signal)));
    const settled = answer.then(() => undefined, () => undefined).finally(() => { this.running.delete(settled); });
    this.running.add(settled);
    return answer;
  }

  /** How job `jobId` stands: running, or its report, or why it failed. */
  read(jobId: string): { jobId: string } & Job {
    const job = this.jobs.get(jobId);
    if (job === undefined) throw new Error(`No tests_run job ${jobId}: it was forgotten or Relay restarted; its finished checks are kept as check runs`);
    return { jobId, ...job };
  }

  /** Aborts every running job and waits for all of them to settle before the engine closes its database. */
  async drain(): Promise<void> {
    this.abort.abort();
    await Promise.allSettled(this.running);
  }

  private forgetOldestFinished(): void {
    if (this.jobs.size < JOBS_KEPT) return;
    for (const [jobId, job] of this.jobs) {
      if (job.state !== 'running') {
        this.jobs.delete(jobId);
        return;
      }
    }
  }
}
