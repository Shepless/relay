// The project check on this computer: runs the project's checks (`execution/check-execution`) with the owner's
// parallel choice, records each run in `check_runs`, and keeps a run
// on the repository as the baseline of the commit it checked (what the `baseline` view shows). One run of the
// repository at a time: a caller that asks while one is running waits for that run's answer.
import { rmSync } from 'node:fs';
import { formatCheckLabel, type MachineNeed } from '@relay-v3/contract';
import { DomainEventsStore, readProjectChecks, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { rollupOf, type CheckResult, type ParallelRun, type RanCheck } from '../execution/check-execution';
import { triggerReceiver, type ProjectConnection } from '../events/listeners';
import { checkoutMismatch } from '../git/target-branch';
import { revParse } from '../git/git';
import type { Worktrees } from '../git/worktrees';
import type { Leased } from './containment';
import { randomUUID } from 'node:crypto';
import { needOf } from './machine-need';
import { placedChecks, runChecksHere, type CheckJobs, type PlacedCheckOptions } from './remote';

// Mandatory candidate checks never enter the command, lease or baseline paths below.
export { checkGuardrails } from './guard-service';

const RECORD_CHECK = `INSERT INTO check_runs (slice_id, dispatch_id, command, cwd, outcome, exit_code, classification, counts_known,
    passed, failed, duration_ms, output_hash, created_at, lease_wait_ms, cpu_budget, cpu_ms, peak_rss_mb, peak_procs, host_load_before,
    host_load_peak) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`;
const UPSERT_BASELINE = `INSERT INTO baselines (commit_id, check_run_id, outcome, failures_json, created_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (commit_id) DO UPDATE SET check_run_id = excluded.check_run_id, outcome = excluded.outcome,
    failures_json = excluded.failures_json, created_at = excluded.created_at`;

/** The project's check command, or null when none is set; each caller says in its own words what to do then. */
export function checkCommand(conn: SqlConnection): string | null {
  return readProjectChecks(conn)[0]?.command ?? null;
}

/** Where the owner's choice and the collisions seen are kept, in `standing_consents`. */
const PARALLEL_KEY = 'checks:parallel';
const READ_PARALLEL = 'SELECT value FROM standing_consents WHERE key = ?';
const WRITE_PARALLEL = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, 'Parallel subfolder checks', ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
/** Separate runs in which a folder failed side by side yet passed alone, before the project goes back to one at a time. */
const COLLISION_LIMIT = 2;

interface ParallelChecks {
  readonly enabled: boolean;
  readonly collisions: number;
}

/** As kept: `revision` counts the owner's choices, so a run begun before one never adds its collision after it. */
interface StoredParallel extends ParallelChecks {
  readonly revision: number;
}

function storedParallel(conn: SqlConnection): StoredParallel {
  const row = conn.prepare(READ_PARALLEL).get(PARALLEL_KEY) as { value: string } | undefined;
  return { enabled: true, collisions: 0, revision: 0, ...(row ? JSON.parse(row.value) as Partial<StoredParallel> : {}) };
}

/** Whether the project's subfolder checks run side by side (on until chosen or learnt otherwise). */
export function readParallelChecks(conn: SqlConnection): ParallelChecks {
  const { enabled, collisions } = storedParallel(conn);
  return { enabled, collisions };
}

function writeParallel(conn: SqlConnection, value: StoredParallel, at: number): void {
  conn.prepare(WRITE_PARALLEL).run(PARALLEL_KEY, JSON.stringify(value), at);
  conn.changed('standing_consents', PARALLEL_KEY);
}

/** The owner's choice; it starts the collision count afresh. */
export function setParallelChecks(conn: SqlConnection, enabled: boolean, at: number = Date.now()): void {
  conn.transaction(() => writeParallel(conn, { enabled, collisions: 0, revision: storedParallel(conn).revision + 1 }, at));
}

/** What `runChecks` asks, once its lease is granted, whether to run subfolder checks side by side: undefined for one at a time. */
export function parallelOf(conn: SqlConnection, now: () => number = Date.now): () => ParallelRun | undefined {
  return () => {
    const { enabled, revision } = storedParallel(conn);
    if (!enabled) return undefined;
    return {
      onCollision: () => conn.transaction(() => {
        const current = storedParallel(conn);
        if (current.revision !== revision) return;
        const collisions = current.collisions + 1;
        writeParallel(conn, { enabled: current.enabled && collisions < COLLISION_LIMIT, collisions, revision }, now());
      }),
    };
  };
}

/** Where a run's output is kept: as a blob, as the pipeline's `command` step keeps its own. */
export type CheckBlobs = BlobStore;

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
 * The one writer of a check run: keeps its output excerpt and full log in `blobs` and inserts its row, returning its id. It opens no
 * transaction of its own: the caller's holds it.
 */
export function insertCheckRun(conn: SqlConnection, blobs: Pick<BlobStore, 'put' | 'keepLog'>, run: CheckRun): number {
  const { result } = run;
  const { counts, telemetry: t } = result;
  const outputHash = result.output === '' ? null : blobs.put(result.output).hash;
  const { id } = conn.prepare(RECORD_CHECK).get(
    run.sliceId, run.dispatchId ?? null, run.command, run.cwd ?? '.', result.passed ? 'passed' : 'failed', result.exitCode, result.classification,
    counts ? 1 : 0, counts?.passed ?? 0, counts?.failed ?? 0, result.durationMs, outputHash, run.at,
    ...telemetryColumns(t),
  ) as { id: number };
  blobs.keepLog(id, result.logPath ?? null);
  conn.changed('check_runs', id);
  return id;
}

const TELEMETRY = ['leaseWaitMs', 'cpuBudget', 'cpuMs', 'peakRssMb', 'peakProcs', 'hostLoadBefore', 'hostLoadPeak'] as const;
/** A run's telemetry in `check_runs` column order (`lease_wait_ms` … `host_load_peak`), null where it was not measured. */
const telemetryColumns = (telemetry: CheckResult['telemetry']): (number | null)[] => TELEMETRY.map((key) => telemetry?.[key] ?? null);

/** A repository check with the overall result and each check's own result. */
export interface RepositoryCheck extends CheckResult {
  /** The first failing run, else the last. */
  readonly checkRunId: number;
  readonly checkedAt: number;
  readonly runs: readonly (RanCheck & { readonly checkRunId: number })[];
}

/** What lets a check go to another computer when the project's tools file asks for a machine this one is not. */
export interface CheckPlacement {
  /** A `test` lease for a check that needs `need`; `remote` lets it be granted on a worker. */
  readonly lease: (remote: boolean, need: MachineNeed) => Leased;
  readonly jobs: CheckJobs;
}

/** Longest a check sent to a worker with no step of its own may run before it is stopped. */
export const PLACED_TIMEOUT_MS = 60 * 60_000;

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
  /** Prepares the project's declared tools for the run, asked once its lease is granted; without it the checks see only the engine's environment. */
  readonly env?: () => Promise<Readonly<Record<string, string>>>;
  /** Sends the checks to a fitting worker when the project's committed tools file needs a machine this computer is not; without it they run here. */
  readonly placement?: CheckPlacement;
}

/** How a standalone check of `dir` prepares the project's declared tools, as a slice's checks do; without `worktrees`, it adds none. */
export function standaloneToolsEnv(worktrees: Pick<Worktrees, 'toolsEnv'> | undefined, dir: string, signal?: AbortSignal): NonNullable<RepositoryCheckOptions['env']> {
  return () => worktrees?.toolsEnv(dir, signal ? { signal } : {}) ?? Promise.resolve({});
}

/** The run of each repository now in flight, so a second caller waits for it rather than racing it in the same folder. */
const inFlight = new Map<string, Promise<RepositoryCheck>>();

/**
 * Only a stable checkout of the configured branch can change its baseline. A moved HEAD still
 * leaves the runs in history, but the call rejects so the caller can retry.
 */
export function checkRepository(conn: SqlConnection, repoDir: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const running = inFlight.get(repoDir);
  if (running !== undefined) return running;
  const run = checkOnce(conn, repoDir, options).finally(() => inFlight.delete(repoDir));
  inFlight.set(repoDir, run);
  return run;
}

/** Runs the checks on a worker when the project's tools file needs one and a placement exists, else here under the caller's lease. */
async function runPlaced(conn: SqlConnection, repoDir: string, options: RepositoryCheckOptions, placed: PlacedCheckOptions): Promise<RanCheck[]> {
  const need = options.placement ? needOf(conn) : undefined;
  if (!options.placement || !need) return runChecksHere(placed, options.lease ?? ((work) => work({ leaseId: null, budget: undefined, waitMs: 0 })));
  const { lease, jobs } = options.placement;
  const sent = await placedChecks(conn, randomUUID(), jobs, { ...placed, timeoutMs: PLACED_TIMEOUT_MS }, (remote) => lease(remote, need), () => undefined);
  sent.collision?.onCollision();
  return sent.ran;
}

async function checkOnce(conn: SqlConnection, repoDir: string, options: RepositoryCheckOptions): Promise<RepositoryCheck> {
  const { signal, now = Date.now } = options;
  const checks = readProjectChecks(conn);
  if (checks.length === 0) throw new Error('The project has no check command: set one in Project settings');
  // First-wake setup owns branch selection. Standalone checks use the engine default until then.
  const target = conn.prepare("SELECT coalesce(target_branch, 'main') AS branch FROM project_settings WHERE id = 1");
  const current = () => (target.get() as { branch: string }).branch;
  const branch = current();
  const snapshot = () => Promise.all([revParse(repoDir, 'HEAD'), checkoutMismatch(repoDir, branch)]);
  const [before, start] = await snapshot();
  const logDir = options.blobs.logStaging();
  let after: string, end: Awaited<ReturnType<typeof snapshot>>[1], at: number, runs: RepositoryCheck['runs'];
  try {
    const ran = await runPlaced(conn, repoDir, options, {
      checks, rootDir: repoDir, signal: signal ?? new AbortController().signal, env: options.env ?? (() => Promise.resolve({})), parallel: parallelOf(conn, now), logDir,
    });
    [after, end] = await snapshot();
    if (signal?.aborted === true) throw new Error('The check was stopped before it finished');
    at = now();
    runs = conn.transaction(() => ran.map((each) => ({
      ...each,
      checkRunId: insertCheckRun(conn, options.blobs, { sliceId: options.sliceId ?? null, command: each.check.command, cwd: each.check.cwd, result: each.result, at }),
    })));
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
  if (after !== before) throw new Error('Main moved while the tests ran: run them again');
  const { failing, representative, accepted } = selectResults(runs);
  if (accepted && start.checkoutMatchesTarget && end.checkoutMatchesTarget && current() === branch) {
    keepBaseline(conn, options.blobs, before, accepted, failing, at, { expected: branch, current });
  }
  return { ...whole(runs), checkRunId: representative.checkRunId, checkedAt: at, runs };
}

type RecordedCheck = RepositoryCheck['runs'][number];

function selectResults(runs: RepositoryCheck['runs']) {
  const failing = runs.filter(({ result }) => !result.passed);
  const representative = failing[0] ?? runs.at(-1)!;
  // A missing command cannot speak for the branch, even if it ran before a genuine failure.
  const accepted = failing.length ? failing.find(({ result }) => result.classification !== 'did_not_run') : representative;
  return { failing, representative, accepted };
}

type BaselineTriggers = {
  targets(kind: 'baseline_failed'): Parameters<DomainEventsStore['record']>[1];
};

function keepBaseline(conn: ProjectConnection, blobs: BlobStore, commit: string, accepted: RecordedCheck,
  failing: readonly RecordedCheck[], at: number, source: { expected: string; current(): string }): void {
  const failures = failing.map(({ check, result, checkRunId }) => ({
    cwd: check.cwd, command: check.command, checkRunId, exitCode: result.exitCode, classification: result.classification,
  }));
  const outcome = accepted.result.passed ? 'passed' : 'failed';
  const fact = {
    kind: `baseline.${outcome}` as const, subject: commit, occurrence: randomUUID(), occurredAt: at, schemaVersion: 1,
    payload: { commit, command: formatCheckLabel(accepted.check), exitCode: accepted.result.exitCode },
  };
  const events = new DomainEventsStore(conn, blobs);
  events.withPrepared(fact, source, record => conn.transaction(() => {
    conn.prepare(UPSERT_BASELINE).run(commit, accepted.checkRunId, outcome, JSON.stringify(failures), at);
    const receiver = conn[triggerReceiver]?.receiver;
    const triggers = receiver as (typeof receiver & BaselineTriggers) | undefined;
    record(outcome === 'failed' && triggers ? triggers.targets('baseline_failed') : []);
    // Invalidate by the stable commit key. The legacy row-ID listener must not fire the same trigger again.
    conn.changed('baselines', commit);
  }));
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
