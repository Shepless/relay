// The project check: runs the project's check command in a folder, records each run in `check_runs`, and keeps a run
// on the repository as the baseline of the commit it checked (what the `baseline` view shows). One run of the
// repository at a time: a caller that asks while one is running waits for that run's answer.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { revParse } from '../git/git';
import type { Leased } from './containment';
import { runCommand, type CommandResult } from './run-command';

/**
 * How one run of the project check ended: its exit, how it is classified, its counts, its output and how long it took,
 * and (when measured) its lease wait, CPU budget and what its process tree used.
 */
export type CheckResult = Pick<CommandResult, 'passed' | 'output' | 'durationMs' | 'exitCode' | 'signal' | 'classification' | 'counts'>
  & Partial<Pick<CommandResult, 'telemetry'>>;

/**
 * Runs `command` through the shared runner in `cwd`; `signal` kills its whole process group. Under `lease`, it waits for
 * a `test` lease and runs contained by its budget. Resolves however it exits (a refused lease rejects).
 */
export function runCheck(command: string, cwd: string, signal?: AbortSignal, lease?: Leased): Promise<CheckResult> {
  if (lease === undefined) return runCommand({ command, cwd, signal, checkDeps: true });
  return lease(({ budget, waitMs }) => runCommand({ command, cwd, signal, checkDeps: true, budget, leaseWaitMs: waitMs }), signal);
}

const CHECK_COMMAND = 'SELECT check_command AS command FROM project_settings WHERE id = 1';
const RECORD_CHECK = `INSERT INTO check_runs (slice_id, dispatch_id, command, outcome, exit_code, classification, counts_known,
    passed, failed, duration_ms, output_hash, created_at, lease_wait_ms, cpu_budget, cpu_ms, peak_rss_mb, peak_procs, host_load_before,
    host_load_peak) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;
const UPSERT_BASELINE = `INSERT INTO baselines (commit_id, check_run_id, outcome, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (commit_id) DO UPDATE SET check_run_id = excluded.check_run_id, outcome = excluded.outcome, created_at = excluded.created_at
  RETURNING id`;

/** The project's check command, or null when none is set; each caller says in its own words what to do then. */
export function checkCommand(conn: SqlConnection): string | null {
  const command = (conn.prepare(CHECK_COMMAND).get() as { command: string | null }).command;
  return command === null || command.trim() === '' ? null : command;
}

/** Where a run's output is kept: as a blob, as the pipeline's `command` step keeps its own. */
export type CheckBlobs = Pick<BlobStore, 'put'>;

/** One check run as `check_runs` keeps it: whose it is (a slice's, a step's, or the project's), what ran and how it ended. */
export interface CheckRun {
  readonly sliceId: string | null;
  /** The `command` step that ran it, when one did. */
  readonly dispatchId?: string;
  readonly command: string;
  readonly result: CheckResult;
  readonly at: number;
}

/**
 * The one writer of a check run: keeps its output in `blobs` and inserts its row, returning its id. It opens no
 * transaction of its own, so the caller's (which may do more in it) holds it; `recordCheck` is the one that stands alone.
 */
export function insertCheckRun(conn: SqlConnection, blobs: CheckBlobs, run: CheckRun): number {
  const { result } = run;
  const { counts, telemetry: t } = result;
  const outputHash = result.output === '' ? null : blobs.put(result.output).hash;
  const { id } = conn.prepare(RECORD_CHECK).get(
    run.sliceId, run.dispatchId ?? null, run.command, result.passed ? 'passed' : 'failed', result.exitCode, result.classification,
    counts ? 1 : 0, counts?.passed ?? 0, counts?.failed ?? 0, result.durationMs, outputHash, run.at,
    ...telemetryColumns(t),
  ) as { id: number };
  conn.changed('check_runs', id);
  return id;
}

const TELEMETRY = ['leaseWaitMs', 'cpuBudget', 'cpuMs', 'peakRssMb', 'peakProcs', 'hostLoadBefore', 'hostLoadPeak'] as const;
/** A run's telemetry in `check_runs` column order (`lease_wait_ms` … `host_load_peak`), null where it was not measured. */
const telemetryColumns = (telemetry: CheckResult['telemetry']): (number | null)[] => TELEMETRY.map((key) => telemetry?.[key] ?? null);

/** Writes one check run in its own transaction and returns its id. */
export function recordCheck(conn: SqlConnection, blobs: CheckBlobs, run: CheckRun): number {
  return conn.transaction(() => insertCheckRun(conn, blobs, run));
}

/** A run of the check on the repository: its result, its `check_runs` id, and when it was kept. */
export interface RepositoryCheck extends CheckResult {
  readonly checkRunId: number;
  readonly checkedAt: number;
}

interface RepositoryCheckOptions {
  /** Whose check this is (a merged slice's), or null for the project. */
  readonly sliceId?: string | null;
  /** Stops the run: nothing is recorded and the call rejects. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** Where the run's output is kept. */
  readonly blobs: CheckBlobs;
  /** Runs the check under a `test` lease, contained by its budget; without it the check runs unleased. */
  readonly lease?: Leased;
}

/** The run of each repository now in flight, so a second caller waits for it rather than racing it in the same folder. */
const inFlight = new Map<string, Promise<RepositoryCheck>>();

/**
 * Runs `command` on the repository as it is, records the run and keeps it as the baseline of the commit it checked.
 * When `HEAD` moved while it ran (a merge landed), the run is recorded but no baseline is kept, and the call rejects.
 */
export function checkRepository(conn: SqlConnection, repoDir: string, command: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const running = inFlight.get(repoDir);
  if (running !== undefined) return running;
  const run = checkOnce(conn, repoDir, command, options).finally(() => inFlight.delete(repoDir));
  inFlight.set(repoDir, run);
  return run;
}

async function checkOnce(conn: SqlConnection, repoDir: string, command: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const { signal, now = Date.now } = options;
  const before = await revParse(repoDir, 'HEAD');
  const result = await runCheck(command, repoDir, signal, options.lease);
  if (signal?.aborted === true) throw new Error('The check was stopped before it finished');
  const at = now();
  const checkRunId = recordCheck(conn, options.blobs, { sliceId: options.sliceId ?? null, command, result, at });
  if ((await revParse(repoDir, 'HEAD')) !== before) throw new Error('Main moved while the tests ran: run them again');
  // A check that could not run says nothing about the commit: its baseline stays as it was.
  if (result.classification === 'did_not_run') return { ...result, checkRunId, checkedAt: at };
  conn.transaction(() => {
    const { id } = conn.prepare(UPSERT_BASELINE).get(before, checkRunId, result.passed ? 'passed' : 'failed', at) as { id: number };
    conn.changed('baselines', id);
  });
  return { ...result, checkRunId, checkedAt: at };
}
