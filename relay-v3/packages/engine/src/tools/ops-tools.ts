// Lead's tools over the project's knowledge topics, git and Relay's own health: how each topic stands (and the refresh
// it would take), topics added and written as v3 `pack.md` folders `loadPacks` reads, what git holds and tidying it
// (only copies Relay made, only stashes by name, a first commit only where there is none), what the steps cost with
// suggestions for spending less from the efficiency rollups, and what Relay noticed going wrong.
import { RPC_CATALOG, type RpcInput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { adviseEfficiency } from '../efficiency/advisor';
import { stepTimes } from '../efficiency/rollups';
import { currentBranch, gitTest, runGit } from '../git/git';
import type { Worktree, Worktrees } from '../git/worktrees';
import { loadPacks, type KnowledgePack } from '../knowledge/packs';
import { KnowledgeProposals } from '../knowledge/proposals';
import { checkPacks, planRefresh } from '../knowledge/upkeep';
import { DEFAULT_IDLE_TIMEOUT_MS, effectiveDeadlines, findExpiredDispatches, isPidAlive } from '../pipeline/watchdog';
import { projectHandlers, type KnowledgePlaces } from '../views/project-handlers';
import type { Snapshots } from '../views/session';
import { optionalId, optionalText, text, type Args, type HostCall } from './pipeline-tools';
import type { ToolHandler } from './server';

interface OpsToolPlaces {
  readonly conn: SqlConnection;
  readonly knowledge: KnowledgePlaces;
  /** The project's copies: `git_tidy` removes one only through them, so its row and branch go too. */
  readonly worktrees: Pick<Worktrees, 'remove'>;
  readonly host: HostCall;
  /** The host's workflows, which a knowledge refresh runs on. */
  readonly snapshots: () => Pick<Snapshots, 'workflows'>;
  readonly now?: () => number;
}

const PACK_FILE = 'pack.md';
/** A topic or file name: one plain folder or file name, never a path. */
const PLAIN_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
/** The fields of v2's topics that v3's `pack.md` has no place for: said back as not kept, never silently dropped. */
const V2_ONLY = ['reviewEvery', 'minEffort', 'reviewers'];
/** The `topic_save` fields that change a topic's head, beside the file it may write. */
const HEAD_FIELDS = ['title', 'description', 'covers', 'everyone', ...V2_ONLY];
const DAY_MS = 86_400_000;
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
const BASELINE = 'SELECT commit_id AS commitId, outcome, created_at AS at FROM baselines ORDER BY id DESC LIMIT 1';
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
// A stopped slice's run is closed but waits for its retry in the same copy, so that copy is kept, not leaked.
const BUILD_WORKTREES = `SELECT w.id, w.run_id AS runId, w.path, w.branch, w.state, w.created_at AS createdAt,
    CASE WHEN r.state = 'stopped' AND s.state = 'active' AND s.hold_code = 'stopped' THEN NULL ELSE r.ended_at END AS runEndedAt
  FROM worktrees AS w LEFT JOIN runs AS r ON r.id = w.run_id LEFT JOIN slices AS s ON s.id = r.slice_id
  WHERE w.kind = 'build' AND w.removed_at IS NULL ORDER BY w.created_at LIMIT 50`;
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

/** What a `pack.md` head says, as v3 reads it. */
interface Head {
  readonly title: string;
  readonly paths: readonly string[];
  readonly roles: readonly string[];
  readonly everyone: boolean;
  readonly verified: string | null;
}

function plain(name: string, what: string): string {
  if (!PLAIN_NAME.test(name)) throw new Error(`${what} "${name}" must be a plain name (letters, digits, dots, dashes, underscores)`);
  return name;
}

/** A topic name made from `title`: lowercase words joined by dashes. */
const nameOf = (title: string): string => plain(title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60), 'topic');

/** A list field, each item quoted so a glob starting with `*` reads back as itself. */
const listField = (key: string, items: readonly string[]): string[] => {
  if (items.some((item) => typeof item !== 'string' || item.trim() === '' || /[\r\n]/.test(item))) throw new Error(`each of ${key} must be one non-empty line`);
  return items.length === 0 ? [] : [`${key}:`, ...items.map((item) => `  - '${item.replace(/'/g, '')}'`)];
};

/**
 * A `pack.md` head `loadPacks` accepts: a topic for no paths, no roles and not everyone is given to Lead, so it is
 * still read on demand rather than refused.
 */
function headText(head: Head): string {
  if (/[\r\n]/.test(head.title) || head.title.trim() === '') throw new Error('title must be one non-empty line');
  const roles = !head.everyone && head.paths.length === 0 && head.roles.length === 0 ? ['lead'] : head.roles;
  const lines = [`title: ${head.title.trim()}`, ...listField('paths', head.paths), ...listField('roles', roles),
    ...(head.everyone ? ['everyone: true'] : []), ...(head.verified === null ? [] : [`verified: ${head.verified}`])];
  return `---\n${lines.join('\n')}\n---\n`;
}

const bodyOf = (source: string): string => source.replace(FRONTMATTER, '');
const headOf = ({ title, paths, roles, everyone, verified }: KnowledgePack): Head => ({ title, paths, roles, everyone, verified });
/** The head `topic_save` writes: what `args` give, else what the topic says now. */
function savedHead(args: Args, title: string | undefined, existing: KnowledgePack | null): Head {
  const covers = Array.isArray(args.covers) ? (args.covers as string[]) : undefined;
  const everyone = typeof args.everyone === 'boolean' ? args.everyone : undefined;
  if (existing === null) return { title: title as string, paths: covers ?? [], roles: [], everyone: everyone ?? false, verified: null };
  return { ...headOf(existing), title: title ?? existing.title, paths: covers ?? existing.paths, everyone: everyone ?? existing.everyone };
}

/** Throws unless `file` is a plain Markdown file name a topic may hold. */
function markdownFile(file: string): void {
  plain(file, 'file');
  if (!file.endsWith('.md')) throw new Error(`file "${file}" must be a Markdown (.md) file`);
}

export function opsTools(places: OpsToolPlaces): Record<string, ToolHandler> {
  const { conn, knowledge } = places;
  const now = places.now ?? Date.now;
  const rankings = projectHandlers(conn, now)['efficiency.stepRankings'];
  const dir = (topic: string): string => join(knowledge.dir, plain(topic, 'topic'));
  /** Topic `name`, read whole; throws when there is none or its head is wrong. */
  const topic = (name: string): KnowledgePack => {
    plain(name, 'topic');
    const { packs, invalid } = loadPacks(knowledge.dir);
    const found = packs.find((pack) => pack.name === name);
    if (found) return found;
    const broken = invalid.find((pack) => pack.name === name);
    throw new Error(broken ? `Knowledge topic "${name}" cannot be read: ${broken.problems.join('; ')}` : `No knowledge topic "${name}"`);
  };
  const writeHead = async (name: string, head: Head, body: string): Promise<void> => {
    const source = `${headText(head)}${body.replace(/^\n+/, '\n')}`;
    await mkdir(dir(name), { recursive: true });
    await writeFile(join(dir(name), PACK_FILE), source);
  };
  const packBody = (name: string): string => bodyOf(readFileSync(join(dir(name), PACK_FILE), 'utf8'));

  const knowledgeStatus: ToolHandler = async (args) => {
    const { packs, invalid } = loadPacks(knowledge.dir);
    const standing = new Map((await checkPacks(knowledge.repoDir, packs)).map((entry) => [entry.pack, entry]));
    const topics = [];
    for (const pack of packs) {
      const stands = standing.get(pack.name);
      const files = args.deep === true ? { files: (await readdir(dir(pack.name))).filter((file) => file.endsWith('.md')).sort() } : {};
      const { name, title, paths, roles, everyone } = pack;
      topics.push({ topic: name, title, paths, roles, everyone, standing: stands?.standing ?? 'unverified', ...(args.check === true ? { changed: stands?.changed ?? [] } : {}), ...files });
    }
    return { topics, invalid, proposals: new KnowledgeProposals(conn, now).pending(), ...refreshPlan(optionalText(args, 'refresh'), packs) };
  };
  /** The refresh `refresh` asks for (`all`, or one topic), on the workflows the host last pushed; nothing when none is asked. */
  const refreshPlan = (refresh: string | undefined, packs: readonly KnowledgePack[]) => {
    if (refresh === undefined) return {};
    const workflows = places.snapshots().workflows?.workflows ?? [];
    return { refresh: planRefresh({ op: 'refresh', ...(refresh === 'all' ? {} : { pack: refresh }) }, packs, workflows) };
  };

  /** Adds or changes a topic's head; returns its name and whether it is new. */
  const saveHead = async (args: Args): Promise<{ topic: string; created: boolean }> => {
    const title = optionalText(args, 'title');
    const name = optionalText(args, 'topic') ?? (title === undefined ? undefined : nameOf(title));
    if (name === undefined) throw new Error('give the topic, or a title to name a new one by');
    const existing = existsSync(join(dir(name), PACK_FILE)) ? topic(name) : null;
    if (!existing && title === undefined) throw new Error(`a new topic needs a title: there is no topic "${name}"`);
    const description = optionalText(args, 'description');
    const body = description !== undefined ? `\n${description.trim()}\n` : existing ? packBody(name) : '';
    await writeHead(name, savedHead(args, title, existing), body);
    topic(name);
    return { topic: name, created: existing === null };
  };

  /** Writes one Markdown file of topic `name`; a `pack.md` whose head would no longer read is put back as it was, and refused. */
  const writeTopicFile = async (name: string, file: string, source: string): Promise<{ topic: string; file: string }> => {
    markdownFile(file);
    topic(name);
    const path = join(dir(name), file);
    const before = existsSync(path) ? await readFile(path, 'utf8') : null;
    await writeFile(path, source);
    if (file !== PACK_FILE) return { topic: name, file };
    try {
      topic(name);
    } catch (error) {
      await writeFile(path, before ?? '');
      throw error;
    }
    return { topic: name, file };
  };

  /** A topic's head added or changed, and (`file` with `text`) one file of it written; a file alone leaves the head as it is. */
  const topicSave: ToolHandler = async (args) => {
    const file = optionalText(args, 'file');
    if ((file === undefined) !== (args.text === undefined)) throw new Error('file and text are given together: the file and what it says');
    const changesHead = file === undefined || HEAD_FIELDS.some((key) => args[key] !== undefined);
    if (file !== undefined) markdownFile(file);
    if (file === PACK_FILE && changesHead) throw new Error(`${PACK_FILE} is written whole with text, or its head changed by its fields: not both`);
    const saved = changesHead ? { ...await saveHead(args), notKept: V2_ONLY.filter((key) => args[key] !== undefined) } : null;
    if (file === undefined) return saved;
    return { ...saved, ...await writeTopicFile(saved?.topic ?? text(args, 'topic'), file, text(args, 'text')) };
  };

  const gitStatus: ToolHandler = async (args) => {
    const sliceId = optionalId(args, 'sliceId', 'slice');
    if (sliceId !== undefined) {
      const copy = conn.prepare(SLICE_COPY).get(sliceId) as Worktree | undefined;
      if (!copy) return { sliceId, copy: null };
      return {
        sliceId, copy: { id: copy.id, path: copy.path, branch: copy.branch, state: copy.state },
        status: await statusLines(copy.path),
        commits: (await runGit(copy.path, ['log', '--oneline', `${copy.baseCommit}..HEAD`])).split('\n').filter(Boolean),
      };
    }
    const repo = knowledge.repoDir;
    const hasCommit = await gitTest(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return {
      branch: (await currentBranch(repo))?.replace('refs/heads/', '') ?? null, hasCommit, status: await statusLines(repo),
      stashes: (await runGit(repo, ['stash', 'list', '--format=%gd %s'])).split('\n').filter(Boolean),
      copies: conn.prepare(LIVE_COPIES).all(),
    };
  };

  const tidy: Record<string, (args: Args) => Promise<unknown>> = {
    drop_stash: async (args) => {
      const stash = text(args, 'stash');
      if (!STASH.test(stash)) throw new Error('stash must be named as git lists it, e.g. stash@{0}');
      await runGit(knowledge.repoDir, ['stash', 'drop', '--quiet', stash]);
      return { dropped: stash };
    },
    remove_copy: async (args) => {
      const copy = conn.prepare(COPY).get(text(args, 'copy')) as Worktree | undefined;
      if (!copy) throw new Error('copy must be the id of a copy Relay made that is still there (see git_status)');
      if (copy.runId !== null && conn.prepare(RUN_BUSY).get(copy.runId) !== undefined) throw new Error('That copy is being worked in: stop its work first');
      await places.worktrees.remove(copy);
      return { removed: copy.id };
    },
    commit_first: async (args) => {
      const repo = knowledge.repoDir;
      if (await gitTest(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])) throw new Error('The repository already has a commit');
      await runGit(repo, ['add', '-A']);
      await runGit(repo, ['commit', '--quiet', '-m', optionalText(args, 'message') ?? 'First commit']);
      return { commit: (await runGit(repo, ['rev-parse', 'HEAD'])).trim() };
    },
  };

  /** The step rankings `filter` asks for (the last 30 days by default), with what to spend less on when `withSuggestions`. */
  const efficiency = async (filter: RpcInput<'efficiency.stepRankings'>, withSuggestions: boolean) => {
    const until = filter.until ?? now() + 1;
    const since = filter.since ?? Math.max(0, until - 30 * DAY_MS);
    const { rows } = await rankings({ ...filter, since, until });
    if (!withSuggestions) return { since, until, rows };
    return { since, until, rows, suggestions: adviseEfficiency(rows, stepTimes(conn, { ...filter, since, until })) };
  };

  const relayHealth: ToolHandler = async (args) => {
    const at = now();
    if (args.dismiss === true) {
      conn.transaction(() => (conn.prepare(DISMISS).run(String(at), at), conn.changed('standing_consents', 'health:dismissedAt')));
      return { dismissedAt: at };
    }
    const server = await places.host({ name: 'global.server.status', input: {} })
      .catch((error: unknown) => ({ unreachable: error instanceof Error ? error.message : String(error) }));
    const dismissed = conn.prepare(DISMISSED).get() as { value: string } | undefined;
    const { orphanedProcesses, liveProcessSessions } = findOrphanedProcesses(conn);
    const mediaTools = server !== null && typeof server === 'object' && 'mediaTools' in server && server.mediaTools !== undefined
      ? server.mediaTools
      : null;
    return {
      stuckDispatches: findExpiredDispatches(conn, at),
      orphanedProcesses,
      stuckTurns: findStuckTurns(conn, liveProcessSessions, at),
      unscheduledActiveSlices: conn.prepare(UNSCHEDULED_ACTIVE_SLICES).all(),
      leakedWorktrees: findLeakedWorktrees(conn),
      openRuns: findOpenRuns(conn, at),
      unreadableTopics: loadPacks(knowledge.dir).invalid,
      baseline: conn.prepare(BASELINE).get() ?? null,
      heldSlices: conn.prepare(HELD).all(),
      mediaTools,
      server,
      dismissedAt: dismissed === undefined ? null : Number(dismissed.value),
    };
  };

  return {
    knowledge_status: knowledgeStatus,
    topic_save: topicSave,
    git_status: gitStatus,
    git_tidy: (args) => {
      const act = tidy[text(args, 'do')];
      if (!act) throw new Error(`do must be one of ${Object.keys(tidy).join(', ')}`);
      return act(args);
    },
    efficiency_report: (args) => {
      const { includeSuggestions, ...filter } = args;
      return efficiency(RPC_CATALOG['efficiency.stepRankings'].input.parse(filter) as RpcInput<'efficiency.stepRankings'>, includeSuggestions !== false);
    },
    relay_health: relayHealth,
  };
}

/** `git status` in `cwd`, short, at most STATUS_LINES lines. */
async function statusLines(cwd: string): Promise<string[]> {
  return (await runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=normal'])).split('\n').filter(Boolean).slice(0, STATUS_LINES);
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
  return since <= at - limits.timeoutMs ? 'wall_timeout' : null;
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
  return (conn.prepare(OPEN_RUNS).all() as unknown as OpenRunRow[]).map(({ lastDispatchEndedAt, ...row }) => {
    const idleSince = Math.max(row.createdAt, row.updatedAt, lastDispatchEndedAt ?? 0);
    return { ...row, stale: row.activeDispatches === 0 && at - idleSince > STALE_RUN_MS };
  });
}

const worktreeLeakReason = (row: BuildWorktreeRow): string | null =>
  (row.runId === null ? 'no_run' : row.runEndedAt !== null ? 'ended_run' : row.state !== 'creating' && !existsSync(row.path) ? 'missing_path' : null);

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
