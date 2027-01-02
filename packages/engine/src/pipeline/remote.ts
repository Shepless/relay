// Runs a slice's check, or its AI turn, on the worker its lease was granted on. Main owns the lease and the evidence; the
// worker gets only a pinned commit (the history it lacks), the project's Setup and its local files. A check that brings no result, or cannot run there for want of
// a tool, module or install, runs again here under a fresh lease, unless this computer does not fit what the job needs.
import {
  isId, WORKER_AGENT_FILES, WORKER_CHECK_FILES, workerCheckReport, type DispatchId, type JobId, type WorkerAgentInput, type WorkerCheckInput, type WorkerCheckReport,
} from '@relay-v3/contract';
import { readSetup, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { remoteSpawn } from '../acp/remote-process';
import type { SpawnRunner } from '../acp/session';
import type { ToolCaller, ToolServer } from '../tools/server';
import { rollupOf, runChecks, type RanCheck } from '../execution/check-execution';
import { packFiles } from '../execution/staged-files';
import { createBundle, JOB_REF } from '../git/bundle';
import { revParse, runGit } from '../git/git';
import type { Worktree, Worktrees } from '../git/worktrees';
import type { LeaseGrant, Leased } from './containment';
import { NoMachineError } from './machine-need';
import { remoteCapture } from './remote-capture';
import { RemoteJobError, type RemoteJobs } from './remote-jobs';

/** Checks to run here or on a worker; `env` prepares the project's tools, and is asked only when they run here. */
export type PlacedCheckOptions = Omit<Parameters<typeof runChecks>[0], 'env' | 'lease'> & {
  signal: AbortSignal; env: (grant: LeaseGrant) => Promise<Readonly<Record<string, string>>>;
};
type Options = PlacedCheckOptions & { timeoutMs: number };

/**
 * Asks this computer to rule once on a recorded check a worker found failing. `deadline` is when the step's limit runs out,
 * counted from the dispatch's start as the watchdog counts it (so lease waits before the send count too); `now` is the injected clock.
 */
export interface SecondOpinion { readonly now: () => number; readonly deadline: number }

/** Time to keep in hand beyond the worker attempt's own length, so the run here is not cut off at the step's limit. */
const SECOND_OPINION_MARGIN_MS = 30_000;

/** A worker's failure this computer found passing: both runs are kept, and the worker named as overruled. */
export interface Overruled { readonly workerId: string; readonly ran: readonly RanCheck[] }

/** Runs the checks on this computer under `lease`, the project's tools prepared once it is granted (so under its budget and turn). */
export function runChecksHere(options: PlacedCheckOptions, lease: Leased): Promise<RanCheck[]> {
  return lease(async grant => runChecks({ ...options, env: await options.env(grant), lease: work => work(grant) }), options.signal);
}

/** The worktree left the commit under test, so no result of that run can be trusted. */
export class BuildMovedError extends Error {
  constructor() {
    super('The build changed while it was being checked');
    this.name = 'BuildMovedError';
  }
}

/** Far more than every check's capped output comes to. */
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

function validResult(result: WorkerCheckReport['ran'][number]['result']): boolean {
  return result.passed ? result.classification === 'passed' && result.exitCode === 0 && result.signal === null : result.classification !== 'passed';
}

function checkedResults(checks: Options['checks'], ran: WorkerCheckReport['ran'], waitMs: number): RanCheck[] {
  let next = 0;
  for (const { check, result } of ran) {
    while (next < checks.length && (checks[next]!.cwd !== check.cwd || checks[next]!.command !== check.command)) next++;
    if (next++ >= checks.length) throw new Error('Unexpected worker check');
    if (!validResult(result)) throw new Error('Invalid worker result');
  }
  // A root failure can stop the sequence early. A pass must account for every selected command.
  if (!ran.length || (ran.length !== checks.length && ran.every(({ result }) => result.passed))) throw new Error('Incomplete worker checks');
  return ran.map(({ check, result }, index) => ({
    check,
    result: {
      // A log path names a file on the worker: only the excerpt comes back from there.
      ...result, logPath: null, signal: result.signal as NodeJS.Signals | null,
      ...(result.telemetry && index === 0 ? { telemetry: { ...result.telemetry, leaseWaitMs: waitMs } } : {}),
    },
  }));
}

async function readReport(dir: string): Promise<WorkerCheckReport> {
  const file = join(dir, WORKER_CHECK_FILES.result);
  if ((await stat(file)).size > MAX_REPORT_BYTES) throw new Error('The worker sent an oversized report');
  return workerCheckReport.parse(JSON.parse(await readFile(file, 'utf8')));
}

/** What a check sent to a worker needs of the remote jobs: where its files go, and the link to run it. */
export type CheckJobs = Pick<RemoteJobs, 'run' | 'jobsDir' | 'repoDir' | 'projectId'>;

/** Each run's last commit a worker is known to hold, so its next job is sent only what is new. Forgetting costs one full send. */
const heldCommits = new WeakMap<object, Map<string, string>>();
/** The most runs remembered per project; the longest unused is forgotten first. */
const MAX_HELD_RUNS = 256;

function noteHeld(remote: object, key: string, commit: string | undefined): void {
  const held = heldCommits.get(remote) ?? new Map<string, string>();
  heldCommits.set(remote, held);
  held.delete(key);
  if (commit === undefined) return;
  held.set(key, commit);
  if (held.size > MAX_HELD_RUNS) held.delete(held.keys().next().value!);
}

/** What a bundle of `tip` may leave out for a worker known to hold `held`; undefined sends the whole history. */
async function sharedBase(dir: string, held: string | undefined, tip: string, signal: AbortSignal): Promise<string | undefined> {
  if (held === undefined) return undefined;
  try {
    // Git refuses an empty bundle, so a tip the worker already has travels alone, on its parent.
    return (await runGit(dir, ['merge-base', held, tip], signal)).trim() === tip ? await revParse(dir, `${tip}^`) : held;
  } catch {
    signal.throwIfAborted();
    return undefined; // no history in common here (rewritten, or a first commit)
  }
}

const projectOf = ({ projectId }: Pick<CheckJobs, 'projectId'>): { projectId?: string } => (projectId ? { projectId } : {});

interface CheckPack {
  readonly jobId: JobId;
  readonly dir: string;
  readonly inputCommit: string;
  /** The commit the worker is known to hold. */
  readonly held: string | undefined;
  readonly parallel: boolean;
  readonly signal: AbortSignal;
}

/** Packs a check's files for the worker; answers the commit its bundle builds on, undefined when it carries the whole history. */
async function packCheck(
  remote: CheckJobs, conn: SqlConnection, { rootDir, idleTimeoutMs, changedFiles }: Options, { jobId, dir, inputCommit, held, parallel, signal }: CheckPack,
): Promise<string | undefined> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const setup = readSetup(conn);
    const base = await sharedBase(rootDir, held, inputCommit, signal);
    await createBundle(rootDir, { file: join(dir, WORKER_CHECK_FILES.bundle), ref: JOB_REF(jobId), tip: inputCommit, base }, signal);
    const staged = await packFiles(remote.repoDir, setup.localFiles, join(dir, WORKER_CHECK_FILES.staged), signal);
    const input: WorkerCheckInput = {
      parallel, ...projectOf(remote), setup, staged,
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }), ...(changedFiles ? { changedFiles } : {}),
    };
    await writeFile(join(dir, WORKER_CHECK_FILES.input), JSON.stringify(input), { mode: 0o600 });
    return base;
  } catch (error) {
    signal.throwIfAborted();
    throw new RemoteJobError(`The build could not be sent to a worker: ${error instanceof Error ? error.message : String(error)}`, false, { cause: error });
  }
}

/** The worker is still there but may no longer hold the base (it restarted, say), so it is sent everything, once. */
const mayLackBase = (error: unknown, base: string | undefined): boolean => base !== undefined && error instanceof RemoteJobError && !error.lost;

async function dispatch(
  remote: CheckJobs, conn: SqlConnection, runId: string, options: Options, grant: LeaseGrant,
): Promise<{ ran: RanCheck[]; collision: ReturnType<NonNullable<Options['parallel']>> | undefined }> {
  const { workerId, leaseId, lost } = grant;
  if (!workerId || !leaseId || !lost || !isId('run', runId)) throw new Error('Invalid remote placement');
  const { rootDir, checks, timeoutMs, onOutput } = options;
  const signal = AbortSignal.any([options.signal, lost]);
  const jobId = randomUUID() as JobId;
  const dir = join(remote.jobsDir, jobId);
  const parallel = options.parallel?.();
  const key = `${workerId} ${runId}`;
  try {
    const inputCommit = await revParse(rootDir, 'HEAD');
    const base = await packCheck(remote, conn, options, { jobId, dir, inputCommit, held: heldCommits.get(remote)?.get(key), parallel: parallel !== undefined, signal });
    try {
      await remote.run({ leaseId, signal, onOutput, start: { type: 'job.start', jobId, runId, inputCommit, work: { kind: 'check', checks, timeoutMs } } });
    } catch (error) {
      noteHeld(remote, key, undefined);
      if (signal.aborted || !mayLackBase(error, base)) throw error;
      return await dispatch(remote, conn, runId, options, grant);
    }
    noteHeld(remote, key, inputCommit);
    const report = await readReport(dir);
    signal.throwIfAborted();
    if (await revParse(rootDir, 'HEAD') !== inputCommit) throw new BuildMovedError();
    return { ran: checkedResults(checks, report.ran, grant.waitMs), collision: report.collided ? parallel : undefined };
  } finally {
    // retried: a transfer cut off just now may still be removing its own half-received file
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * Runs the checks where `lease` places them; `placedOn` hears the worker as they are sent to it, and null if they are then run here instead.
 * With a `secondOpinion`, a worker's `tests_failed` is ruled on once more here, the whole list from the start: a pass here overrules the
 * worker (`overruled`), a failure here replaces its result, so two computers' outputs never mix. Without time left, or when this
 * computer may not take the check, the worker's failure stands.
 */
export async function placedChecks(
  conn: SqlConnection, runId: string, remote: CheckJobs, options: Options, lease: (remote: boolean) => Leased, placedOn: (workerId: string | null) => void,
  secondOpinion?: SecondOpinion,
): Promise<{ ran: RanCheck[]; collision: Awaited<ReturnType<typeof dispatch>>['collision']; overruled?: Overruled }> {
  let sent = false;
  let sentAt = 0;
  let workerId: string | null = null;
  const local = async (grant: LeaseGrant) => {
    if (sent) placedOn(null);
    return { ran: await runChecksHere(options, work => work(grant)), collision: undefined };
  };
  let lost: AbortSignal | undefined;
  /** What the worker's run came to, when this computer is then tried instead. */
  let fromWorker: (() => Awaited<ReturnType<typeof dispatch>>) | undefined;
  let unsent = '';
  let settled: Awaited<ReturnType<typeof dispatch>> | undefined;
  /** This computer's ruling on the worker's failure; the worker's own result stands when this computer cannot or should not rule. */
  const rulingHere = async (placed: Awaited<ReturnType<typeof dispatch>>) => {
    if (!secondOpinion || !sent || rollupOf(placed.ran) !== 'tests_failed') return placed;
    const now = secondOpinion.now();
    if (secondOpinion.deadline - now < now - sentAt + SECOND_OPINION_MARGIN_MS) return placed;
    try {
      // the dispatch keeps naming the worker until this computer's verdict replaces its result
      const ran = await lease(false)(grant => runChecksHere(options, work => work(grant)), options.signal);
      const verdict = rollupOf(ran);
      // a run here that did not finish says nothing against the worker's failure
      if (verdict !== 'passed' && verdict !== 'tests_failed') return placed;
      placedOn(null);
      return verdict === 'passed' ? { ran, collision: undefined, overruled: { workerId: workerId!, ran: placed.ran } } : { ran, collision: undefined };
    } catch (error) {
      if (error instanceof NoMachineError) return placed;
      throw error;
    }
  };
  const place = () => lease(true)(async grant => {
    if (!grant.workerId) return local(grant);
    lost = grant.lost;
    sent = true;
    workerId = grant.workerId;
    sentAt = secondOpinion?.now() ?? 0;
    placedOn(grant.workerId);
    return dispatch(remote, conn, runId, options, grant);
  }, options.signal);

  // a build with uncommitted files cannot be sent, so it goes straight to the run here
  if (!await runGit(options.rootDir, ['status', '--porcelain', '--untracked-files=normal'], options.signal)) {
    try {
      const placed = await place();
      // one check that could not run there would hold the slice, whatever the others came to
      if (!sent || rollupOf(placed.ran) !== 'did_not_run') {
        settled = placed;
      } else {
        fromWorker = () => placed;
        const unbooted = placed.ran.find(({ result }) => result.classification === 'did_not_run');
        console.error(`relay-engine: a check could not run on a worker, so it runs here: ${unbooted?.result.summary ?? ''}`);
      }
    } catch (error) {
      options.signal.throwIfAborted();
      // the connection's end and the lease's cancellation arrive apart, in either order
      if (!(error instanceof RemoteJobError) && !lost?.aborted) throw error;
      fromWorker = () => { throw error; };
      console.error('relay-engine: a check on a worker brought no result:', error);
    }
  } else {
    unsent = 'Commit these changes first: uncommitted files cannot be sent to another computer.';
  }
  if (settled) return rulingHere(settled);
  // The rerun takes a lease of its own: a worker's slot never stands in for one here. A loss made good here is deliberately
  // not counted towards the runner's hold: the check still gets its result, so there is nothing for the owner to do.
  return lease(false)(local, options.signal).catch((error: unknown) => refusedHere(error, fromWorker, unsent));
}

/** What stands when this computer may not take a check over: the worker's run, else the refusal saying why it was never sent. */
function refusedHere<T>(error: unknown, fromWorker: (() => T) | undefined, unsent: string): T {
  if (!(error instanceof NoMachineError)) throw error;
  if (fromWorker) return fromWorker();
  throw unsent ? error.because(unsent) : error;
}

type JobInput = { readonly inputCommit: string; readonly localPath: string | null };

/** The tool server grants this exact object. Neither a dispatch ID nor copied caller fields confer access. */
export class JobCaller implements ToolCaller {
  readonly role = 'worker';
  #input: JobInput | undefined;

  constructor(readonly sessionId: string, readonly dispatchId: DispatchId, tree: { preTurnHead: string; path: string } | undefined, remote: boolean) {
    if (tree) this.#input = { inputCommit: tree.preTurnHead, localPath: remote ? null : tree.path };
  }

  static inputOf(caller: ToolCaller): JobInput | undefined {
    return caller instanceof JobCaller ? caller.#input : undefined;
  }

  expire(): void {
    this.#input = undefined;
  }
}

export interface RemoteTurn {
  /** Where this job's files go: the prompt's inputs are staged here before `start`. */
  readonly dir: string;
  /** Aborts when the worker is gone. */
  readonly lost: AbortSignal;
  /** Aborts when the worker, still connected, no longer holds what this send built on: the next one carries everything. */
  readonly stale: AbortSignal;
  /** Packs the job and answers the session's `spawn`, which starts it on the worker. */
  start(job: Pick<WorkerAgentInput, 'inputs' | 'commit'> & { readonly runner: string }, tools: ToolServer): Promise<SpawnRunner>;
  /** Ends the finished turn's job and lands the commits it sends back on the build. */
  collect(worktrees: Pick<Worktrees, 'adopt'>): Promise<void>;
  /** Stops a job still running and removes its files. */
  close(): Promise<void>;
}

interface RemoteTurnInput {
  readonly conn: SqlConnection;
  readonly build: Worktree & { readonly preTurnHead: string };
  readonly runId: string;
  /** The step's dispatch, whose `visual_qa` calls run on the worker while the turn does. */
  readonly dispatchId: string;
  readonly grant: LeaseGrant;
  /** Stops the turn; a lost worker does so through `lost`. */
  readonly signal: AbortSignal;
  readonly onAlive: () => void;
}

/** One AI turn's job on the worker its `agent` lease is on. Refused when the build holds work that cannot be sent. */
export async function openRemoteTurn(remote: RemoteJobs, { conn, build, runId, dispatchId, grant, signal, onAlive }: RemoteTurnInput): Promise<RemoteTurn> {
  const { leaseId, lost } = grant;
  if (!leaseId || !lost || !isId('run', runId)) throw new Error('Invalid remote placement');
  if (await runGit(build.path, ['status', '--porcelain', '--untracked-files=normal'], signal)) {
    throw new RemoteJobError('The build has uncommitted files, so it cannot be sent to a worker', false);
  }
  const inputCommit = build.preTurnHead;
  if (await revParse(build.path, 'HEAD') !== inputCommit) throw new BuildMovedError();
  const jobId = randomUUID() as JobId;
  const dir = join(remote.jobsDir, jobId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const link = remote.open(leaseId, jobId, onAlive);
  const stale = new AbortController();
  const workerGone = AbortSignal.any([link.lost, lost]);
  /** Either way this job brings nothing back. */
  const gone = AbortSignal.any([workerGone, stale.signal]);
  const key = `${grant.workerId} ${runId}`;
  gone.addEventListener('abort', () => noteHeld(remote, key, undefined), { once: true });
  let keeps = false;
  let over = false;
  let withdraw = (): void => undefined;
  return {
    dir,
    lost: workerGone,
    stale: stale.signal,
    async start({ runner, inputs, commit }, tools) {
      const setup = readSetup(conn);
      const base = await sharedBase(build.path, heldCommits.get(remote)?.get(key), inputCommit, signal);
      await createBundle(build.path, { file: join(dir, WORKER_AGENT_FILES.bundle), ref: JOB_REF(jobId), tip: inputCommit, base }, signal);
      const staged = await packFiles(remote.repoDir, setup.localFiles, join(dir, WORKER_AGENT_FILES.staged), signal);
      const input: WorkerAgentInput = { ...projectOf(remote), setup, staged, inputs, ...(commit ? { commit } : {}) };
      await writeFile(join(dir, WORKER_AGENT_FILES.input), JSON.stringify(input), { mode: 0o600 });
      keeps = commit !== undefined;
      withdraw = remote.offerCapture(dispatchId, remoteCapture({ link, dir, over: () => over || gone.aborted || signal.aborted }));
      let spoke = false;
      const listen: typeof link.listen = (heard) => link.listen((frame) => {
        if (frame.type === 'job.output' && frame.stream === 'stdout') spoke = true;
        // failed before its AI tool said anything: the next attempt sends the whole history, and reports what then fails
        if (base !== undefined && !spoke && frame.type === 'job.done' && frame.status === 'failed') {
          console.error(`relay-engine: a worker could not start from what it held, so the turn is queued again: ${frame.error ?? ''}`);
          stale.abort();
        } else heard(frame);
      });
      return remoteSpawn({ lost: gone, send: (frame) => link.send(frame), listen }, { jobId, runId, inputCommit, runner }, tools);
    },
    async collect(worktrees) {
      const waiting = AbortSignal.any([signal, gone]);
      waiting.throwIfAborted();
      over = true;
      link.send({ type: 'job.finish', jobId });
      const done = await new Promise<Awaited<typeof link.done>>((resolve, reject) => {
        const stop = (): void => reject(waiting.reason as Error);
        waiting.addEventListener('abort', stop, { once: true });
        void link.done.then(resolve, reject).finally(() => waiting.removeEventListener('abort', stop));
      });
      if (done.status !== 'succeeded' || done.inputCommit !== inputCommit) {
        throw new RemoteJobError(`The worker could not send its work back: ${done.error ?? done.status}`, false);
      }
      const tip = done.resultCommit;
      noteHeld(remote, key, keeps ? tip ?? inputCommit : inputCommit);
      if (!keeps || tip === null || tip === inputCommit) return;
      await worktrees.adopt(build, { file: join(dir, WORKER_AGENT_FILES.result), jobId, inputCommit, tip }, signal);
    },
    async close() {
      over = true;
      withdraw();
      link.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}
