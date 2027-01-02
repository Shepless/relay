// Lead's tools over the pipeline and the project's set-up: building, stopping, reverting, putting back, moving and
// retrying slices (through the coordinator's own procedures, as the Work screen does), the project check run on a
// slice's copy or the repository, engineering standards, set-up items, and chats and what they wait on (through
// the chat procedures). Each answers through the procedure or table that already owns its data.
import { rmSync } from 'node:fs';
import { compareInboxItems, formatCheckLabel, GITHUB_ALERT_KINDS, isId, RPC_CATALOG, type InboxCursor, type ProjectInbox, type EngineToServer, type Id, type MilestoneId, type ProjectCheck, type RpcHandlerMap, type RpcInput, type SessionId, type SliceId } from '@relay-v3/contract';
import { CHECK_LOGS_KEPT, readProjectChecks, RoadmapStore, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import type { RoadmapChange } from '../acp/stream';
import { loadLivingDocs } from '../files/docs';
import type { RanCheck } from '../execution/check-execution';
import { runChecksHere } from '../pipeline/remote';
import type { Worktrees } from '../git/worktrees';
import type { CheckJobs } from '../pipeline/remote';
import { checkRepository, insertCheckRun, parallelOf, standaloneToolsEnv, type CheckBlobs } from '../pipeline/project-check';
import type { Leased } from '../pipeline/containment';
import { RELEASED } from '../pipeline/revert';
import { askingTurn, type HandoverStart } from '../views/handover-cutover';
import { inboxSource } from '../views/inbox';
import { leasedBy, placementOf, type LeaseClient } from '../views/session';
import { settingsHandlers } from '../views/settings-handlers';
import type { ToolParts } from './actions';
import type { HostInput, HostOutput } from './preview';
import type { ToolHandler } from './server';
import { clipOutput, TESTS_OUTPUT_CHARS, TestsJobs, type TestsReport } from './tests-jobs';

export type Args = Readonly<Record<string, unknown>>;
/** One call the engine may make of its host (`host.call`), answered by the host's own procedure. */
export type HostCall = (call: Extract<EngineToServer, { type: 'host.call' }>['call']) => Promise<unknown>;

type PipelineProcedures = Pick<RpcHandlerMap, 'pipeline.build' | 'pipeline.stop' | 'pipeline.retry' | 'pipeline.putBack' | 'pipeline.revert'>;
type ChatProcedures = Pick<RpcHandlerMap,
  'chat.list' | 'chat.item' | 'chat.transcript' | 'chat.itemBlob' | 'chat.inbox' | 'chat.send' | 'chat.end' | 'chat.update'>;

/** A step's or consult's session (`sessions` by primary key): read as a chat is, but never sent to, steered or stopped as one. */
/** Chat `?1`, when it waits on the owner and its title holds `?2`. */
const WAITING_CHAT = `SELECT 1 FROM sessions WHERE id = ?1 AND state = 'needs_user' AND ended_at IS NULL AND archived_at IS NULL
  AND instr(coalesce(nullif(title, ''), agent_name), ?2) > 0`;
const AGENT_SESSION = 'SELECT 1 AS found FROM sessions WHERE id = ? AND (parent_session_id IS NOT NULL OR dispatch_id IS NOT NULL)';

export interface PipelineToolPlaces {
  readonly conn: SqlConnection;
  /** The project's repository: where the check runs on the project as it is. */
  readonly repoDir: string;
  /** Where a check run's output is kept. */
  readonly blobs: CheckBlobs;
  /** The project's Markdown records, where its Living Docs are kept. */
  readonly recordsDir: string;
  readonly pipeline: PipelineProcedures;
  readonly chats: ChatProcedures;
  readonly projectId?: string;
  readonly hostInbox?: ((input: HostInput<'host.inbox'>) => Promise<HostOutput<'host.inbox'>>) | undefined;
  /** Takes the handover Lead asks of its own chat, to start once its reply ends; an engine that runs no chats has none. */
  readonly handovers?: { start(request: HandoverStart): unknown };
  readonly host: HostCall;
  /** Global concurrency leases: each `tests_run` check runs under a `test` lease, as the pipeline's command step does. */
  readonly leases?: LeaseClient;
  /** The link to remote workers: with it and `leases`, a clean project check goes to a worker that fits the project's tools file. */
  readonly remoteJobs?: Partial<CheckJobs>;
  /** Tracks background `tests_run` jobs so the engine's drain aborts and awaits them before closing `project.db`. */
  readonly jobs?: TestsJobs;
  /** Writes `update` into chat `sessionId`'s turn in flight (false when it has none): a roadmap change shows there as a card. */
  readonly post?: (sessionId: string, update: RoadmapChange) => boolean;
  readonly now?: () => number;
  /** Prepares the project's declared tools, so `tests_run` checks see them as a slice's checks do. */
  readonly worktrees?: Pick<Worktrees, 'toolsEnv'>;
}

export function text(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`);
  return value;
}

/** The project's checks, for a tool; refuses, saying how to set them, when none is set. */
function toolChecks(conn: SqlConnection): ProjectCheck[] {
  const checks = readProjectChecks(conn);
  if (checks.length === 0) throw new Error('The project has no check command: set it with project checks or setup (fix check)');
  return checks;
}

export const optionalText = (args: Args, key: string): string | undefined => (args[key] === undefined ? undefined : text(args, key));

/**
 * `workflowSlug` as `slice` `save` takes it: undefined when not given (the slice keeps its own), '' for null or '' (back
 * to the workflow its kind names), else a workflow the host last sent; refused otherwise.
 */
export function workflowSlugOf({ workflowSlug }: Args, sent: { readonly workflows: readonly { readonly slug: string }[] } | null): string | undefined {
  if (workflowSlug === undefined) return undefined;
  if (workflowSlug === null || workflowSlug === '') return '';
  if (typeof workflowSlug !== 'string') throw new Error('workflowSlug must be a workflow slug, or "" for the one its kind names');
  if (sent === null) throw new Error('the host has not sent its workflows yet');
  if (!sent.workflows.some((workflow) => workflow.slug === workflowSlug)) {
    throw new Error(`No workflow ${workflowSlug}: give one of ${sent.workflows.map((workflow) => workflow.slug).join(', ')}, or "" for the one its kind names`);
  }
  return workflowSlug;
}

type IdKind = Parameters<typeof isId>[0];

/** `args[key]` as a canonical id of `kind`, or undefined when absent. */
export function optionalId<K extends IdKind>(args: Args, key: string, kind: K): Id<K> | undefined {
  const value = optionalText(args, key);
  if (value !== undefined && !isId(kind, value)) throw new Error(`${key} must be a ${kind} id`);
  return value as Id<K> | undefined;
}

/** `args[key]` as a canonical id of `kind`; throws when absent. */
export function idOf<K extends IdKind>(args: Args, key: string, kind: K): Id<K> {
  const value = optionalId(args, key, kind);
  if (value === undefined) throw new Error(`${key} is needed`);
  return value;
}

/** Exactly one of a slice and a milestone, as the tools aimed at either take them. */
function sliceOrMilestone(args: Args): { sliceId: SliceId } | { milestoneId: MilestoneId } {
  const sliceId = optionalId(args, 'sliceId', 'slice');
  const milestoneId = optionalId(args, 'milestoneId', 'milestone');
  if ((sliceId === undefined) === (milestoneId === undefined)) throw new Error('give either sliceId or milestoneId');
  return sliceId !== undefined ? { sliceId } : { milestoneId: milestoneId as MilestoneId };
}

/** Each slice's live build copy, from its latest run: one slice's, or every slice of a milestone. */
const COPY_OF = `SELECT s.id AS sliceId, (SELECT w.path FROM runs AS r JOIN worktrees AS w ON w.run_id = r.id
    WHERE r.slice_id = s.id AND w.kind = 'build' AND w.removed_at IS NULL ORDER BY r.created_at DESC LIMIT 1) AS path
  FROM slices AS s`;
const SLICE_COPY = `${COPY_OF} WHERE s.id = ?`;
const MILESTONE_COPIES = `${COPY_OF} WHERE s.milestone_id = ? ORDER BY s.position`;

interface CheckPlace { readonly sliceId: string | null; readonly dir: string }

/** Where `tests_run` runs: each slice's live copy, else (merged, or never built) the repository it lands in. */
function checkPlaces(conn: SqlConnection, repoDir: string, args: Args): CheckPlace[] {
  if (args.sliceId === undefined && args.milestoneId === undefined) return [{ sliceId: null, dir: repoDir }];
  const target = sliceOrMilestone(args);
  const rows = ('sliceId' in target ? conn.prepare(SLICE_COPY).all(target.sliceId) : conn.prepare(MILESTONE_COPIES).all(target.milestoneId)) as
    { sliceId: string; path: string | null }[];
  if (rows.length === 0) throw new Error('sliceId' in target ? `No slice ${target.sliceId}` : `No slices in milestone ${target.milestoneId}`);
  const copies = rows.filter((row) => row.path !== null).map((row) => ({ sliceId: row.sliceId, dir: row.path as string }));
  return copies.length > 0 ? copies : [{ sliceId: 'sliceId' in target ? target.sliceId : null, dir: repoDir }];
}

const CHECK_OUTPUT = 'SELECT output_hash AS hash FROM check_runs WHERE id = ?';

/** A slice of check run `checkRunId`'s full log from byte `offset`; without a kept log, its stored excerpt, said to be one. */
function readCheckLog(conn: SqlConnection, blobs: BlobStore, args: Args) {
  const checkRunId = Number(args.checkRunId);
  const offset = args.offset === undefined ? 0 : Number(args.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a whole number of at least 0');
  const row = conn.prepare(CHECK_OUTPUT).get(checkRunId) as { hash: string | null } | undefined;
  if (!row) throw new Error('No such check run in this project: checkRunId must be one a tests_run result gave');
  const slice = blobs.readLog(checkRunId, offset, TESTS_OUTPUT_CHARS);
  if (slice) return { checkRunId, complete: true, ...slice };
  return {
    checkRunId, complete: false,
    note: `No full log is kept for this run (it ran on another computer, or is older than the newest ${CHECK_LOGS_KEPT}): this is its stored excerpt`,
    text: row.hash === null ? '' : blobs.read(row.hash),
  };
}

const SLICE_STATE = 'SELECT state FROM slices WHERE id = ?';
/** Whether milestone row `m` is shipped (released). Nothing is moved into or out of it. */
const SHIPPED = RELEASED('m');
const MOVING = `SELECT s.milestone_id AS milestoneId, s.state, ${SHIPPED} AS shipped FROM slices AS s LEFT JOIN milestones AS m ON m.id = s.milestone_id WHERE s.id = ?`;
const TARGET = `SELECT ${SHIPPED} AS shipped FROM milestones AS m WHERE m.id = ?`;
/** A slice as a roadmap card names it, by primary key. */
const CARD_SLICE = 'SELECT milestone_id AS milestoneId, title, coalesce(workflow_slug, slice_kind) AS workflowSlug FROM slices WHERE id = ?';

const SETUP_CONSENTS = "SELECT key, value FROM standing_consents WHERE key IN (SELECT 'setup:' || value FROM json_each(?))";
const SAVE_CONSENT = `INSERT INTO standing_consents (key, label, value, created_at) VALUES (?, ?, ?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
const FORGET_CONSENT = 'DELETE FROM standing_consents WHERE key = ?';
const SETUP_ITEMS = { check: 'The project check', release: 'How the project is released', docs: 'Living Docs' } as const;
type SetupId = keyof typeof SETUP_ITEMS;

type HostCursor =
  | { source: 'host'; position: NonNullable<HostInput<'host.inbox'>['after']> }
  | { source: 'hostSnoozed'; position: NonNullable<HostInput<'host.inbox'>['snoozedAfter']> };
type LeadCursor = InboxCursor | HostCursor;

async function readHostInbox(hostInbox: PipelineToolPlaces['hostInbox'], after?: HostCursor) {
  const input = !after ? {} : after.source === 'host' ? { after: after.position } : { snoozedAfter: after.position };
  try {
    return await hostInbox?.(input);
  } catch {
    return null;
  }
}

type HostEntry = HostOutput<'host.inbox'>['items'][number];
type LeadItem = HostEntry['item'] & Pick<HostEntry, 'url' | 'prNumber' | 'fingerprint' | 'evidence'> & { projectId: string | undefined };

function leadEvidence(evidence: HostEntry['evidence']): HostEntry['evidence'] {
  if (evidence?.kind !== 'github_review') return evidence;
  const kept = evidence.items.filter(({ author }) => author.role === 'team' || author.role === 'bot');
  if (kept.length === evidence.items.length) return evidence;
  if (!kept.length) return undefined;
  const indices = [...new Set(kept.map(message => message.g))];
  return {
    kind: evidence.kind, partial: true,
    groups: indices.map(index => evidence.groups[index]!),
    items: kept.map(message => ({ ...message, g: indices.indexOf(message.g) })),
    ...(kept.some(message => message.id === evidence.focusId) ? { focusId: evidence.focusId! } : {}),
  };
}

function leadHostItem({ item, projectId, url, prNumber, fingerprint, evidence }: HostEntry): LeadItem {
  if (!GITHUB_ALERT_KINDS.some(kind => kind === item.kind)) return { ...item, projectId };
  // The plain notification can quote an outsider, and saved PR titles carry no author role, even on legacy rows.
  const safe = leadEvidence(evidence);
  return {
    ...item, projectId, subtitle: '',
    ...(url ? { url } : {}), ...(prNumber ? { prNumber } : {}), ...(fingerprint ? { fingerprint } : {}),
    ...(safe ? { evidence: safe } : {}),
  };
}

async function leadInbox({ conn, hostInbox, projectId }: PipelineToolPlaces, now: () => number, after?: LeadCursor) {
  const hostPage = after && 'position' in after;
  const local: ProjectInbox = hostPage
    ? { items: [], snoozed: [], more: [], counts: { high: 0, normal: 0, low: 0 } }
    : inboxSource(conn, now, after).load();
  const items: LeadItem[] = local.items.map((item) => ({ ...item, projectId }));
  const snoozed = local.snoozed.map(({ item, until }) => ({ item: { ...item, projectId }, until }));
  const more: LeadCursor[] = [...local.more];
  const counts = { ...local.counts };
  const page = { items, snoozed, more, counts };
  if (after && !hostPage) return { ...page, incomplete: false };

  const remote = await readHostInbox(hostInbox, after);
  if (!remote) return { ...page, incomplete: true };
  // The host returns both lists on every read. Only advance the requested one on subsequent pages.
  const source = after?.source;
  if (source !== 'hostSnoozed') {
    items.push(...remote.items.map(leadHostItem));
    items.sort(compareInboxItems);
    // All host decisions are High. Like the project view, count the full list only on the first page.
    counts.high += after ? remote.items.length : remote.counts.open;
    if (remote.next) more.push({ source: 'host', position: remote.next });
  }
  if (source !== 'host') {
    snoozed.push(...remote.snoozed.map(entry => ({ item: leadHostItem(entry), until: entry.until })));
    snoozed.sort((a, b) => a.until - b.until || compareInboxItems(a.item, b.item));
    if (remote.snoozedNext) more.push({ source: 'hostSnoozed', position: remote.snoozedNext });
  }
  return { ...page, hostCounts: remote.counts, incomplete: false };
}

export function pipelineTools(places: PipelineToolPlaces): ToolParts {
  const { conn, repoDir, blobs, pipeline, chats, host, post = () => false } = places;
  const now = places.now ?? Date.now;
  const settings = settingsHandlers(conn, repoDir);
  const roadmap = new RoadmapStore(conn, now);

  const jobs = places.jobs ?? new TestsJobs();
  const checkAborted = (signal?: AbortSignal): void => {
    if (signal?.aborted === true) throw new Error('The check was stopped before it finished');
  };

  /** Runs every check in a slice's copy, each kept as a check run of that slice. */
  const checkCopy = async (checks: readonly ProjectCheck[], sliceId: string | null, dir: string, lease: Leased, signal?: AbortSignal) => {
    checkAborted(signal);
    const logDir = blobs.logStaging();
    try {
      const ran = await runChecksHere(
        { checks, rootDir: dir, logDir, signal: signal ?? new AbortController().signal, env: standaloneToolsEnv(places.worktrees, dir, signal), parallel: parallelOf(conn, now) }, lease,
      );
      checkAborted(signal);
      const at = now();
      return conn.transaction(() => ran.map((each) => ({
        ...each, checkRunId: insertCheckRun(conn, blobs, { sliceId, command: each.check.command, cwd: each.check.cwd, result: each.result, at }),
      })));
    } finally {
      rmSync(logDir, { recursive: true, force: true });
    }
  };
  /** Runs every check in each place in turn, each kept in `check_runs`; the outputs together stay within `TESTS_OUTPUT_CHARS`. */
  const runPlaces = async (checks: readonly ProjectCheck[], where: readonly CheckPlace[], signal?: AbortSignal): Promise<TestsReport> => {
    const ran: { sliceId: string | null; where: string; run: RanCheck & { checkRunId: number } }[] = [];
    const lease = leasedBy(places.leases, 'test');
    const placement = placementOf(places.leases, places.remoteJobs);
    for (const { sliceId, dir } of where) {
      checkAborted(signal);
      const runs = dir === repoDir
        ? (await checkRepository(conn, repoDir, { sliceId, now, blobs, lease, env: standaloneToolsEnv(places.worktrees, repoDir, signal), ...(placement ? { placement } : {}), ...(signal ? { signal } : {}) })).runs
        : await checkCopy(checks, sliceId, dir, lease, signal);
      for (const run of runs) ran.push({ sliceId, where: dir === repoDir ? 'project' : 'copy', run });
    }
    const room = Math.floor(TESTS_OUTPUT_CHARS / Math.max(1, ran.length));
    const results = ran.map(({ sliceId, where: place, run: { check, result, checkRunId } }) => ({
      sliceId, where: place, cwd: check.cwd, command: check.command, checkRunId, passed: result.passed, classification: result.classification,
      durationMs: result.durationMs, output: clipOutput(result.output, room, checkRunId),
    }));
    return { command: checks.map(formatCheckLabel).join('; '), checks, passed: results.every((result) => result.passed), results };
  };

  /** Runs the checks and answers with the report; with `wait: false` answers at once with a job id, read back by `jobId`. */
  const testsRun: ToolHandler = (args) => {
    if (args.checkRunId !== undefined) return readCheckLog(conn, blobs, args);
    const jobId = optionalText(args, 'jobId');
    if (jobId !== undefined) return jobs.read(jobId);
    const checks = toolChecks(conn);
    const where = checkPlaces(conn, repoDir, args);
    return args.wait === false ? jobs.start((signal) => runPlaces(checks, where, signal)) : jobs.track((signal) => runPlaces(checks, where, signal));
  };

  /** Slice `sliceId`'s place, when it may move into milestone `to`: it is planned, and neither milestone is shipped. */
  const movable = (sliceId: SliceId, to: MilestoneId): { milestoneId: string } => {
    const slice = conn.prepare(MOVING).get(sliceId) as { milestoneId: string; state: string; shipped: number } | undefined;
    if (!slice) throw new Error(`No slice ${sliceId}`);
    if (slice.state !== 'planned') throw new Error(`Slice ${sliceId} is ${slice.state}: only a planned slice can be moved`);
    const target = conn.prepare(TARGET).get(to) as { shipped: number } | undefined;
    if (!target) throw new Error(`No milestone ${to}`);
    if (slice.shipped === 1 || target.shipped === 1) throw new Error(`Milestone ${slice.shipped === 1 ? slice.milestoneId : to} is shipped: no slice moves into or out of it`);
    return slice;
  };

  /** Moves a slice into milestone `milestoneId`, after slice `afterSliceId` or last. */
  const sliceMove: ToolHandler = (args) => {
    const sliceId = idOf(args, 'sliceId', 'slice');
    const to = idOf(args, 'milestoneId', 'milestone');
    const position = roadmap.moveSlice(sliceId, to, optionalId(args, 'afterSliceId', 'slice'), () => movable(sliceId, to).milestoneId);
    return { sliceId, milestoneId: to, position };
  };

  /** Each set-up item, whether it is done, and what the owner said of it (`setup:<id>` in `standing_consents`). */
  const setupItems = async () => {
    const said = new Map((conn.prepare(SETUP_CONSENTS).all(JSON.stringify(Object.keys(SETUP_ITEMS))) as { key: string; value: string }[]).map((row) => [row.key.slice('setup:'.length), JSON.parse(row.value) as { state?: string; note?: string }]));
    const tests = await settings['pipeline.tests']({ op: 'get' });
    const { deployment } = await settings['integrations.bindings']({ op: 'get' });
    const delivery = await settings['release.settings']({ op: 'get' });
    const done: Record<SetupId, boolean> = {
      check: tests.checks.length > 0,
      release: !('mode' in deployment.target && deployment.target.mode === 'none'),
      docs: (await loadLivingDocs(places.recordsDir)).length > 0,
    };
    /** Where the deployment target came from and what is wrong with it: advice, never acted on. */
    const advice: Partial<Record<SetupId, object>> = {
      check: { checks: tests.checks },
      release: { source: deployment.source, problem: deployment.problem, delivery: delivery.settings, ...(delivery.status ? { deliveryStatus: delivery.status } : {}) },
    };
    return (Object.keys(SETUP_ITEMS) as SetupId[]).map((id) => ({ id, title: SETUP_ITEMS[id], done: done[id], state: said.get(id)?.state ?? null, note: said.get(id)?.note ?? null, ...advice[id] }));
  };
  const fixes: Record<SetupId, (value: string) => Promise<unknown>> = {
    check: (command) => settings['pipeline.tests']({ op: 'set', command }),
    release: (command) => settings['integrations.bindings']({
      op: 'save', binding: { area: 'deployment', integrationKey: 'relay', ...(command === 'tag' ? { mode: 'tag' } : { mode: 'command', command }) },
    }),
    docs: () => Promise.reject(new Error('Add a Living Doc in Documents')),
  };
  const projectSetup: ToolHandler = async (args) => {
    const action = text(args, 'setup');
    if (action === 'list') return { items: await setupItems() };
    const id = text(args, 'setupItemId');
    if (!Object.hasOwn(SETUP_ITEMS, id)) throw new Error(`setupItemId must be one of ${Object.keys(SETUP_ITEMS).join(', ')}`);
    const key = `setup:${id}`;
    if (action === 'fix') await fixes[id as SetupId](text(args, 'value'));
    else if (action === 'forget') conn.transaction(() => (conn.prepare(FORGET_CONSENT).run(key), conn.changed('standing_consents', key)));
    else {
      const consent = action === 'note' ? { note: text(args, 'value') } : { state: action === 'hide' ? 'hidden' : 'not_now' };
      const row = conn.prepare('SELECT value FROM standing_consents WHERE key = ?').get(key) as { value: string } | undefined;
      const value = JSON.stringify({ ...(row ? JSON.parse(row.value) as object : {}), ...consent });
      conn.transaction(() => (conn.prepare(SAVE_CONSENT).run(key, SETUP_ITEMS[id as SetupId], value, now()), conn.changed('standing_consents', key)));
    }
    return { items: await setupItems() };
  };

  return {
    slice_run: {
      /** One slice, a milestone's ready slices, or (neither id, whenReady) every ready slice of the project, as Build ready does. */
      build: (args, caller) => {
        const lead = isId('session', caller.sessionId) ? { leadSessionId: caller.sessionId } : {};
        if (args.sliceId === undefined && args.milestoneId === undefined) {
          if (args.whenReady !== true) throw new Error('give sliceId or milestoneId, or whenReady: true to build every ready slice of the project');
          return pipeline['pipeline.build']({ target: 'ready', ...lead });
        }
        const target = sliceOrMilestone(args);
        return 'sliceId' in target
          ? pipeline['pipeline.build']({ target: 'slice', sliceId: target.sliceId, ...(args.whenReady === true ? { whenReady: true } : {}), ...lead })
          : pipeline['pipeline.build']({ target: 'ready', milestoneId: target.milestoneId, ...lead });
      },
      /** A standalone quick task, started at once. */
      quick: (args, caller) => {
        const requestKey = optionalText(args, 'requestKey');
        const title = optionalText(args, 'title');
        return pipeline['pipeline.build']({
          target: 'quick', intent: text(args, 'intent'),
          ...(title === undefined ? {} : { title }),
          ...(args.fileHints === undefined ? {} : { fileHints: args.fileHints as string[] }),
          ...(requestKey === undefined ? {} : { requestKey }),
          ...(isId('session', caller.sessionId) ? { leadSessionId: caller.sessionId } : {}),
        });
      },
      retry: (args) => {
        const target = sliceOrMilestone(args);
        return pipeline['pipeline.retry']('sliceId' in target ? { target: 'slice', sliceId: target.sliceId } : { target: 'milestone', milestoneId: target.milestoneId });
      },
      put_back: (args) => pipeline['pipeline.putBack']({ sliceId: idOf(args, 'sliceId', 'slice'), reason: text(args, 'reason') }),
      /** A slice still waiting in the queue is taken out of it; one being built is stopped. */
      stop: (args) => {
        const sliceId = idOf(args, 'sliceId', 'slice');
        const queued = (conn.prepare(SLICE_STATE).get(sliceId) as { state: string } | undefined)?.state === 'queued';
        return pipeline['pipeline.stop']({ target: 'slice', sliceId, ...(queued ? { unqueue: true } : {}), actor: 'lead' });
      },
      /** Adds the revert slice, shown as a roadmap card in the caller's turn as any slice Lead adds is. */
      revert: async (args, caller) => {
        const { sliceId } = await pipeline['pipeline.revert']({ sliceId: idOf(args, 'sliceId', 'slice') });
        const added = conn.prepare(CARD_SLICE).get(sliceId) as { milestoneId: string | null; title: string; workflowSlug: string } | undefined;
        if (added) post(caller.sessionId, { sessionUpdate: 'roadmap_change', entity: 'slice', op: 'created', sliceId, ...added });
        return { sliceId };
      },
    },
    slice: { move: sliceMove },
    tests_run: testsRun,
    project: {
      host_standards: () => host({ name: 'global.rules', input: { op: 'standards' } }),
      save_host_standards: (args) => host({ name: 'global.rules', input: RPC_CATALOG['global.rules'].input.parse({ ...args, op: 'saveStandards' }) }),
      owners: (args) => settings['roadmap.rules'](RPC_CATALOG['roadmap.rules'].input.parse({ ...args, op: 'owners' })),
      preview_owners: (args) => settings['roadmap.rules'](RPC_CATALOG['roadmap.rules'].input.parse({ ...args, op: 'previewOwners' })),
      draft_owners: (args) => settings['roadmap.rules'](RPC_CATALOG['roadmap.rules'].input.parse({ ...args, op: 'draftOwners' })),
      project_standards: () => settings['roadmap.rules']({ op: 'standards' }),
      save_project_standards: (args) => settings['roadmap.rules'](RPC_CATALOG['roadmap.rules'].input.parse({ ...args, op: 'saveStandards' })),
      setup: projectSetup,
    },
    chat: {
      ...chatActs(conn, chats),
      ...handoverActs(conn, chats, places.handovers),
      snooze_checks: () => chats['chat.inbox']({ op: 'snoozeChecks' }),
      /** The same read as the owner's Inbox view: nothing is marked read or put away. */
      inbox: (args) => leadInbox(places, now, args.after as LeadCursor | undefined),
      dismiss_need: async (args) => {
        const question = optionalText(args, 'question') ?? '';
        const dismissed = [...new Set(chatIdsOf(args))].filter((id) => conn.prepare(WAITING_CHAT).get(id, question) !== undefined);
        for (const sessionId of dismissed) await chats['chat.inbox']({ op: 'dismiss', sessionId });
        return { dismissed: dismissed.length };
      },
    },
  };
}

type ChatAct = (sessionId: SessionId, args: Args) => Promise<unknown>;

function chatIdOf(value: string): SessionId {
  if (!isId('session', value)) throw new Error(`${value} is not a chat id`);
  return value;
}

/** The chats `chatIds` names: one or more chat or step session ids. */
function chatIdsOf(args: Args): SessionId[] {
  const named = Array.isArray(args.chatIds) ? (args.chatIds as string[]) : [];
  if (named.length === 0) throw new Error('chatIds must name the chats acted on');
  return named.map(chatIdOf);
}

/**
 * `chat`'s actions: list the chats, rename one, or read, send to, steer, stop, archive or unarchive each chat `chatIds`
 * names, each one chat procedure.
 * A step's session is read as any chat is; its runner belongs to its slice or workflow run, so sending to, steering or
 * stopping it is refused rather than waking it as a chat.
 */
function chatActs(conn: SqlConnection, chats: ChatProcedures): Record<string, ToolHandler> {
  const asChat = (id: SessionId): SessionId => {
    if (conn.prepare(AGENT_SESSION).get(id) !== undefined) throw new Error(`${id} is not a chat session: stop its slice or workflow run instead`);
    return id;
  };
  const acts: Record<string, ChatAct> = {
    read: (id) => chats['chat.transcript']({ sessionId: id }),
    stop: (id) => chats['chat.end']({ how: 'stop', sessionId: asChat(id) }),
    send: (id, args) => chats['chat.send']({ kind: 'message', sessionId: asChat(id), text: text(args, 'text') }),
    steer: (id, args) => chats['chat.send']({ kind: 'steer', sessionId: asChat(id), text: text(args, 'text') }),
    archive: (id) => chats['chat.update']({ set: 'archived', sessionId: id, archived: true }),
    unarchive: (id) => chats['chat.update']({ set: 'archived', sessionId: id, archived: false }),
  };
  /** Acts on each chat named, in turn. */
  const each = (act: ChatAct): ToolHandler => async (args) => {
    const results = [];
    for (const id of chatIdsOf(args)) results.push({ chat: id, result: await act(id, args) });
    return { results };
  };
  return {
    // the archived after the rest, as the chat rail's "all" read answers them
    list: (args) => chats['chat.list'](args.includeArchived === true ? { archived: 'all' } : {}),
    rename: (args) => chats['chat.update']({ set: 'title', sessionId: chatIdOf(text(args, 'chatId')), title: text(args, 'title') }),
    ...Object.fromEntries(Object.entries(acts).map(([name, act]) => [name, each(act)])),
  };
}

/**
 * `chat`'s handover actions, each through what the owner's window calls. Only a start asked of the caller's own chat
 * goes to the runner itself, since it must wait for the asking turn to end.
 */
function handoverActs(conn: SqlConnection, chats: ChatProcedures, handovers: PipelineToolPlaces['handovers']): Record<string, ToolHandler> {
  const chatOf = (args: Args): SessionId => chatIdOf(text(args, 'chatId'));
  return {
    handover_status: async (args) => {
      const { chat, draftRevision } = await chats['chat.item']({ sessionId: chatOf(args) });
      return { chatId: chat.sessionId, handover: chat.handover ?? null, draftRevision };
    },
    handover_start: async (args, caller) => {
      const sessionId = chatOf(args);
      // A wake is nobody asking, whichever chat would be handed over.
      const originTurnId = askingTurn(conn, caller.sessionId);
      if (originTurnId === null) throw new Error('A handover starts only from a turn the owner asked for');
      const request = { sessionId, requestId: text(args, 'requestId'), previousRequestId: args.previousRequestId as string | null, draftRevision: args.draftRevision as number };
      if (sessionId !== caller.sessionId) return chats['chat.update']({ set: 'handoverStart', ...request } as RpcInput<'chat.update'>);
      if (!handovers) throw new Error('This engine runs no chats');
      handovers.start({ ...request, originTurnId });
      return { ok: true, next: 'The handover starts once your reply ends: finish it now and change nothing else.' };
    },
    handover_cancel: (args) => chats['chat.update']({ set: 'handoverCancel', sessionId: chatOf(args), requestId: text(args, 'requestId') } as RpcInput<'chat.update'>),
    handover_suggestion: (args) => chats['chat.update']({ set: 'handoverSuggestion', sessionId: chatOf(args), choice: 'not_now' }),
    handover_read: async (args) => {
      const sessionId = chatOf(args);
      const incoming = (await chats['chat.item']({ sessionId })).chat.handover?.incoming;
      if (!incoming) throw new Error(`Chat ${sessionId} took over from no other chat`);
      // The brief is the first item of the chat that took over.
      const brief = (await chats['chat.transcript']({ sessionId, after: 0, limit: 1 })).items?.[0];
      if (brief?.kind !== 'lead_handover') throw new Error('The handover brief of this chat is missing');
      const full = brief.text ?? (await chats['chat.itemBlob']({ sessionId, itemId: brief.id })).text;
      return { from: incoming.from, capturedAt: incoming.capturedAt, sourceMode: incoming.sourceMode, text: full };
    },
  };
}
