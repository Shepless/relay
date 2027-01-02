// Lead's read-only look at any step dispatch of this project: a coordinated worker of its own or of another chat, or a
// pipeline slice / release step. Any other chat reads only the playbook runs it owns. It reads only `project.db` (and the blobs its rows name), each part through an index:
// the dispatch by its key, its session through `sessions_dispatch`, its transcript through `(session_id, ordinal)`, and its
// newest check runs through `check_runs_dispatch`. Nothing here writes: stopping and messaging stay with a worker's owner.
import type { DispatchId, RpcHandlerMap } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { ownsPlaybookRun } from '../pipeline/session-context';
import { ChatReads } from '../views/chat-reads';
import { limitOf, transcriptPage } from './paging';
import { idOf, optionalId, type Args } from './pipeline-tools';
import type { ToolHandler } from './server';

/** At most how many check runs a read shows, newest first, and how much of each one's output it ends with (`tests_run` reads a full log by id). */
/** A multi-check step keeps one run per check, so a read shows as many as the efficiency waterfall does. */
const CHECK_RUNS = 20;
const OUTPUT_TAIL = 4_096;

/** The dispatch, its run and what that run builds, by the dispatch's key. */
const DISPATCH = `SELECT d.id AS dispatchId, d.run_id AS runId, r.slice_id AS sliceId, r.release_id AS releaseId, d.step_name AS stepName,
  d.step_type AS stepType, d.role, d.attempt, d.runner_kind AS runner, d.model_id AS model, d.effort, d.state AS dispatchState,
  d.outcome, d.ended_at AS endedAt, d.verdict, d.failure_kind AS failureKind, d.last_error AS lastError, d.summary,
  d.findings_json AS findings FROM step_dispatches AS d JOIN runs AS r ON r.id = d.run_id WHERE d.id = ?`;
/** Every dispatch of a run, oldest first, by `run_id`; a parallel lane carries its place in `config_json`. */
const RUN_LANES = `SELECT id AS dispatchId, step_name AS step, json_extract(config_json, '$.lane') AS lane, runner_kind AS runner,
  model_id AS model, state, outcome, ended_at AS endedAt FROM step_dispatches WHERE run_id = ? ORDER BY rowid`;
/** The dispatch's newest session through `sessions_dispatch`; a worker one has the chat that started it. */
const SESSION = `SELECT id, parent_session_id AS parent FROM sessions WHERE dispatch_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`;
/** The dispatch's newest check runs through `check_runs_dispatch`, which keeps them in rowid order. */
const CHECKS = `SELECT id, command, cwd, outcome, classification, exit_code AS exitCode, counts_known AS countsKnown, passed, failed,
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
  /** The procedure the owner's window reads a step's handoff through. */
  readonly pipeline: Pick<RpcHandlerMap, 'pipeline.dispatchHandoff'>;
}

/** The dispatch's newest check runs, each with the end of its output and what it took. */
function checkRunsOf({ conn, blobs }: WorkerReadPlaces, dispatchId: string) {
  return (conn.prepare(CHECKS).all(dispatchId) as CheckRow[]).map(({ outputHash, countsKnown, ...check }) => ({
    ...check, countsKnown: countsKnown === 1, outputTail: tailOf(blobs, outputHash),
  }));
}

/** Dispatch `dispatchId` of this project as Lead reads it: what it is, how it ended, a page of its transcript and its checks. */
async function readDispatch(places: WorkerReadPlaces, dispatchId: string, args: Args) {
  limitOf(args); // a bad limit is refused even when there is no transcript to page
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
    ...(session === undefined ? { items: [], more: null } : transcriptPage(places.reads, session.id, args)),
    checkRuns: checkRunsOf(places, dispatchId),
    ...(args.includeHandoff === true ? { handoff: await places.pipeline['pipeline.dispatchHandoff']({ dispatchId: dispatchId as DispatchId }) } : {}),
  };
}

/** The dispatches of run `runId` as a plain list: Lead reads any one of them with its `dispatchId`. */
function readRun(conn: Pick<SqlConnection, 'prepare'>, runId: string) {
  const rows = conn.prepare(RUN_LANES).all(runId) as { dispatchId: string; step: string; lane: number | null; runner: string | null; model: string | null; state: string; outcome: string | null; endedAt: number | null }[];
  if (rows.length === 0) throw new Error('That run has no dispatches in this project');
  return {
    runId,
    dispatches: rows.map(({ dispatchId, step, lane, runner, model, state, outcome, endedAt }) => ({
      dispatchId, step, lane: lane === null ? null : lane + 1, runner, model, state: endedAt === null ? 'running' : outcome ?? state,
    })),
  };
}

const RUN_OF = 'SELECT run_id AS runId FROM step_dispatches WHERE id = ?';

/** `worker_read`: read-only; Lead reads any dispatch of this project, whoever started it, another chat only its own playbooks'. */
export function workerReadTool({ conn, blobs, pipeline }: { readonly conn: SqlConnection; readonly blobs: BlobStore; readonly pipeline: WorkerReadPlaces['pipeline'] }): ToolHandler {
  const reads = new ChatReads(conn, (hash) => blobs.read(hash));
  return async (args, caller) => {
    const mustOwn = (id: string | undefined): void => {
      if (caller.role !== 'lead' && (id === undefined || !ownsPlaybookRun(conn, id, caller.sessionId))) {
        throw new Error('This chat can only read workflow runs it started');
      }
    };
    const runId = optionalId(args, 'runId', 'run');
    if (runId === undefined) {
      const dispatchId = idOf(args, 'dispatchId', 'dispatch');
      mustOwn((conn.prepare(RUN_OF).get(dispatchId) as { runId: string } | undefined)?.runId);
      return readDispatch({ conn, blobs, reads, pipeline }, dispatchId, args);
    }
    if (args.dispatchId !== undefined) throw new Error('give either dispatchId or runId, not both');
    mustOwn(runId);
    return readRun(conn, runId);
  };
}
