// Lead's tools over git and Relay's own health: what git holds and tidying it
// (only copies Relay made, only stashes by name, a first commit only where there is none), what the steps cost with
// suggestions for spending less from the efficiency rollups, and what Relay noticed going wrong.
import { latestBaseline } from '../views/baseline';
import { RPC_CATALOG, type RpcHandlerMap, type RpcInput } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { existsSync } from 'node:fs';
import { currentBranch, gitTest, runGit } from '../git/git';
import type { Worktree, Worktrees } from '../git/worktrees';
import { DEFAULT_IDLE_TIMEOUT_MS, effectiveDeadlines, findExpiredDispatches, isPidAlive } from '../pipeline/watchdog';
import { priorityInbox } from '../views/inbox';
import { projectHandlers } from '../views/project-handlers';
import { readActiveDispatches } from './active-dispatches';
import { optionalId, optionalText, text, type HostCall } from './pipeline-tools';
import type { ToolParts } from './actions';
import type { ToolHandler } from './server';

interface OpsToolPlaces {
  readonly conn: SqlConnection;
  /** Where `efficiency_report` opens a long command or file name; without it, a report listing one is refused. */
  readonly blobs?: Pick<BlobStore, 'read'>;
  readonly repoDir: string;
  /** The project's copies: `git_tidy` removes one only through them, so its row and branch go too. */
  readonly worktrees: Pick<Worktrees, 'remove'>;
  readonly host: HostCall;
  /** The owner's own `git.diff`, which `git_status` reads a diff through. */
  readonly procedures: Pick<RpcHandlerMap, 'git.diff'>;
  readonly now?: () => number;
}

const STASH = /^stash@\{\d+\}$/;
/** At most this many `git status` lines are answered. */
const STATUS_LINES = 200;

const LIVE_COPIES = "SELECT id, run_id AS runId, kind, path, branch, state FROM worktrees WHERE removed_at IS NULL AND kind = 'build'";
const COPY = "SELECT id, run_id AS runId, kind, path, branch, base_commit AS baseCommit, state FROM worktrees WHERE id = ? AND kind = 'build' AND removed_at IS NULL";
const SLICE_COPY = `SELECT w.id, w.run_id AS runId, w.kind, w.path, w.branch, w.base_commit AS baseCommit, w.state
  FROM runs AS r JOIN worktrees AS w ON w.run_id = r.id
  WHERE r.slice_id = ? AND w.kind = 'build' AND w.removed_at IS NULL ORDER BY r.created_at DESC LIMIT 1`;
const RUN_BUSY = 'SELECT 1 FROM step_dispatches WHERE run_id = ? AND ended_at IS NULL LIMIT 1';
const HELD = `SELECT id, title, hold_code AS holdCode, hold_message AS holdMessage, hold_since AS holdSince FROM slices
  WHERE hold_code IS NOT NULL ORDER BY hold_code, updated_at LIMIT 50`;
const DISMISSED = "SELECT value FROM standing_consents WHERE key = 'health:dismissedAt'";
const DISMISS = `INSERT INTO standing_consents (key, label, value, created_at) VALUES ('health:dismissedAt', 'Relay health dismissed', ?1, ?2)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const ACTIVE_PROCESSES = `SELECT p.pid, p.kind, p.dispatch_id AS dispatchId, p.session_id AS sessionId, p.command, p.started_at AS startedAt,
  d.ended_at AS dispatchEndedAt, s.state AS sessionState
  FROM active_processes AS p
  LEFT JOIN step_dispatches AS d ON d.id = p.dispatch_id
  LEFT JOIN sessions AS s ON s.id = p.session_id
  ORDER BY p.started_at`;
const RUNNING_TURNS = `SELECT t.id, t.session_id AS sessionId, t.dispatch_id AS dispatchId, t.ordinal, t.created_at AS createdAt, t.started_at AS startedAt,
  s.state AS sessionState, d.ended_at AS dispatchEndedAt, d.config_json AS dispatchConfig
  FROM turns AS t
  JOIN sessions AS s ON s.id = t.session_id
  LEFT JOIN step_dispatches AS d ON d.id = t.dispatch_id
  WHERE t.state = 'running' ORDER BY t.created_at LIMIT 50`;
const UNSCHEDULED_ACTIVE_SLICES = `SELECT s.id, s.title, s.current_step AS currentStep, s.updated_at AS updatedAt
  FROM slices AS s
  LEFT JOIN pipeline_runtime AS pr ON pr.slice_id = s.id
  WHERE s.state = 'active' AND s.hold_code IS NULL AND pr.next_retry_at IS NULL AND pr.merge_queue_seq IS NULL
    AND NOT EXISTS (SELECT 1 FROM runs AS r JOIN step_dispatches AS d ON d.run_id = r.id WHERE r.slice_id = s.id AND r.ended_at IS NULL AND d.ended_at IS NULL)
  ORDER BY s.updated_at LIMIT 50`;
// A pairing workspace (`pair-<session>`) belongs to its conversation until the owner discards it, so it is never a leak or a tidy-up target.
const pairingCopy = (id: string) => `SELECT 1 FROM worktree_sessions WHERE discarded_at IS NULL
  AND ${id} GLOB 'pair-*' AND session_id = substr(${id}, length('pair-') + 1)`;
// A stopped slice's run is closed but waits for its retry in the same copy, so that copy is kept, not leaked.
const BUILD_WORKTREES = `SELECT w.id, w.run_id AS runId, w.path, w.branch, w.state, w.created_at AS createdAt,
    m.id IS NOT NULL AS activeMilestone,
    CASE WHEN r.state = 'stopped' AND s.state = 'active' AND s.hold_code = 'stopped' THEN NULL ELSE r.ended_at END AS runEndedAt
  FROM worktrees AS w LEFT JOIN runs AS r ON r.id = w.run_id LEFT JOIN slices AS s ON s.id = r.slice_id
  LEFT JOIN milestones AS m ON w.id GLOB 'milestone-*' AND m.id = substr(w.id, length('milestone-') + 1)
    AND m.archived_at IS NULL AND (m.branch_name = w.branch OR m.pr_state = 'open')
  WHERE w.kind = 'build' AND w.removed_at IS NULL AND NOT EXISTS (${pairingCopy('w.id')}) ORDER BY w.created_at LIMIT 50`;
const STALE_RUN_MS = 10 * 60_000;
const OPEN_RUNS = `SELECT r.id, r.slice_id AS sliceId, r.objective, r.state, r.created_at AS createdAt, r.updated_at AS updatedAt,
  (SELECT count(*) FROM step_dispatches AS d WHERE d.run_id = r.id AND d.ended_at IS NULL) AS activeDispatches,
  (SELECT max(d.ended_at) FROM step_dispatches AS d WHERE d.run_id = r.id) AS lastDispatchEndedAt
  FROM runs AS r
  LEFT JOIN slices AS s ON s.id = r.slice_id
  WHERE r.ended_at IS NULL
    AND r.state NOT IN ('completed', 'failed', 'stopped', 'cancelled')
    AND (r.slice_id IS NULL OR (s.state NOT IN ('completed', 'released') AND coalesce(s.hold_code, '') <> 'stopped'))
  ORDER BY r.created_at LIMIT 50`;

export function opsTools(places: OpsToolPlaces): ToolParts {
  const { conn, repoDir } = places;
  const now = places.now ?? Date.now;
  const efficiency = projectHandlers(conn, now, places.blobs);

  const diffOf = (args: Parameters<ToolHandler>[0]) => {
    const { sliceId, releaseId, milestoneId, path, includeTree, fullFile, startLine } = args;
    const schema = RPC_CATALOG['git.diff'].input;
    if (milestoneId !== undefined && args.target !== 'milestone') throw new Error('milestoneId needs target milestone');
    // A named target reads a checkout: the working tree, or a milestone's.
    if (args.target !== undefined) {
      if (sliceId !== undefined || releaseId !== undefined) throw new Error('A target diff cannot take sliceId or releaseId');
      return places.procedures['git.diff'](schema.parse({ target: args.target, ...(milestoneId === undefined ? {} : { milestoneId }), path, includeTree, fullFile, startLine }));
    }
    if (includeTree !== undefined) throw new Error('includeTree needs a target');
    if (releaseId === undefined && sliceId === undefined) throw new Error('includeDiff needs a sliceId');
    const target = releaseId === undefined ? { target: 'slice', sliceId, fullFile } : { target: 'release', releaseId, fullFile };
    return places.procedures['git.diff'](schema.parse({ ...target, path, startLine }));
  };

  /** Whether the call asks for a diff rather than a status. */
  const asksDiff = (args: Parameters<ToolHandler>[0]) =>
    [args.target, args.milestoneId, args.includeTree, args.fullFile, args.startLine, args.releaseId].some((value) => value !== undefined) || args.includeDiff === true;

  const gitStatus: ToolHandler = async (args) => {
    const sliceId = optionalId(args, 'sliceId', 'slice');
    const releaseId = optionalText(args, 'releaseId');
    if (sliceId !== undefined && releaseId !== undefined) throw new Error('Give a sliceId or a releaseId, not both');
    if (asksDiff(args)) return diffOf(args);
    if (sliceId !== undefined) {
      const copy = conn.prepare(SLICE_COPY).get(sliceId) as Worktree | undefined;
      if (!copy) return { sliceId, copy: null };
      return {
        sliceId, copy: { id: copy.id, path: copy.path, branch: copy.branch, state: copy.state },
        ...await statusOf(copy.path),
        commits: (await runGit(copy.path, ['log', '--oneline', `${copy.baseCommit}..HEAD`])).split('\n').filter(Boolean),
      };
    }
    const hasCommit = await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return {
      branch: (await currentBranch(repoDir))?.replace('refs/heads/', '') ?? null, hasCommit, ...await statusOf(repoDir),
      stashes: (await runGit(repoDir, ['stash', 'list', '--format=%gd %s'])).split('\n').filter(Boolean),
      copies: conn.prepare(LIVE_COPIES).all(),
    };
  };

  const tidy: Record<string, ToolHandler> = {
    drop_stash: async (args) => {
      const stash = text(args, 'stash');
      if (!STASH.test(stash)) throw new Error('stash must be named as git lists it, e.g. stash@{0}');
      await runGit(repoDir, ['stash', 'drop', '--quiet', stash]);
      return { dropped: stash };
    },
    remove_copy: async (args) => {
      const copy = conn.prepare(COPY).get(text(args, 'copyId')) as Worktree | undefined;
      if (!copy) throw new Error('copyId must be the id of a copy Relay made that is still there (see git_status)');
      if (conn.prepare(pairingCopy('?1')).get(copy.id) !== undefined) throw new Error('That copy is a pairing workspace someone is working in: it is only removed when its conversation is discarded');
      if (copy.runId !== null && conn.prepare(RUN_BUSY).get(copy.runId) !== undefined) throw new Error('That copy is being worked in: stop its work first');
      await places.worktrees.remove(copy);
      return { removed: copy.id };
    },
    commit_first: async (args) => {
      if (await gitTest(repoDir, ['rev-parse', '--verify', '--quiet', 'HEAD'])) throw new Error('The repository already has a commit');
      await runGit(repoDir, ['add', '-A']);
      await runGit(repoDir, ['commit', '--quiet', '-m', optionalText(args, 'message') ?? 'First commit']);
      return { commit: (await runGit(repoDir, ['rev-parse', 'HEAD'])).trim() };
    },
  };

  const relayHealth: ToolHandler = async (args) => {
    const at = now();
    if (args.dismiss === true) {
      conn.transaction(() => (conn.prepare(DISMISS).run(String(at), at), conn.changed('standing_consents', 'health:dismissedAt')));
      return { dismissedAt: at };
    }
    const unreachable = (error: unknown) => ({ unreachable: error instanceof Error ? error.message : String(error) });
    const [server, environment] = await Promise.all([
      places.host({ name: 'global.server.status', input: {} }).catch(unreachable),
      places.host({ name: 'global.host.environment', input: { op: 'probe', refresh: args.refreshProbe === true } }).catch(unreachable),
    ]);
    const dismissed = conn.prepare(DISMISSED).get() as { value: string } | undefined;
    const { orphanedProcesses, liveProcessSessions } = findOrphanedProcesses(conn);
    const mediaTools = server !== null && typeof server === 'object' && 'mediaTools' in server && server.mediaTools !== undefined
      ? server.mediaTools
      : null;
    const { inbox, high } = priorityInbox(conn, now);
    return {
      inbox: { counts: inbox.counts, high },
      stuckDispatches: findExpiredDispatches(conn, at),
      orphanedProcesses,
      stuckTurns: findStuckTurns(conn, liveProcessSessions, at),
      unscheduledActiveSlices: conn.prepare(UNSCHEDULED_ACTIVE_SLICES).all(),
      leakedWorktrees: findLeakedWorktrees(conn),
      openRuns: findOpenRuns(conn, at),
      baseline: latestBaseline(conn) ?? null,
      heldSlices: conn.prepare(HELD).all(),
      mediaTools,
      server,
      environment,
      dismissedAt: dismissed === undefined ? null : Number(dismissed.value),
    };
  };

  return {
    git_status: gitStatus,
    git_tidy: tidy,
    /**
     * The `efficiency.report` procedure (suggestions unless `includeSuggestions` is false); with `releaseId` the
     * `efficiency.releaseSlices` drill-down, with `sliceId` (and `runId`) the `efficiency.sliceWaterfall` one. Each
     * procedure's own input refuses the fields of the others.
     */
    efficiency_report: (args) => {
      if (args.releaseId !== undefined && args.sliceId !== undefined) throw new Error('Give a releaseId or a sliceId, not both');
      if (args.releaseId !== undefined) return efficiency['efficiency.releaseSlices'](RPC_CATALOG['efficiency.releaseSlices'].input.parse(args) as RpcInput<'efficiency.releaseSlices'>);
      if (args.sliceId !== undefined) return efficiency['efficiency.sliceWaterfall'](RPC_CATALOG['efficiency.sliceWaterfall'].input.parse(args) as RpcInput<'efficiency.sliceWaterfall'>);
      return efficiency['efficiency.report'](RPC_CATALOG['efficiency.report'].input.parse(args) as RpcInput<'efficiency.report'>);
    },
    relay_health: relayHealth,
  };
}

/** `git status` in `cwd`, short. Past STATUS_LINES lines it is cut, and `statusTruncated` says how many there are. */
async function statusOf(cwd: string): Promise<{ status: string[]; statusTruncated?: { shown: number; total: number } }> {
  const lines = (await runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=normal'])).split('\n').filter(Boolean);
  if (lines.length <= STATUS_LINES) return { status: lines };
  return { status: lines.slice(0, STATUS_LINES), statusTruncated: { shown: STATUS_LINES, total: lines.length } };
}

interface ActiveProcessRow {
  readonly pid: number;
  readonly kind: string;
  readonly dispatchId: string | null;
  readonly sessionId: string | null;
  readonly command: string;
  readonly startedAt: number;
  readonly dispatchEndedAt: number | null;
  readonly sessionState: string | null;
}

interface RunningTurnRow {
  readonly id: number;
  readonly sessionId: string;
  readonly dispatchId: string | null;
  readonly ordinal: number;
  readonly createdAt: number;
  readonly startedAt: number | null;
  readonly sessionState: string;
  readonly dispatchEndedAt: number | null;
  readonly dispatchConfig: string | null;
}

interface BuildWorktreeRow {
  readonly id: string;
  readonly runId: string | null;
  readonly path: string;
  readonly branch: string | null;
  readonly state: string;
  readonly createdAt: number;
  readonly activeMilestone: number;
  readonly runEndedAt: number | null;
}

const MAX_HEALTH_ROWS = 50;

function parseDispatchConfig(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const processOrphanReason = (row: ActiveProcessRow): string | null =>
  (!isPidAlive(row.pid) ? 'dead_pid' : row.dispatchEndedAt !== null ? 'ended_dispatch' : row.sessionState === 'closed' ? 'ended_session' : null);

/** Finds orphaned `active_processes` rows (capped at 50) and collects all session IDs with a live healthy process. */
function findOrphanedProcesses(conn: SqlConnection) {
  const liveProcessSessions = new Set<string>();
  const orphanedProcesses = [];
  for (const row of conn.prepare(ACTIVE_PROCESSES).all() as unknown as ActiveProcessRow[]) {
    const reason = processOrphanReason(row);
    if (reason !== null) {
      if (orphanedProcesses.length < MAX_HEALTH_ROWS) {
        orphanedProcesses.push({ pid: row.pid, kind: row.kind, dispatchId: row.dispatchId, sessionId: row.sessionId, command: row.command, startedAt: row.startedAt, reason });
      }
    } else if (row.sessionId !== null) {
      liveProcessSessions.add(row.sessionId);
    }
  }
  return { orphanedProcesses, liveProcessSessions };
}

const turnStuckReason = (row: RunningTurnRow, liveProcessSessions: ReadonlySet<string>, at: number): string | null => {
  if (row.sessionState === 'closed') return 'ended_session';
  if (row.dispatchEndedAt !== null) return 'ended_dispatch';
  const limits = effectiveDeadlines(row.dispatchId !== null ? parseDispatchConfig(row.dispatchConfig) : undefined);
  const noProcessMs = limits.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const since = row.startedAt ?? row.createdAt;
  if (!liveProcessSessions.has(row.sessionId) && since <= at - noProcessMs) return 'no_active_process';
  return limits.timeoutMs !== null && since <= at - limits.timeoutMs ? 'wall_timeout' : null;
};

/** Finds running `turns` whose session/dispatch ended, whose process vanished past idle timeout, or that hit wall timeout. */
function findStuckTurns(conn: SqlConnection, liveProcessSessions: ReadonlySet<string>, at: number) {
  const stuckTurns = [];
  for (const row of conn.prepare(RUNNING_TURNS).all() as unknown as RunningTurnRow[]) {
    const reason = turnStuckReason(row, liveProcessSessions, at);
    if (reason !== null) {
      stuckTurns.push({ id: row.id, sessionId: row.sessionId, dispatchId: row.dispatchId, ordinal: row.ordinal, createdAt: row.createdAt, startedAt: row.startedAt, reason });
    }
  }
  return stuckTurns;
}

interface OpenRunRow {
  readonly id: string;
  readonly sliceId: string | null;
  readonly objective: string;
  readonly state: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly activeDispatches: number;
  readonly lastDispatchEndedAt: number | null;
}

/** Finds genuinely open runs and flags those with 0 active dispatches for over 10 minutes as `stale`. */
function findOpenRuns(conn: SqlConnection, at: number) {
  const runs = conn.prepare(OPEN_RUNS).all() as unknown as OpenRunRow[];
  if (runs.length === 0) return [];
  // The newest open dispatch per run, by (startedAt, rowId): a dual review has two at once.
  const newest = new Map<string, ReturnType<typeof readActiveDispatches>[number]>();
  for (const d of readActiveDispatches(conn)) {
    const best = newest.get(d.runId);
    if (best === undefined || d.startedAt > best.startedAt || (d.startedAt === best.startedAt && d.rowId > best.rowId)) newest.set(d.runId, d);
  }
  return runs.map(({ lastDispatchEndedAt, ...row }) => {
    const idleSince = Math.max(row.createdAt, row.updatedAt, lastDispatchEndedAt ?? 0);
    const d = newest.get(row.id);
    const currentDispatch = d === undefined ? null
      : { step: d.step, runner: d.runner, model: d.model, effort: d.effort, startedAt: d.startedAt, elapsedMs: Math.max(0, at - d.startedAt) };
    return { ...row, stale: row.activeDispatches === 0 && at - idleSince > STALE_RUN_MS, currentDispatch };
  });
}

const worktreeLeakReason = (row: BuildWorktreeRow): string | null =>
  (row.runId === null && !row.activeMilestone ? 'no_run' : row.runEndedAt !== null ? 'ended_run' : row.state !== 'creating' && !existsSync(row.path) ? 'missing_path' : null);

/** Finds live build `worktrees` whose run ended/vanished or whose directory no longer exists on disk. */
function findLeakedWorktrees(conn: SqlConnection) {
  const leakedWorktrees = [];
  for (const row of conn.prepare(BUILD_WORKTREES).all() as unknown as BuildWorktreeRow[]) {
    const reason = worktreeLeakReason(row);
    if (reason !== null) {
      leakedWorktrees.push({ id: row.id, runId: row.runId, path: row.path, branch: row.branch, state: row.state, createdAt: row.createdAt, reason });
    }
  }
  return leakedWorktrees;
}
