// The project check: runs the project's check command in a folder (separate subfolders side by side when allowed),
// records each run in `check_runs`, and keeps a run
// on the repository as the baseline of the commit it checked (what the `baseline` view shows). One run of the
// repository at a time: a caller that asks while one is running waits for that run's answer.
import { formatCheckLabel, type ProjectCheck } from '@relay-v3/contract';
import { readProjectChecks, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { revParse } from '../git/git';
import { checkBudget, parseCpuSet, partitionCpuSet, type LeaseGrant, type Leased, type ResourceBudget } from './containment';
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

interface ParallelRun {
  /** Called once for a run in which a folder failed while another was running and then passed on its own. */
  readonly onCollision: () => void;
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
    // `.native` also settles letter case where the disk ignores it (macOS), so one folder has one path.
    const root = realpathSync.native(rootDir);
    const real = realpathSync.native(dir);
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
  /** Asked once the lease is granted: its answer runs separate subfolders' checks side by side; without one they run in turn. */
  readonly parallel?: (() => ParallelRun | undefined) | undefined;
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
 * Runs `checks` under one lease, each in its own folder. The root checks run first and stop at a failure (nothing after
 * it is run or reported); a name one of them turns into the root's is a root check too. Then the subfolders' checks run one after another, or, with `parallel` and two or more folders
 * and processors, each folder's in turn beside the other folders', the lease's processors shared out; there a failure
 * never hides the next check's, and a check whose folder is not (or no longer) the one it was placed by waits until the
 * rest are done, so no two ever run in one folder at once. A folder that failed beside another is tried once more alone, only to learn whether they
 * collided: its first result stands. They stop when the signal aborts or the shared `timeoutMs` runs out; a folder that
 * is missing or leaves the repository is `did_not_run` without spawning. The lease wait is kept with one check only, so
 * summing it never counts it twice. Results come back in the order of `checks`.
 */
export function runChecks(options: RunChecksOptions): Promise<RanCheck[]> {
  const work = (grant: Pick<LeaseGrant, 'budget' | 'waitMs'>): Promise<RanCheck[]> => runWithList(options, grant);
  return options.lease === undefined ? work({ budget: undefined, waitMs: 0 }) : options.lease(work, options.signal);
}

async function runWithList(options: RunChecksOptions, grant: Pick<LeaseGrant, 'budget' | 'waitMs'>): Promise<RanCheck[]> {
  const changed = validChangedFiles(options.changedFiles);
  const listDir = changed && options.checks.some(({ command }) => command.includes(CHANGED_FILES_ENV)) ? mkdtempSync(join(tmpdir(), 'relay-changed-')) : undefined;
  try {
    if (listDir && changed) writeFileSync(join(listDir, 'files'), changed.join('\0'));
    return await runEach(options, grant, listDir && join(listDir, 'files'));
  } finally {
    if (listDir) rmSync(listDir, { recursive: true, force: true });
  }
}

/** A check with its place in the list. */
interface Entry {
  readonly check: ProjectCheck;
  readonly index: number;
  /** The real folder it was placed in a lane by; it runs beside others only while its name still leads there. */
  readonly target?: string;
}

type Ran = Entry & RanCheck;
type Folder = ReturnType<typeof resolveCheckCwd>;

/** What every check of one run shares. */
interface Shared {
  readonly options: RunChecksOptions;
  readonly deadline: number | undefined;
  readonly listFile: string | undefined;
  /** The lease wait, given to whichever check asks first. */
  readonly takeWait: () => number;
}

interface Sequence {
  readonly budget: ResourceBudget | undefined;
  /** Notes which checks' processes ran at the same time. */
  readonly overlaps?: Overlaps;
  /** A second, diagnostic run: it stops at a failure and its logs are kept apart from the first run's. */
  readonly probe?: boolean;
}

async function runEach(options: RunChecksOptions, grant: Pick<LeaseGrant, 'budget' | 'waitMs'>, listFile: string | undefined): Promise<RanCheck[]> {
  const { timeoutMs, now = Date.now } = options;
  const parallel = options.parallel?.();
  let wait = grant.waitMs;
  const shared: Shared = {
    options, listFile, deadline: timeoutMs === undefined ? undefined : now() + timeoutMs,
    takeWait: () => { const taken = wait; wait = 0; return taken; },
  };
  const { ran, folders } = await runRoot(shared, options.checks.map((check, index) => ({ check, index })), grant.budget);
  ran.push(...await runFolders(shared, folders, grant.budget, parallel));
  return ran.sort((a, b) => a.index - b.index).map(({ check, result }) => ({ check, result }));
}

/**
 * Runs the checks of the repository root (by name or through a symlink) in turn and answers the `folders` checks left,
 * none after a failure. Each is picked by where its name leads now, since the one before it may have moved a link.
 */
async function runRoot(shared: Shared, entries: readonly Entry[], budget: ResourceBudget | undefined): Promise<{ ran: Ran[]; folders: readonly Entry[] }> {
  const ran: Ran[] = [];
  let left = entries;
  for (;;) {
    const next = firstOfRoot(shared.options.rootDir, left);
    if (next === undefined) return { ran, folders: left };
    const { result } = await runOne(shared, { budget }, next.entry, next.folder);
    ran.push({ ...next.entry, result });
    if (!result.passed) return { ran, folders: [] };
    left = left.filter((entry) => entry !== next.entry);
  }
}

function firstOfRoot(rootDir: string, entries: readonly Entry[]): { entry: Entry; folder: Folder } | undefined {
  for (const entry of entries) {
    const folder = resolveCheckCwd(rootDir, entry.check.cwd);
    if (folder.ok && folder.dir === folder.root) return { entry, folder };
  }
  return undefined;
}

/**
 * The subfolder checks grouped by the folder they really run in, so two names of one folder never run at once; `unplaced`
 * are those whose folder is not there (yet).
 */
function lanesOf(rootDir: string, entries: readonly Entry[]): { lanes: Entry[][]; unplaced: Entry[] } {
  const lanes = new Map<string, Entry[]>();
  const unplaced: Entry[] = [];
  for (const entry of entries) {
    const folder = resolveCheckCwd(rootDir, entry.check.cwd);
    if (!folder.ok) {
      unplaced.push(entry);
      continue;
    }
    const placed = { ...entry, target: folder.dir };
    const lane = lanes.get(folder.dir);
    if (lane) lane.push(placed);
    else lanes.set(folder.dir, [placed]);
  }
  return { lanes: [...lanes.values()], unplaced };
}

/** Runs `entries` in turn. At one whose name no longer leads to its `target` it stops: that one and the rest are `moved`. */
async function runSequence(shared: Shared, entries: readonly Entry[], sequence: Sequence): Promise<{ ran: Ran[]; moved: readonly Entry[] }> {
  const ran: Ran[] = [];
  for (const [at, entry] of entries.entries()) {
    const folder = resolveCheckCwd(shared.options.rootDir, entry.check.cwd);
    if (entry.target !== undefined && !(folder.ok && folder.dir === entry.target)) return { ran, moved: entries.slice(at) };
    const { result, last } = await runOne(shared, sequence, entry, folder);
    ran.push({ ...entry, result });
    if (last || (sequence.probe === true && !result.passed)) break;
  }
  return { ran, moved: [] };
}

/** Which checks were running at the same time as which, by index. */
class Overlaps {
  private readonly running = new Set<number>();
  private readonly peers = new Map<number, Set<number>>();

  /** Notes that `index` started beside whatever is running; the answer notes its end. */
  start(index: number): () => void {
    this.peers.set(index, new Set(this.running));
    for (const peer of this.running) this.peers.get(peer)?.add(index);
    this.running.add(index);
    return () => { this.running.delete(index); };
  }

  of(index: number): ReadonlySet<number> {
    return this.peers.get(index) ?? new Set();
  }
}

/** Slot `slot`'s part of `total` split `count` ways, the remainder shared out as `partitionCpuSet` shares its CPUs. */
const shareOf = (total: number, slot: number, count: number): number => Math.floor(((slot + 1) * total) / count) - Math.floor((slot * total) / count);

/**
 * The budget each side-by-side slot runs under: the lease's processors split into disjoint pins and matching worker caps
 * (and its memory evenly), so together they stay within it. Fewer slots than `lanes` when there are fewer processors.
 */
function laneBudgets(budget: ResourceBudget | undefined, lanes: number): (ResourceBudget | undefined)[] {
  const { cpuCores, cpuSet, memoryMb } = checkBudget(budget);
  const wanted = Math.min(lanes, cpuCores ?? lanes);
  const pins = cpuSet === undefined ? undefined : partitionCpuSet(cpuSet, wanted);
  const count = pins?.length ?? wanted;
  return Array.from({ length: count }, (_, slot) => {
    if (budget === undefined) return undefined;
    const pin = pins?.[slot];
    const share = cpuCores === undefined ? undefined : shareOf(cpuCores, slot, count);
    const pinned = pin === undefined ? undefined : parseCpuSet(pin)?.length;
    const cores = pinned === undefined ? share : Math.min(pinned, share ?? pinned);
    return {
      ...budget,
      ...(pin === undefined ? {} : { cpuSet: pin }),
      ...(cores === undefined ? {} : { cpuCores: cores }),
      ...(memoryMb === undefined ? {} : { memoryMb: Math.max(1, shareOf(memoryMb, slot, count)) }),
    };
  });
}

/** The subfolders' checks: in turn, or side by side when `parallel` allows it and there are folders and processors for two. */
async function runFolders(shared: Shared, entries: readonly Entry[], budget: ResourceBudget | undefined, parallel: ParallelRun | undefined): Promise<Ran[]> {
  // Grouped only now: a root check may have made the folders.
  const { lanes, unplaced } = parallel === undefined ? { lanes: [], unplaced: [] } : lanesOf(shared.options.rootDir, entries);
  const budgets = lanes.length < 2 ? [] : laneBudgets(budget, lanes.length);
  if (parallel === undefined || budgets.length < 2) return (await runSequence(shared, entries, { budget })).ran;
  const overlaps = new Overlaps();
  const done: Ran[][] = [];
  const waiting: Entry[] = [...unplaced];
  let next = 0;
  const slots = await Promise.allSettled(budgets.map(async (slot) => {
    while (next < lanes.length) {
      const lane = next++;
      const { ran, moved } = await runSequence(shared, lanes[lane]!, { budget: slot, overlaps });
      done[lane] = ran;
      waiting.push(...moved);
    }
  }));
  const thrown = slots.find((slot) => slot.status === 'rejected');
  if (thrown) throw thrown.reason;
  // Nothing runs beside these any more, so each runs wherever its name leads by now.
  const inTurn = waiting.sort((a, b) => a.index - b.index).map(({ check, index }) => ({ check, index }));
  const { ran: late } = await runSequence(shared, inTurn, { budget });
  if (await collided(shared, done, overlaps, budget)) parallel.onCollision();
  return [...done.flat(), ...late];
}

/**
 * Whether a folder failed only because another ran beside it: run again alone, it passes. Only a folder whose first
 * failure overlapped a check that really ran is tried (its later failures may just follow from that one); one whose name
 * leads elsewhere by now proves nothing.
 */
async function collided(shared: Shared, done: readonly (readonly Ran[])[], overlaps: Overlaps, budget: ResourceBudget | undefined): Promise<boolean> {
  const executed = new Set(done.flat().filter(({ result }) => result.classification !== 'did_not_run').map(({ index }) => index));
  for (const ran of done) {
    const failure = ran.find(({ result }) => !result.passed);
    if (!failure || !executed.has(failure.index) || ![...overlaps.of(failure.index)].some((peer) => executed.has(peer))) continue;
    const alone = await runSequence(shared, ran, { budget, probe: true });
    if (alone.moved.length === 0 && alone.ran.every(({ result }) => result.passed)) return true;
  }
  return false;
}

/** One check's run in `folder`, and whether the checks after it are not to run (the stop or the shared time budget ended them). */
async function runOne(
  { options, deadline, listFile, takeWait }: Shared, { budget, probe, overlaps }: Sequence, { check, index }: Entry, folder: Folder,
): Promise<{ result: RanCheck['result']; last: boolean }> {
  const { signal, idleTimeoutMs, onOutput, now = Date.now } = options;
  // The first check always asks the runner, which says why a stopped run did not start; later ones are ruled here.
  if (index > 0 && signal?.aborted === true) return { result: notRun('did_not_run', 'The command was stopped before it started'), last: true };
  const remaining = deadline === undefined ? undefined : deadline - now();
  if (remaining !== undefined && remaining <= 0) return { result: notRun('timed_out', 'The time for the checks ran out before this one started'), last: true };
  if (!folder.ok) return { result: notRun('did_not_run', folder.reason), last: false };
  const result = await runCommand({
    command: check.command, cwd: folder.dir, repoRoot: folder.root, checkDeps: true, signal, budget, leaseWaitMs: takeWait(),
    ...(overlaps === undefined ? {} : { onLaunch: () => overlaps.start(index) }),
    ...logAt(options.logDir, index, probe),
    ...listEnv(check, listFile),
    ...limitsOf(remaining, idleTimeoutMs, onOutput),
  });
  return { result, last: result.classification === 'timed_out' && deadline !== undefined && now() >= deadline };
}

/** Where the check at `index` keeps its log, when the run keeps any; a diagnostic second run (`probe`) has its own. */
const logAt = (logDir: string | undefined, index: number, probe: boolean | undefined): Pick<CommandOptions, 'logPath'> =>
  (logDir === undefined ? {} : { logPath: join(logDir, `check-${index}${probe === true ? '-alone' : ''}.log`) });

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
  const ran = await runChecks({ checks, rootDir: repoDir, lease: options.lease, signal, parallel: parallelOf(conn, now) });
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
