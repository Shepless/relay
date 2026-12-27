// Runs a slice's check on the worker its lease was granted on. Main owns the lease and the evidence; the worker gets only a
// pinned commit and the build recipe's files. Whenever that brings no result, the check runs again under a fresh lease.
import { isId, WORKER_CHECK_FILES, workerCheckReport, type JobId, type WorkerCheckInput, type WorkerCheckReport } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runChecks, type RanCheck } from '../execution/check-execution';
import { packFiles } from '../execution/staged-files';
import { createBundle, JOB_REF } from '../git/bundle';
import { revParse, runGit } from '../git/git';
import { readBuildRecipe } from '../git/worktree-setup';
import type { LeaseGrant, Leased } from './containment';
import { RemoteJobError, type RemoteJobs } from './remote-jobs';

type Options = Parameters<typeof runChecks>[0] & { signal: AbortSignal; timeoutMs: number };

/** The worktree left the commit under test, so no result of that run can be trusted. */
export class BuildMovedError extends Error {
  constructor() {
    super('The build changed while it was being checked');
    this.name = 'BuildMovedError';
  }
}

/** Far more than every check's capped output comes to. */
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

function validPass(result: WorkerCheckReport['ran'][number]['result']): boolean {
  return result.classification === 'passed' && result.exitCode === 0 && result.signal === null;
}

function checkedResults(checks: Options['checks'], ran: WorkerCheckReport['ran'], waitMs: number): RanCheck[] {
  let next = 0;
  for (const { check, result } of ran) {
    while (next < checks.length && (checks[next]!.cwd !== check.cwd || checks[next]!.command !== check.command)) next++;
    if (next++ >= checks.length) throw new Error('Unexpected worker check');
    if (result.passed && !validPass(result)) throw new Error('Invalid worker pass');
  }
  // A root failure can stop the sequence early. A pass must account for every selected command.
  if (!ran.length || (ran.length !== checks.length && ran.every(({ result }) => result.passed))) throw new Error('Incomplete worker checks');
  return ran.map(({ check, result }, index) => ({
    check,
    result: {
      ...result, signal: result.signal as NodeJS.Signals | null,
      ...(result.telemetry && index === 0 ? { telemetry: { ...result.telemetry, leaseWaitMs: waitMs } } : {}),
    },
  }));
}

async function readReport(dir: string): Promise<WorkerCheckReport> {
  const file = join(dir, WORKER_CHECK_FILES.result);
  if ((await stat(file)).size > MAX_REPORT_BYTES) throw new Error('The worker sent an oversized report');
  return workerCheckReport.parse(JSON.parse(await readFile(file, 'utf8')));
}

async function dispatch(remote: RemoteJobs, conn: SqlConnection, runId: string, options: Options, grant: LeaseGrant) {
  const { workerId, leaseId, lost } = grant;
  if (!workerId || !leaseId || !lost || !isId('run', runId)) throw new Error('Invalid remote placement');
  const { rootDir, checks, timeoutMs, idleTimeoutMs, changedFiles, onOutput } = options;
  const signal = AbortSignal.any([options.signal, lost]);
  const jobId = randomUUID() as JobId;
  const dir = join(remote.jobsDir, jobId);
  const parallel = options.parallel?.();
  try {
    const inputCommit = await revParse(rootDir, 'HEAD');
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const recipe = readBuildRecipe(conn);
      await createBundle(rootDir, { file: join(dir, WORKER_CHECK_FILES.bundle), ref: JOB_REF(jobId), tip: inputCommit }, signal);
      const staged = await packFiles(remote.repoDir, recipe, join(dir, WORKER_CHECK_FILES.staged), signal);
      const input: WorkerCheckInput = {
        parallel: parallel !== undefined, recipe, staged,
        ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }), ...(changedFiles ? { changedFiles } : {}),
      };
      await writeFile(join(dir, WORKER_CHECK_FILES.input), JSON.stringify(input), { mode: 0o600 });
    } catch (error) {
      signal.throwIfAborted();
      throw new RemoteJobError(`The build could not be sent to a worker: ${error instanceof Error ? error.message : String(error)}`, false, { cause: error });
    }
    await remote.run({ leaseId, signal, onOutput, start: { type: 'job.start', jobId, runId, inputCommit, work: { kind: 'check', checks, timeoutMs } } });
    const report = await readReport(dir);
    signal.throwIfAborted();
    if (await revParse(rootDir, 'HEAD') !== inputCommit) throw new BuildMovedError();
    return { workerId, ran: checkedResults(checks, report.ran, grant.waitMs), collision: report.collided ? parallel : undefined };
  } finally {
    // retried: a transfer cut off just now may still be removing its own half-received file
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Runs the checks where `lease` places them; `workerId` says which worker's results they are, undefined for this computer's. */
export async function placedChecks(conn: SqlConnection, runId: string, remote: RemoteJobs, options: Options, lease: (remote: boolean) => Leased) {
  const local = async (grant: LeaseGrant) => ({ ran: await runChecks({ ...options, lease: work => work(grant) }), workerId: undefined, collision: undefined });
  let lost: AbortSignal | undefined;
  const place = () => lease(true)(async grant => {
    if (!grant.workerId) return local(grant);
    lost = grant.lost;
    return dispatch(remote, conn, runId, options, grant);
  }, options.signal);

  let problem: RemoteJobError;
  if (await runGit(options.rootDir, ['status', '--porcelain', '--untracked-files=normal'], options.signal)) {
    problem = new RemoteJobError('The build has uncommitted files, so it cannot be sent to a worker', false);
  } else {
    try {
      return await place();
    } catch (error) {
      options.signal.throwIfAborted();
      // the connection's end and the lease's cancellation arrive apart, in either order
      if (error instanceof RemoteJobError) problem = error;
      else if (lost?.aborted) problem = new RemoteJobError('The worker was lost', true, { cause: error });
      else throw error;
      console.error('relay-engine: a check on a worker brought no result, so it runs again:', problem);
    }
  }
  // Every rerun takes a lease of its own: a worker's slot never stands in for one here.
  if (!(await remote.workersOnly())) return lease(false)(local, options.signal);
  // "Workers only" is never overridden: wait for a worker again, or say why none can do it.
  if (!problem.lost) throw problem;
  return place();
}
