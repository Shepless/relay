// The project check: runs the project's check command in a folder, records each run in `check_runs`, and keeps a run
// on the repository as the baseline of the commit it checked (what the `baseline` view shows). One run of the
// repository at a time: a caller that asks while one is running waits for that run's answer.
import { formatCheckLabel, type ProjectCheck } from '@relay-v3/contract';
import { readProjectChecks, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { revParse } from '../git/git';
import type { LeaseGrant, Leased } from './containment';
import { runCommand, type CommandOptions, type CommandResult } from './run-command';

/**
 * How one run of the project check ended: its exit, how it is classified, its counts, its output and how long it took,
 * and (when measured) its lease wait, CPU budget and what its process tree used.
 */
export type CheckResult = Pick<CommandResult, 'passed' | 'output' | 'durationMs' | 'exitCode' | 'signal' | 'classification' | 'counts'>
  & Partial<Pick<CommandResult, 'telemetry' | 'logPath'>>;

/**
 * Runs `command` through the shared runner in `cwd`; `signal` kills its whole process group. Under `lease`, it waits for
 * a `test` lease and runs contained by its budget. Resolves however it exits (a refused lease rejects).
 */
export function runCheck(command: string, cwd: string, signal?: AbortSignal, lease?: Leased): Promise<CheckResult> {
  if (lease === undefined) return runCommand({ command, cwd, signal, checkDeps: true });
  return lease(({ budget, waitMs }) => runCommand({ command, cwd, signal, checkDeps: true, budget, leaseWaitMs: waitMs }), signal);
}

const RECORD_CHECK = `INSERT INTO check_runs (slice_id, dispatch_id, command, cwd, outcome, exit_code, classification, counts_known,
    passed, failed, duration_ms, output_hash, created_at, lease_wait_ms, cpu_budget, cpu_ms, peak_rss_mb, peak_procs, host_load_before,
    host_load_peak) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;
const UPSERT_BASELINE = `INSERT INTO baselines (commit_id, check_run_id, outcome, failures_json, created_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (commit_id) DO UPDATE SET check_run_id = excluded.check_run_id, outcome = excluded.outcome,
    failures_json = excluded.failures_json, created_at = excluded.created_at
  RETURNING id`;

/** The project's check command, or null when none is set; each caller says in its own words what to do then. */
export function checkCommand(conn: SqlConnection): string | null {
  return readProjectChecks(conn)[0]?.command ?? null;
}

/** Where a run's output is kept: as a blob, as the pipeline's `command` step keeps its own. */
export type CheckBlobs = Pick<BlobStore, 'put'>;

/** One check run as `check_runs` keeps it: whose it is (a slice's, a step's, or the project's), what ran and how it ended. */
export interface CheckRun {
  readonly sliceId: string | null;
  /** The `command` step that ran it, when one did. */
  readonly dispatchId?: string;
  readonly command: string;
  /** The folder it ran in, relative to the repository; the root when not given. */
  readonly cwd?: string;
  readonly result: CheckResult;
  readonly at: number;
}

/**
 * The one writer of a check run: keeps its output in `blobs` and inserts its row, returning its id. It opens no
 * transaction of its own: the caller's holds it.
 */
export function insertCheckRun(conn: SqlConnection, blobs: CheckBlobs, run: CheckRun): number {
  const { result } = run;
  const { counts, telemetry: t } = result;
  const outputHash = result.output === '' ? null : blobs.put(result.output).hash;
  const { id } = conn.prepare(RECORD_CHECK).get(
    run.sliceId, run.dispatchId ?? null, run.command, run.cwd ?? '.', result.passed ? 'passed' : 'failed', result.exitCode, result.classification,
    counts ? 1 : 0, counts?.passed ?? 0, counts?.failed ?? 0, result.durationMs, outputHash, run.at,
    ...telemetryColumns(t),
  ) as { id: number };
  conn.changed('check_runs', id);
  return id;
}

const TELEMETRY = ['leaseWaitMs', 'cpuBudget', 'cpuMs', 'peakRssMb', 'peakProcs', 'hostLoadBefore', 'hostLoadPeak'] as const;
/** A run's telemetry in `check_runs` column order (`lease_wait_ms` … `host_load_peak`), null where it was not measured. */
const telemetryColumns = (telemetry: CheckResult['telemetry']): (number | null)[] => TELEMETRY.map((key) => telemetry?.[key] ?? null);

/** A check that ran, with how it ended. */
export interface RanCheck {
  readonly check: ProjectCheck;
  readonly result: CheckResult & Pick<CommandResult, 'summary'>;
}

/**
 * The folder of `cwd` inside `rootDir` to run in, with the repository root it is relative to, or why not. Symlinks are
 * followed only to refuse one that leaves the repository; both paths come back canonical so they compare with each other.
 */
export function resolveCheckCwd(rootDir: string, cwd: string): { readonly ok: true; readonly dir: string; readonly root: string } | { readonly ok: false; readonly reason: string } {
  if (cwd === '.') return { ok: true, dir: rootDir, root: rootDir };
  const dir = join(rootDir, ...cwd.split('/'));
  try {
    if (!statSync(dir).isDirectory()) return { ok: false, reason: `Check folder "${cwd}" is not a folder` };
    const root = realpathSync(rootDir);
    const real = realpathSync(dir);
    const outside = relative(root, real);
    if (outside === '..' || outside.startsWith(`..${sep}`) || isAbsolute(outside)) return { ok: false, reason: `Check folder "${cwd}" resolves outside the repository` };
    return { ok: true, dir: real, root };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: `Check folder "${cwd}" does not exist` };
    if (code === 'ENOTDIR' || code === 'ELOOP') return { ok: false, reason: `Check folder "${cwd}" is not a folder` };
    throw error;
  }
}

const notRun = (classification: 'did_not_run' | 'timed_out', summary: string): RanCheck['result'] =>
  ({ passed: false, classification, exitCode: null, signal: null, output: summary, counts: null, durationMs: 0, summary });

interface RunChecksOptions {
  readonly checks: readonly ProjectCheck[];
  /** The repository (or a copy of it) the checks' folders are relative to. */
  readonly rootDir: string;
  /** Runs all the checks under one `test` lease, contained by its budget; without it they run unleased. */
  readonly lease?: Leased | undefined;
  readonly signal?: AbortSignal | undefined;
  /** The wall-clock budget the checks share. */
  readonly timeoutMs?: number | undefined;
  /** Kills a check that prints nothing for this long. */
  readonly idleTimeoutMs?: number | undefined;
  readonly onOutput?: (chunk: string) => void;
  readonly now?: () => number;
  /** Where each check that does not pass keeps its full log, one file per check, overwritten by the next run. */
  readonly logDir?: string | undefined;
  /** The slice's changed paths (base to HEAD, both sides of a rename, deletions); only a check that names `CHANGED_FILES_ENV` is given them. */
  readonly changedFiles?: readonly string[] | undefined;
}

/** A check opts in to the changed-file list by naming this variable in its command; it holds the path of a file of NUL-separated repository paths. */
export const CHANGED_FILES_ENV = 'RELAY_CHANGED_FILES';
const MAX_CHANGED_FILES = 2000;
const MAX_CHANGED_BYTES = 128 * 1024;

/** The paths as a list a check may trust, or undefined (a full run) when there are none, too many, too long or any is not a plain repository-relative path. */
function validChangedFiles(files: readonly string[] | undefined): readonly string[] | undefined {
  if (files === undefined || files.length === 0 || files.length > MAX_CHANGED_FILES) return undefined;
  let bytes = 0;
  for (const file of files) {
    bytes += Buffer.byteLength(file) + 1;
    if (file === '' || file.includes('\0') || file.startsWith('/') || file.split('/').includes('..')) return undefined;
  }
  return bytes > MAX_CHANGED_BYTES ? undefined : files;
}

/**
 * Runs `checks` one after another under one lease, each in its own folder, so a failure never hides the next check's. They
 * stop only when the signal aborts or the shared `timeoutMs` runs out; a folder that is missing or leaves the repository is
 * `did_not_run` without spawning. The lease wait is kept with the first check only, so summing it never counts it twice.
 */
export function runChecks(options: RunChecksOptions): Promise<RanCheck[]> {
  const work = (grant: Pick<LeaseGrant, 'budget' | 'waitMs'>): Promise<RanCheck[]> => runInOrder(options, grant);
  return options.lease === undefined ? work({ budget: undefined, waitMs: 0 }) : options.lease(work, options.signal);
}

async function runInOrder(options: RunChecksOptions, grant: Pick<LeaseGrant, 'budget' | 'waitMs'>): Promise<RanCheck[]> {
  const changed = validChangedFiles(options.changedFiles);
  const listDir = changed && options.checks.some(({ command }) => command.includes(CHANGED_FILES_ENV)) ? mkdtempSync(join(tmpdir(), 'relay-changed-')) : undefined;
  try {
    if (listDir && changed) writeFileSync(join(listDir, 'files'), changed.join('\0'));
    return await runEach(options, grant, listDir && join(listDir, 'files'));
  } finally {
    if (listDir) rmSync(listDir, { recursive: true, force: true });
  }
}

async function runEach(options: RunChecksOptions, grant: Pick<LeaseGrant, 'budget' | 'waitMs'>, listFile: string | undefined): Promise<RanCheck[]> {
  const { timeoutMs, now = Date.now } = options;
  const deadline = timeoutMs === undefined ? undefined : now() + timeoutMs;
  const ran: RanCheck[] = [];
  for (const [index, check] of options.checks.entries()) {
    const { result, last } = await runOne(options, grant, { check, index, deadline, listFile });
    ran.push({ check, result });
    if (last) break;
  }
  return ran;
}

/** One check's run, and whether the checks after it are not to run (the stop or the shared time budget ended them). */
async function runOne(
  options: RunChecksOptions, { budget, waitMs }: Pick<LeaseGrant, 'budget' | 'waitMs'>,
  { check, index, deadline, listFile }: { check: ProjectCheck; index: number; deadline: number | undefined; listFile: string | undefined },
): Promise<{ result: RanCheck['result']; last: boolean }> {
  const { rootDir, signal, idleTimeoutMs, onOutput, now = Date.now } = options;
  // The first check always asks the runner, which says why a stopped run did not start; later ones are ruled here.
  if (index > 0 && signal?.aborted === true) return { result: notRun('did_not_run', 'The command was stopped before it started'), last: true };
  const remaining = deadline === undefined ? undefined : deadline - now();
  if (remaining !== undefined && remaining <= 0) return { result: notRun('timed_out', 'The time for the checks ran out before this one started'), last: true };
  const folder = resolveCheckCwd(rootDir, check.cwd);
  if (!folder.ok) return { result: notRun('did_not_run', folder.reason), last: false };
  const result = await runCommand({
    command: check.command, cwd: folder.dir, repoRoot: folder.root, checkDeps: true, signal, budget, leaseWaitMs: index === 0 ? waitMs : 0,
    ...logAt(options.logDir, index),
    ...listEnv(check, listFile),
    ...limitsOf(remaining, idleTimeoutMs, onOutput),
  });
  return { result, last: result.classification === 'timed_out' && deadline !== undefined && now() >= deadline };
}

/** Where the check at `index` keeps its log, when the run keeps any. */
const logAt = (logDir: string | undefined, index: number): Pick<CommandOptions, 'logPath'> =>
  (logDir === undefined ? {} : { logPath: join(logDir, `check-${index}.log`) });

/**
 * The changed-file list's path as the environment of a check that names it. Every other check has the variable unset, so
 * one inherited from the engine's own environment (e.g. an outer check) never passes as this slice's list.
 */
const listEnv = ({ command }: ProjectCheck, listFile: string | undefined): Pick<CommandOptions, 'env'> =>
  ({ env: { [CHANGED_FILES_ENV]: listFile && command.includes(CHANGED_FILES_ENV) ? listFile : undefined } });

/** The limits a run is given, each only when set (the runner's options take no explicit `undefined`). */
const limitsOf = (timeoutMs: number | undefined, idleTimeoutMs: number | undefined, onOutput: ((chunk: string) => void) | undefined): Partial<Pick<CommandOptions, 'timeoutMs' | 'idleTimeoutMs' | 'onOutput'>> => ({
  ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }), ...(onOutput === undefined ? {} : { onOutput }),
});

type Classification = CheckResult['classification'];
/** How a set of runs ended as a whole: a check that could not run outranks one that timed out, which outranks failing tests. */
const ROLLUP: readonly Classification[] = ['did_not_run', 'timed_out', 'tests_failed'];
export const rollupOf = (ran: readonly Pick<RanCheck, 'result'>[]): Classification =>
  ROLLUP.find((classification) => ran.some(({ result }) => result.classification === classification)) ?? 'passed';

/** A run of the checks on the repository: how they ended as a whole, the run its baseline points at, and each check's own. */
export interface RepositoryCheck extends CheckResult {
  /** The first failing run, else the last. */
  readonly checkRunId: number;
  readonly checkedAt: number;
  readonly runs: readonly (RanCheck & { readonly checkRunId: number })[];
}

interface RepositoryCheckOptions {
  /** Whose check this is (a merged slice's), or null for the project. */
  readonly sliceId?: string | null;
  /** Stops the run: nothing is recorded and the call rejects. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** Where the run's output is kept. */
  readonly blobs: CheckBlobs;
  /** Runs the checks under one `test` lease, contained by its budget; without it they run unleased. */
  readonly lease?: Leased;
}

/** The run of each repository now in flight, so a second caller waits for it rather than racing it in the same folder. */
const inFlight = new Map<string, Promise<RepositoryCheck>>();

/**
 * Runs every one of the project's checks on the repository as it is, records each run and keeps them as the baseline of the
 * commit they checked. When `HEAD` moved while they ran (a merge landed), the runs are recorded but no baseline is kept, and
 * the call rejects.
 */
export function checkRepository(conn: SqlConnection, repoDir: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const running = inFlight.get(repoDir);
  if (running !== undefined) return running;
  const run = checkOnce(conn, repoDir, options).finally(() => inFlight.delete(repoDir));
  inFlight.set(repoDir, run);
  return run;
}

async function checkOnce(conn: SqlConnection, repoDir: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const { signal, now = Date.now } = options;
  const checks = readProjectChecks(conn);
  if (checks.length === 0) throw new Error('The project has no check command: set one in Project settings');
  const before = await revParse(repoDir, 'HEAD');
  const ran = await runChecks({ checks, rootDir: repoDir, lease: options.lease, signal });
  if (signal?.aborted === true) throw new Error('The check was stopped before it finished');
  const at = now();
  const runs = conn.transaction(() => ran.map((each) => ({
    ...each,
    checkRunId: insertCheckRun(conn, options.blobs, { sliceId: options.sliceId ?? null, command: each.check.command, cwd: each.check.cwd, result: each.result, at }),
  })));
  if ((await revParse(repoDir, 'HEAD')) !== before) throw new Error('Main moved while the tests ran: run them again');
  const failing = runs.filter(({ result }) => !result.passed);
  const representative = failing[0] ?? runs.at(-1)!;
  // Checks that could not run, with nothing failing, say nothing about the commit: its baseline stays as it was.
  if (failing.length === 0 || failing.some(({ result }) => result.classification !== 'did_not_run')) {
    keepBaseline(conn, before, representative.checkRunId, failing, at);
  }
  return { ...whole(runs), checkRunId: representative.checkRunId, checkedAt: at, runs };
}

/** Upserts the commit's baseline: its first failing run (else its last) and every failure, as `failures_json` tells them. */
function keepBaseline(conn: SqlConnection, commit: string, checkRunId: number, failing: readonly (RanCheck & { readonly checkRunId: number })[], at: number): void {
  const failures = failing.map(({ check, result, checkRunId: id }) => ({
    cwd: check.cwd, command: check.command, checkRunId: id, exitCode: result.exitCode, classification: result.classification,
  }));
  conn.transaction(() => {
    const { id } = conn.prepare(UPSERT_BASELINE).get(commit, checkRunId, failing.length === 0 ? 'passed' : 'failed', JSON.stringify(failures), at) as { id: number };
    conn.changed('baselines', id);
  });
}

/** The runs as one result: how they ended together, their durations summed, and (for more than one) each one's output under its label. */
function whole(runs: readonly RanCheck[]): CheckResult {
  const [only] = runs;
  if (runs.length === 1 && only) return only.result;
  const representative = runs.find(({ result }) => !result.passed) ?? runs.at(-1)!;
  const classification = rollupOf(runs);
  const counted = runs.flatMap(({ result }) => (result.counts ? [result.counts] : []));
  return {
    ...representative.result, classification, passed: classification === 'passed',
    output: runs.map(({ check, result }) => `[${formatCheckLabel(check)}]\n${result.output}`).join('\n\n'),
    durationMs: runs.reduce((sum, { result }) => sum + result.durationMs, 0),
    counts: counted.length === 0 ? null : { passed: counted.reduce((sum, c) => sum + c.passed, 0), failed: counted.reduce((sum, c) => sum + c.failed, 0) },
  };
}
