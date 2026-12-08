// Lead's read-only look at any step dispatch of this project: a coordinated worker of its own or of another chat, or a
// pipeline slice / release step. It reads only `project.db` (and the blobs its rows name), each part through an index:
// the dispatch by its key, its session through `sessions_dispatch`, its transcript through `(session_id, ordinal)`, and its
// newest check runs through `check_runs_dispatch`. Nothing here writes: stopping and messaging stay with a worker's owner.
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import type { ChatReads } from '../views/chat-reads';
import type { Args } from './pipeline-tools';

/** How many items a page holds when the caller names no `limit`, and at most how many it ever holds. */
const WORKER_READ_PAGE = 50;
const WORKER_READ_MAX = 200;
/** At most how many check runs a read shows, newest first, and how much of each one's output it ends with. */
const CHECK_RUNS = 5;
const OUTPUT_TAIL = 4_096;

/** The dispatch, its run and what that run builds, by the dispatch's key. */
const DISPATCH = `SELECT d.id AS dispatchId, d.run_id AS runId, r.slice_id AS sliceId, r.release_id AS releaseId, d.step_name AS stepName,
  d.step_type AS stepType, d.role, d.attempt, d.runner_kind AS runner, d.model_id AS model, d.effort, d.state AS dispatchState,
  d.outcome, d.ended_at AS endedAt, d.verdict, d.failure_kind AS failureKind, d.last_error AS lastError, d.summary,
  d.findings_json AS findings FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?`;
/** The dispatch's newest session through `sessions_dispatch`; a worker one has the chat that started it. */
const SESSION = `SELECT id, parent_session_id AS parent FROM sessions WHERE dispatch_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`;
/** The dispatch's newest check runs through `check_runs_dispatch`, which keeps them in rowid order. */
const CHECKS = `SELECT id, command, outcome, classification, exit_code AS exitCode, counts_known AS countsKnown, passed, failed,
  duration_ms AS durationMs, lease_wait_ms AS leaseWaitMs, cpu_budget AS cpuBudget, cpu_ms AS cpuMs, peak_rss_mb AS peakRssMb,
  peak_procs AS peakProcs, host_load_before AS hostLoadBefore, host_load_peak AS hostLoadPeak, output_hash AS outputHash,
  created_at AS at FROM check_runs WHERE dispatch_id = ? ORDER BY id DESC LIMIT ${CHECK_RUNS}`;

interface DispatchRow {
  readonly dispatchId: string; readonly runId: string; readonly sliceId: string | null; readonly releaseId: string | null;
  readonly stepName: string; readonly stepType: string; readonly role: string | null; readonly attempt: number;
  readonly runner: string | null; readonly model: string | null; readonly effort: string | null; readonly dispatchState: string;
  readonly outcome: string | null; readonly endedAt: number | null; readonly verdict: string | null; readonly failureKind: string | null;
  readonly lastError: string | null; readonly summary: string | null; readonly findings: string | null;
}
type CheckRow = Record<string, unknown> & { readonly countsKnown: number; readonly outputHash: string | null };

/** A whole number of at least 1 under `key`, or `fallback` when it is not given. */
function wholeOf(args: Args, key: string, fallback: number | undefined): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`${key} must be a whole number of at least 1`);
  return value;
}

/** `limit` as asked, at most `WORKER_READ_MAX`. */
const readLimitOf = (args: Args): number => Math.min(wholeOf(args, 'limit', WORKER_READ_PAGE) ?? WORKER_READ_PAGE, WORKER_READ_MAX);

/** A findings column as it was kept; text that is not JSON as it is. */
function findingsOf(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return json;
  }
}

/** The end of a kept output, or null when none was kept or its blob has gone. */
function tailOf(blobs: Pick<BlobStore, 'read'>, hash: string | null): string | null {
  if (hash === null) return null;
  try {
    return blobs.read(hash).slice(-OUTPUT_TAIL);
  } catch {
    return null;
  }
}

interface WorkerReadPlaces {
  readonly conn: Pick<SqlConnection, 'prepare'>;
  readonly blobs: Pick<BlobStore, 'read'>;
  readonly reads: Pick<ChatReads, 'transcript'>;
}

/** A page of session `sessionId`'s transcript before `before` (the newest without it), and the cursor to the page before it. */
function pageOf(reads: WorkerReadPlaces['reads'], sessionId: string | undefined, args: Args) {
  if (sessionId === undefined) return { items: [], more: null };
  // `before` past every ordinal reads the newest page exactly, never more than `limit` items
  const page = reads.transcript(sessionId, wholeOf(args, 'before', undefined) ?? Number.MAX_SAFE_INTEGER, readLimitOf(args));
  return { items: page.items ?? [], more: page.more ? { before: page.oldestOrdinal ?? null } : null };
}

/** The dispatch's newest check runs, each with the end of its output and what it took. */
function checkRunsOf({ conn, blobs }: WorkerReadPlaces, dispatchId: string) {
  return (conn.prepare(CHECKS).all(dispatchId) as CheckRow[]).map(({ outputHash, countsKnown, ...check }) => ({
    ...check, countsKnown: countsKnown === 1, outputTail: tailOf(blobs, outputHash),
  }));
}

/** Dispatch `dispatchId` of this project as Lead reads it: what it is, how it ended, a page of its transcript and its checks. */
export function readDispatch(places: WorkerReadPlaces, dispatchId: string, args: Args) {
  readLimitOf(args); // a bad limit is refused even when there is no transcript to page
  const row = places.conn.prepare(DISPATCH).get(dispatchId) as DispatchRow | undefined;
  if (!row) throw new Error(`No dispatch ${dispatchId} in this project`);
  const session = places.conn.prepare(SESSION).get(dispatchId) as { id: string; parent: string | null } | undefined;
  const { runner, model, effort, dispatchState, outcome, endedAt, findings, ...meta } = row;
  return {
    ...meta,
    kind: session?.parent ? 'worker' : 'pipeline',
    sessionId: session?.id ?? null,
    route: runner === null && model === null ? null : { runner, model, effort },
    state: endedAt === null ? 'running' : outcome ?? dispatchState,
    findings: findingsOf(findings),
    ...pageOf(places.reads, session?.id, args),
    checkRuns: checkRunsOf(places, dispatchId),
  };
}
