// The engine's side of the server IPC: every message the server sends is checked against the contract and answered
// here, and the idle drain that leaves `project.db` and the Markdown records complete before the process exits.
import { effectiveProviderKey, isId, ProblemError, serverToEngine, type MachineNeed, type EngineToServer, type InboxHead, type RpcHandlerMap, type RpcInput, type RpcName, type RpcOutput, type RunId, type ServerToEngine, type WorkerRunnableAiTool } from '@relay-v3/contract';
import { backfillBlobSearch, backfillQuestionSummaries, backfillToolCallSummaries, DomainEventsStore, snoozeTimer, type BlobStore, type openProjectDatabase } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { LeaseError, type LeaseGrant, type Leased, type ResourceBudget } from '../pipeline/containment';
import { noMachine, type Machine } from '../pipeline/machine-need';
import type { CheckPlacement } from '../pipeline/project-check';
import type { CheckJobs } from '../pipeline/remote';
import { RELEASE_NOT_YET } from '../release/store';
import { CardReconciler } from './card-reconciler';
import { AutoCleanupScheduler } from '../files/cleanup';
import { checkActions } from '../efficiency/check-fix';
import { architectureHandlers, type ArchitectureService } from '../architecture/service';
import { chatFileHandlers } from './chat-files';
import { chatHandlers, chatViews, type ChatTurns, type Handovers, type SideQuestions } from './chat-handlers';
import { ChatQueue } from './chat-queue';
import { ChatReads, searchChat } from './chat-reads';
import { backfillTurnUsage, type UsageWatermark } from '../acp/usage-sync';
import { ProjectTerminal } from '../terminal/terminal';
import { ChatStreams } from './chat-stream';
import { ChatWrites } from './chat-writes';
import { filesHandlers } from './files-handlers';
import { liveSource } from './source';
import { earliestSnooze, inboxHeadSource, inboxSource, latestSender } from './inbox';
import { gitHandlers } from './git-handlers';
import { ViewHub, type ViewSource, type ViewSources } from './hub';
import type { PrSync } from '../git/milestone-branch';
import type { Worktrees } from '../git/worktrees';
import { openPulls } from './open-pulls';
import { planSource, quickTasksSource, roadmapPlan } from './plan';
import { roadmapScopeSource } from './roadmap-scope';
import { previewHandlers } from './preview-handlers';
import { projectHandlers, releasesSource, sliceSource } from './project-handlers';
import { onboardingHandlers } from './onboarding-handlers';
import { setupHandlers } from './setup-handlers';
import { baselineSource, settingsHandlers } from './settings-handlers';
import type { ReminderEngine } from '../pipeline/reminders';
import { baselineFailure, scheduledWork, triggerHandlers, triggersSource, type Triggers } from './triggers-view';
import { workRailSource } from './work-rail';

type ProjectConnection = ReturnType<typeof openProjectDatabase>;
type PullOutcome = Extract<EngineToServer, { type: 'handoff.pullAck' }>['outcome'];
type Snapshot<T extends ServerToEngine['type']> = Omit<Extract<ServerToEngine, { type: T }>, 'type'>;
type RpcCall = Extract<ServerToEngine, { type: 'rpc.call' }>;
type RpcAnswer = Extract<EngineToServer, { type: 'rpc.answer' }>['answer'];
type LeaseKind = Extract<EngineToServer, { type: 'lease.renew' }>['kind'];
type LeaseDenial = Extract<ServerToEngine, { type: 'lease.deny' }>['reason'];
type LeaseDenyDetail = Extract<ServerToEngine, { type: 'lease.deny' }>['detail'];
export type LeaseAnswer =
  | {
      readonly granted: true;
      readonly leaseId: string;
      readonly resourceBudget?: ResourceBudget | undefined;
      /** Set, with `cancelled`, when the slot is on a remote worker: `cancelled` aborts once the server takes it back. */
      readonly workerId?: string | undefined;
      readonly cancelled?: AbortSignal | undefined;
    }
  | { readonly granted: false; readonly reason: LeaseDenial; readonly detail?: LeaseDenyDetail };

/** Whether work can run on a remote worker: an AI turn names the tool it needs there, a check run just says `true`. */
export type RemoteAsk = boolean | WorkerRunnableAiTool;

/** Global concurrency lease client backed by `EngineSession` IPC. */
export interface LeaseClient {
  /** `remote`: the work can run on a remote worker, so the grant may name one. `need`: only a machine that fits it may be granted. */
  requestLease(kind: LeaseKind, runId: string, signal?: AbortSignal, remote?: RemoteAsk, need?: MachineNeed): Promise<LeaseAnswer>;
  /** Aborting `signal` gives up on the reply: it answers `expired`, and a grant that still arrives is released. */
  renewLease(leaseId: string, kind: LeaseKind, signal?: AbortSignal): Promise<'granted' | LeaseDenial>;
  releaseLease(leaseId: string): void;
}

const LEASE_RENEW_MS = 30_000;
/** How long a strict lease waits for a renewal's reply before counting the lease as lost. */
const LEASE_REPLY_MS = 15_000;
const SUMMARY_DEBOUNCE_MS = 250;

/** What work under a granted lease is told; `lost` is given for a strict lease alone. */
function grantOf(
  { leaseId, resourceBudget, workerId }: Extract<LeaseAnswer, { granted: true }>, asked: number, lost: AbortSignal | undefined,
): LeaseGrant {
  return {
    leaseId, budget: resourceBudget, waitMs: Math.max(0, Date.now() - asked),
    ...(lost ? { lost } : {}), ...(workerId === undefined ? {} : { workerId }),
  };
}

/** The grant `answer` gives, else why there is none. */
function granted(answer: LeaseAnswer, kind: LeaseKind, need: MachineNeed | undefined): Extract<LeaseAnswer, { granted: true }> {
  if (answer.granted) return answer;
  if (answer.reason === 'no_match' && need) throw noMachine(need, answer.detail);
  throw new LeaseError(`Could not acquire ${kind} lease (${answer.reason})`);
}

/** Runs `run` once `signal` aborts, at once if it already has; never without a signal. */
function whenAborted(signal: AbortSignal | undefined, run: () => void): void {
  if (signal?.aborted) run();
  else signal?.addEventListener('abort', run, { once: true });
}

/**
 * Acquires a global `kind` lease, renews it on an interval while `work` runs (re-acquiring if a renewal is denied,
 * retrying on subsequent ticks if re-acquire is transiently denied, so the supervisor never idles the engine mid-work),
 * and releases it when `work` settles. `work` is given the lease's id, the budget the server granted with it and how
 * long the request waited; with no lease client it runs at once, given no lease and no budget.
 *
 * A `strict` lease never re-acquires: a renewal that is denied, fails or gets no reply in time aborts the work's `lost`
 * signal, and once the work settles this rejects with that loss, whatever the work answered.
 *
 * `remote` work may be granted a slot on a remote worker (`workerId`). Such a lease is always strict, as its work cannot
 * move here, and the server cancelling it loses it at once.
 *
 * Work with a `need` is granted a fitting machine only; when there is none this rejects with `NoMachineError`.
 */
export async function withLease<T>(
  leases: LeaseClient | undefined,
  kind: LeaseKind,
  runId: string,
  work: (grant: LeaseGrant) => Promise<T>,
  signal?: AbortSignal,
  { strict = false, renewMs = LEASE_RENEW_MS, remote = false, need }: {
    readonly strict?: boolean; readonly renewMs?: number; readonly remote?: RemoteAsk; readonly need?: MachineNeed | undefined;
  } = {},
): Promise<T> {
  if (!leases) return work({ leaseId: null, budget: undefined, waitMs: 0 });
  const asked = Date.now();
  const acquired = granted(await leases.requestLease(kind, runId, signal, remote, need), kind, need);
  const { workerId, cancelled } = acquired;
  const isStrict = strict || workerId !== undefined;
  const lost = new AbortController();
  const grant = grantOf(acquired, asked, isStrict ? lost.signal : undefined);
  let leaseId: string | null = acquired.leaseId;
  let active = true;
  let renewing = false;
  const reacquireStop = new AbortController();
  const onCallerAbort = (): void => reacquireStop.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });
  const renewStop = new AbortController();
  const lose = (why: string, cause?: unknown): void => {
    if (!active || lost.signal.aborted) return;
    clearInterval(timer);
    lost.abort(new LeaseError(`Lost ${kind} lease (${why})`, { cause }));
    renewStop.abort();
  };
  const renewStrictly = async (held: string): Promise<void> => {
    const deadline = setTimeout(() => lose('renewal timed out'), LEASE_REPLY_MS);
    deadline.unref();
    try {
      const answer = await leases.renewLease(held, kind, renewStop.signal);
      if (answer !== 'granted') lose(answer);
    } catch (error) {
      lose('renewal failed', error);
    } finally {
      clearTimeout(deadline);
    }
  };
  const onCancelled = (): void => lose('its worker is gone');
  const timer = setInterval(() => {
    if (!active || renewing || signal?.aborted) return;
    renewing = true;
    const step = async (): Promise<void> => {
      if (isStrict) return renewStrictly(acquired.leaseId);
      if (leaseId !== null) {
        const answer = await leases.renewLease(leaseId, kind);
        if (!active || answer === 'granted') return;
        leaseId = null;
      }
      if (!active || reacquireStop.signal.aborted) return;
      const reacquired = await leases.requestLease(kind, runId, reacquireStop.signal, false, need);
      if (!reacquired.granted) return;
      if (active) leaseId = reacquired.leaseId;
      else leases.releaseLease(reacquired.leaseId);
    };
    void step().catch(() => undefined).finally(() => { renewing = false; });
  }, renewMs);
  timer.unref();
  whenAborted(cancelled, onCancelled);
  try {
    lost.signal.throwIfAborted();
    return await work(grant);
  } finally {
    active = false;
    reacquireStop.abort();
    renewStop.abort();
    signal?.removeEventListener('abort', onCallerAbort);
    clearInterval(timer);
    if (leaseId !== null) leases.releaseLease(leaseId);
    lost.signal.throwIfAborted();
  }
}

/** How a standalone project check may go to a worker: undefined without a lease client or a worker link to place with. */
export function placementOf(leases: LeaseClient | undefined, jobs: Partial<CheckJobs> | undefined): CheckPlacement | undefined {
  if (!leases || !jobs?.run || jobs.jobsDir === undefined || jobs.repoDir === undefined) return undefined;
  return {
    jobs: { run: jobs.run, jobsDir: jobs.jobsDir, repoDir: jobs.repoDir },
    lease: (remote, need) => (work, signal) => withLease(leases, 'test', randomUUID(), work, signal, { remote, need }),
  };
}

/** Runs work under a fresh `kind` lease from `leases` (each call its own run), or unleased when there is no client. */
export function leasedBy(leases: LeaseClient | undefined, kind: LeaseKind): Leased {
  return (work, signal) => withLease(leases, kind, randomUUID(), work, signal);
}

type Handlers = { readonly [T in ServerToEngine['type']]: (message: Extract<ServerToEngine, { type: T }>) => void | Promise<void> };
type BridgeReply = Extract<ServerToEngine, { type: 'preview.answer' | 'preview.error' | 'host.answer' | 'host.error' }>;

/** The procedures that write into the project's `records/`: none without a `recordsDir`, annotate only with a host bridge. */
function recordsHandlers(
  { conn, recordsDir, bridge }: EngineSessionOptions, now: () => number, onDeleted: (paths: readonly string[]) => void,
  chat: Pick<RpcHandlerMap, 'chat.open' | 'chat.send'>,
): Partial<RpcHandlerMap> {
  if (!recordsDir) return {};
  return { ...filesHandlers({ conn, recordsDir, now, onDeleted }), ...(bridge ? previewHandlers({ bridge, chat, recordsDir }) : {}) };
}

function terminalSession({ repoDir, sendFlushed, send }: EngineSessionOptions, signal: AbortSignal) {
  const terminal = new ProjectTerminal(repoDir, sendFlushed ?? send);
  const handlers = {
    'terminal.open': async size => {
      await terminal.open(size);
      return { ok: true };
    },
    'terminal.input': async input => {
      terminal.write(input);
      return { ok: true };
    },
    'terminal.resize': async size => {
      terminal.write(size);
      return { ok: true };
    },
    'terminal.restart': async size => {
      await terminal.close();
      signal.throwIfAborted();
      await terminal.open(size);
      return { ok: true };
    },
    'terminal.close': async () => {
      await terminal.close();
      return { ok: true };
    },
  } satisfies Partial<RpcHandlerMap>;
  return { terminal, handlers };
}

/** Slices built at once when the host names no figure: its default agent lease cap. */
const DEFAULT_PARALLEL_SLICES = 4;

/** How many slices `snapshots` lets this project build at once. */
export const parallelSlicesOf = (snapshots: Pick<Snapshots, 'maxParallelSlices'>): number => snapshots.maxParallelSlices ?? DEFAULT_PARALLEL_SLICES;

/** The host's latest pushes: null until the server has sent each one. */
export interface Snapshots {
  workflows: Snapshot<'snapshot.workflows'> | null;
  quota: Snapshot<'snapshot.quota'>['quota'] | null;
  config: Snapshot<'snapshot.config'>['config'] | null;
  /** Slices this project may build at once, as the host sized it; unset until it says (see `parallelSlicesOf`). */
  maxParallelSlices?: number | undefined;
  /** Decrypted per-subscription env secrets held in engine memory only; never persisted or exposed to views or tools. */
  secrets?: Snapshot<'snapshot.secrets'>['secrets'];
  /** The external MCP servers switched on for this project that can attach now: descriptors only, never a credential. */
  mcp?: Snapshot<'snapshot.mcp'>['servers'];
}

export interface EngineSessionOptions {
  readonly conn: ProjectConnection;
  /** The project's `blobs/`: chat payloads too large to keep inline in `items`. */
  readonly blobs: BlobStore;
  readonly send: (message: EngineToServer) => void;
  /** `send` for terminal output, Inbox heads and the final drain, which wait for the host: a buffered IPC transport resolves it only when its write has flushed. */
  readonly sendFlushed?: (message: EngineToServer) => Promise<void>;
  /** The project's repository: without it, `chat.files` stays unanswered, and the repository's own rules file, Dockerfiles and pull requests are not found. */
  readonly repoDir?: string;
  /** The project's GitHub repository, read once at startup: `null` = origin is not on GitHub, `undefined` = it could not be read (nothing is reported). */
  readonly githubRepo?: string | null;
  /** The project's worktrees: with them, reading the pull requests settles the open ones GitHub has merged or closed. */
  readonly worktrees?: Worktrees;
  /** The project's kept records (`records/`): what `roadmap.attach` attaches must be a file there; without it, attaching is refused. */
  readonly recordsDir?: string;
  /** Procedures this engine answers beyond its chat, roadmap, pipeline and efficiency ones. */
  readonly handlers?: Partial<RpcHandlerMap>;
  /** Runs chats' turns live; without it, an owner's message stays a queued turn. Closed by the drain. */
  readonly runner?: ChatTurns;
  /** Answers the owner's `/btw` side questions (`chat.btw`); without it they are refused. Closed by the drain, with the chats' runners. */
  readonly btw?: SideQuestions;
  /** Hands the primary Lead chat over to a fresh one; without it a handover cannot start. Closed by the drain, before the chats' runners. */
  readonly handovers?: Handovers;
  /** Views this engine serves beyond `plan`, `slice`, `roadmapScope`, `workRail`, `baseline`, `releases`, `quickTasks`, `inbox` and `chats`. */
  readonly views?: ViewSources;
  readonly version: string;
  /**
   * The live pipeline: told to carry on whenever the host's workflows or quota arrive, and closed by the drain (after
   * the chats' runners, before the database). Settings reads and GitHub nudges share its pull request reconciliation.
   */
  readonly pipeline?: {
    resume(): void;
    close(): Promise<void>;
    syncPullRequests(alwaysFastForward?: boolean): Promise<PrSync>;
    reconcilePull(isLinked: () => boolean): Promise<PullOutcome>;
  };
  /**
   * The agents' one hop to the host (`HostBridge`): given every preview and host reply, and closed first by the drain,
   * so a tool call still waiting on the host is refused rather than left hanging.
   */
  readonly bridge?: { receive(reply: BridgeReply): void; close(reason: Error): void; preview(tool: 'upstream', input: Record<string, never>): Promise<unknown> };
  /** The computers that could take this project's work, read when the project's environment status is asked for. */
  readonly machines?: () => Promise<readonly Machine[]>;
  /** Given what remote workers say about this engine's jobs. */
  readonly remoteJobs?: { receive(message: Extract<ServerToEngine, { type: 'worker.job' }>): void } & Partial<CheckJobs>;
  /**
   * The project's workflow triggers: served as the `triggers` view and procedures, fired by a failed baseline commit and
   * the host's `event.internal`, and summed up for the host as `sync.triggers` whenever one is written. Closed first by
   * the drain, which sends their final summary.
   */
  readonly triggers?: Triggers;
  /** Return only after committing the page and its accepted prefix. A failed import stays unacknowledged. */
  readonly importPreviews?: (failures: Snapshot<'handoff.previews'>['failures']) => void | Promise<void>;
  readonly reconcilePull?: (pull: Snapshot<'handoff.pull'>, signal: AbortSignal) =>
    Promise<PullOutcome>;
  readonly events?: { drain(): Promise<void> };
  /**
   * Durable chat reminders: listed and cancelled with the triggers, and their earliest due time is merged into
   * `sync.triggers` so hibernated engines wake on time.
   */
  readonly reminders?: Pick<ReminderEngine, 'nextScheduleAt' | 'scheduled' | 'cancel' | 'clearSent' | 'close'>;
  /** Codebase architecture scanner & incremental AI review service; closed with the drain. */
  readonly architecture?: Pick<ArchitectureService, 'get' | 'scan' | 'analyze' | 'planDeep' | 'cancel' | 'keepAsIs' | 'setEnabled' | 'setAutoRefresh' | 'setSchedule' | 'nextScheduleAt' | 'railState' | 'close'>;
  /** Lead wakes: closed first by the drain, so none touches the database once it is closed. */
  readonly wakes?: { close(): void };
  /** The agents' tools: the drain ends the project checks they started (after the chats' runners). */
  readonly tools?: { drain(): Promise<void> };
  /** Told when the owner carries on past a quota limit: for `subscriptionId`, or for every subscription when absent. */
  readonly onCarryOn?: (subscriptionId?: string) => void;
  /** Told whenever the host's quota snapshot arrives (after config and workflows on wake). */
  readonly onQuota?: () => void;
  /** Called once the drain has closed the database: the process may exit. */
  readonly onClosed: () => void;
  /** The longest a `sync.summary`, `sync.triggers` or `sync.inbox` push waits after the first change it sums up. */
  readonly summaryDebounceMs?: number;
  /** Global concurrency leases: a run of the project check (`pipeline.tests` `run`) holds a `test` lease; without it, it runs unleased. */
  readonly leases?: LeaseClient;
  readonly now?: () => number;
  /** Whether each message from the server, our own parent process, is checked in full (the default) or by its type alone. */
  readonly checkInFull?: boolean;
}

/** Counts `/all` shows for the project, each read through an index. In-flight releases (`pending`, `running`) and
 *  standalone runs (playbooks: no slice or release) count as `active`; only releases waiting on the owner (`held`, or non-`notYet` `awaiting_gate`) count as `releaseReady`. */
const SUMMARY = `SELECT
  (SELECT count(*) FROM slices WHERE state = 'active' AND hold_code IS NULL)
    + (SELECT count(*) FROM releases WHERE released_at IS NULL AND state IN ('pending', 'running'))
    + (SELECT count(*) FROM runs INDEXED BY runs_open WHERE ended_at IS NULL AND slice_id IS NULL AND release_id IS NULL AND state = 'active') AS active,
  (SELECT count(*) FROM slices WHERE state = 'queued') AS queued,
  (SELECT count(*) FROM releases WHERE released_at IS NULL AND (state = 'held' OR (state = 'awaiting_gate' AND NOT (${RELEASE_NOT_YET})))) AS releaseReady,
  coalesce((SELECT architecture_enabled FROM project_settings WHERE id = 1), 0) AS architectureEnabled`;

export class EngineSession {
  readonly snapshots: Snapshots = { workflows: null, quota: null, config: null, secrets: {}, mcp: [] };
  /** The ledger watermark of a `lifecycle.wake` whose backfill waits for the quota snapshot. */
  private wakeWatermark: UsageWatermark | null = null;
  private readonly hub: ViewHub;
  private readonly terminal: ProjectTerminal;
  private readonly streams: ChatStreams;
  /** Settles the chats' approval cards whose targets were settled elsewhere. */
  private readonly cards: CardReconciler;
  private readonly handlers: Partial<RpcHandlerMap>;
  private readonly leases = new Map<string, (answer: LeaseAnswer) => void>();
  private readonly abandonedLeases = new Set<string>();
  /** The slots held on remote workers, by lease id: each is aborted if the server cancels it. */
  private readonly placements = new Map<string, AbortController>();
  /** RPC calls still being answered: the drain waits for them before it closes the database. */
  private readonly calls = new Set<Promise<void>>();
  /** Aborted when the drain starts: stops long calls (a run of the project check) so the drain need not wait them out. */
  private readonly stopCalls = new AbortController();
  private readonly stopChanges: () => void;
  /** Cleans up old unlinked screenshots and uploads while this engine is awake; absent without `recordsDir`. */
  private readonly autoCleanup: AutoCleanupScheduler | undefined;
  private summaryTimer: NodeJS.Timeout | undefined;
  /** The `sync.*` messages the pending timer sends when it fires. */
  private readonly unsynced = new Set<'sync.summary' | 'sync.triggers' | 'sync.inbox'>();
  private readonly inboxHead: ViewSource<InboxHead>;
  private readonly headSender: ReturnType<typeof latestSender<InboxHead>>;
  /** The head last read, and the changes to its tables since. */
  private head: InboxHead | undefined;
  private readonly headChanges = new Map<string, Set<string | number>>();
  /** Brings a snoozed item back to the `inbox` view when it comes due with nothing written. */
  private readonly snoozes: ReturnType<typeof snoozeTimer>;
  private draining: Promise<void> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: EngineSessionOptions) {
    const { conn, send, triggers } = options;
    this.now = options.now ?? Date.now;
    this.reportPulls = openPulls(conn);
    backfillBlobSearch(conn, options.blobs); // once per project; afterwards one lookup by key
    backfillToolCallSummaries(conn, options.blobs); // reads only the blobs of tool calls still lacking their summary
    backfillQuestionSummaries(conn, options.blobs); // likewise for question and approval cards
    const reads = new ChatReads(conn, (hash) => options.blobs.read(hash), this.now);
    const queue = new ChatQueue(conn, options.blobs, this.now);
    const { worktrees, repoDir } = options;
    const { terminal, handlers: terminalHandlers } = terminalSession(options, this.stopCalls.signal);
    this.terminal = terminal;
    const git = worktrees && repoDir ? {
      views: { source: liveSource(conn, worktrees, repoDir, this.stopCalls.signal, call => this.track(call)) },
      handlers: gitHandlers({ conn, repoDir, worktrees, signal: this.stopCalls.signal }),
    } : { views: {}, handlers: {} };
    this.inboxHead = inboxHeadSource(conn, this.now);
    this.headSender = latestSender(async (head) => (options.sendFlushed ?? send)({ type: 'sync.inbox', head }));
    this.hub = new ViewHub(conn, {
      plan: () => planSource(conn),
      slice: ({ sliceId }) => sliceSource(conn, sliceId, options.blobs),
      roadmapScope: (scope) => roadmapScopeSource(conn, scope, () => this.snapshots.workflows?.workflows ?? null),
      workRail: ({ runId }) => workRailSource(conn, options.architecture && (() => options.architecture!.railState()), runId),
      ...git.views,
      baseline: () => baselineSource(conn),
      releases: () => releasesSource(conn),
      quickTasks: () => quickTasksSource(conn),
      inbox: ({ after }) => inboxSource(conn, this.now, after),
      ...(triggers ? { triggers: () => triggersSource(triggers, scheduledWork(conn, options.reminders)) } : {}),
      ...chatViews(reads),
      ...options.views,
    }, send);
    this.snoozes = snoozeTimer({ earliestSnooze: (now) => earliestSnooze(conn, now) }, () => this.hub.notify('inbox_state', '*'), this.now);
    this.snoozes.arm();
    this.streams = new ChatStreams(conn, reads, send);
    this.cards = new CardReconciler({
      conn, bus: conn, blobs: options.blobs, now: this.now, ...(options.recordsDir ? { recordsDir: options.recordsDir } : {}),
      targets: () => ({ workflows: this.snapshots.workflows?.workflows ?? null }),
    });
    this.cards.reconcileAll(); // what changed while the engine was cold: a restart mid-approval
    const onDeleted = (paths: readonly string[]): void => paths.forEach((path) => this.cards.note('file', path));
    if (options.recordsDir) {
      this.autoCleanup = new AutoCleanupScheduler({ conn, recordsDir: options.recordsDir, now: this.now, onDeleted });
      this.autoCleanup.start();
    }
    const checks = checkActions({
      conn, blobs: options.blobs, now: this.now, workflows: () => this.snapshots.workflows?.workflows, handlers: options.handlers,
    });
    const chat = chatHandlers(reads, new ChatWrites(conn, queue, this.now), queue, options.runner, options.btw, options.handovers, checks);
    const placement = placementOf(options.leases, options.remoteJobs);
    this.handlers = {
      'roadmap.get': ({ archived = 'active' }) => Promise.resolve(roadmapPlan(conn, archived, () => this.hub.value({ name: 'plan' }))),
      'pipeline.baseline': () => Promise.resolve(this.hub.value({ name: 'baseline' })),
      'release.list': () => Promise.resolve(this.hub.value({ name: 'releases' })),
      ...chat,
      'chat.search': (input) => Promise.resolve(searchChat(conn, input)),
      ...projectHandlers(conn, this.now, options.blobs, options.recordsDir),
      ...settingsHandlers(conn, options.repoDir, undefined, {
        signal: this.stopCalls.signal, now: this.now, blobs: options.blobs, ...(options.leases ? { lease: leasedBy(options.leases, 'test') } : {}),
        ...(placement ? { placement } : {}),
      }, process.env, options.worktrees, options.pipeline),
      ...onboardingHandlers(conn, options.repoDir, options.recordsDir, this.now),
      ...setupHandlers(conn, options.machines),
      ...(options.repoDir ? chatFileHandlers(options.repoDir) : {}),
      ...git.handlers,
      ...terminalHandlers,
      ...recordsHandlers(options, this.now, onDeleted, chat),
      ...(triggers ? triggerHandlers(triggers, scheduledWork(conn, options.reminders), options.reminders) : {}),
      ...(options.architecture ? architectureHandlers(options.architecture) : {}),
      ...options.handlers,
    };
    this.stopChanges = conn.onChange((change) => this.onDbChange(change));
    send({ type: 'lifecycle.ready', version: options.version });
    this.sendTriggersSync();
  }

  /** What each message from the server does; the compiler holds it to every message the contract names. */
  private readonly on: Handlers = {
    'snapshot.workflows': ({ workflows, catalog }) => {
      this.snapshots.workflows = { workflows, catalog };
      this.hub.notify('workflows', '*'); // roadmap cards showing slices with no run yet take the new steps
      this.cards.note('workflow', '*');
      this.options.pipeline?.resume();
    },
    // Once the host's tools are known, chats a restart left with queued messages run them.
    'snapshot.quota': ({ quota }) => {
      this.snapshots.quota = quota;
      this.backfillPending(); // before anything resumes: a turn that starts now must not be taken for one the ledger missed
      this.options.runner?.resume();
      this.options.pipeline?.resume();
      this.options.onQuota?.();
    },
    'snapshot.config': ({ config, maxParallelSlices }) => {
      // only a live raise starts queued slices; a first push is followed by the quota's resume, a cut drains by itself
      const raised = this.snapshots.config !== null && parallelSlicesOf({ maxParallelSlices }) > parallelSlicesOf(this.snapshots);
      this.snapshots.config = config;
      this.snapshots.maxParallelSlices = maxParallelSlices;
      if (raised) this.options.pipeline?.resume();
    },
    'snapshot.secrets': ({ secrets }) => void (this.snapshots.secrets = secrets),
    'snapshot.mcp': ({ servers }) => void (this.snapshots.mcp = servers),
    'handoff.previews': ({ failures }) => {
      if (!this.options.importPreviews) return;
      return this.track(Promise.resolve(this.options.importPreviews(failures)).then(() => {
        this.options.send({ type: 'handoff.previewsAck', through: failures[failures.length - 1]!.sequence });
      }));
    },
    'handoff.pull': ({ repo, prNumber, generation }) => {
      const { reconcilePull, send } = this.options;
      const pull = { repo, prNumber, generation };
      const result = reconcilePull ? reconcilePull(pull, this.stopCalls.signal) : this.reconcilePull(pull);
      return this.track(result.then(outcome => {
        send({ type: 'handoff.pullAck', ...pull, outcome });
      }));
    },
    'github.syncPullRequests': async () => { await this.options.pipeline?.syncPullRequests(); },
    'quota.carryOn': ({ subscriptionId }) => this.options.onCarryOn?.(subscriptionId),
    'lease.grant': ({ requestId, leaseId, resourceBudget, workerId }) => {
      let cancelled: AbortSignal | undefined;
      if (workerId !== undefined) {
        const placement = new AbortController();
        this.placements.set(leaseId, placement);
        cancelled = placement.signal;
      }
      this.answerLease(requestId, { granted: true, leaseId, resourceBudget, workerId, cancelled });
    },
    'lease.cancel': ({ leaseId }) => {
      this.placements.get(leaseId)?.abort();
      this.placements.delete(leaseId);
    },
    'lease.deny': ({ requestId, reason, detail }) => this.answerLease(requestId, { granted: false, reason, detail }),
    'worker.job': (message) => this.options.remoteJobs?.receive(message),
    'rpc.call': (message) => this.track(this.call(message)),
    'view.sub': ({ subId, view }) => this.subscribe(subId, view),
    'view.unsub': ({ subId }) => this.hub.unsubscribe(subId),
    'lifecycle.drain': message => this.drain(message),
    'lifecycle.shutdown': message => this.drain(message),
    // Already awake; the host's token ledger is told of any finished turn it missed (after `recover()` closed stale running ones).
    // The host sends this before its quota snapshot, which names the providers the backfill's buckets carry: it waits for it.
    // Reconcile `global.db`'s summary immediately in case a prior restart/crash left a stale count.
    'lifecycle.wake': ({ usageWatermark }) => {
      this.wakeWatermark = usageWatermark ?? null;
      if (this.snapshots.quota) this.backfillPending();
      this.sendSummary();
      this.syncInbox(true); // also clears the host's mark that the head may be out of date
    },
    'event.internal': ({ event, detail, at }) => this.options.triggers?.onEvent(event, { detail, at: new Date(at).toISOString() }),
    // The contract has no stream error to send: a stream this engine does not serve is the server's to route elsewhere.
    'stream.sub': ({ subId, stream }) => {
      if (stream.name === 'terminal') this.terminal.subscribe(subId);
      else if (this.streams.serves(stream)) this.streams.subscribe(subId, stream);
    },
    'stream.unsub': ({ subId }) => {
      this.terminal.unsubscribe(subId);
      this.streams.unsubscribe(subId);
    },
    // Each settles the agent's tool call that waits on it; a reply for none is dropped by the bridge.
    'preview.answer': (reply) => this.options.bridge?.receive(reply),
    'preview.error': (reply) => this.options.bridge?.receive(reply),
    'host.answer': (reply) => this.options.bridge?.receive(reply),
    'host.error': (reply) => this.options.bridge?.receive(reply),
  };

  private backfillPending(): void {
    const watermark = this.wakeWatermark;
    this.wakeWatermark = null;
    if (watermark) this.backfillUsage(watermark);
  }

  private backfillUsage(watermark: UsageWatermark): void {
    const providers = new Map((this.snapshots.quota?.subscriptions ?? []).map((subscription) => [subscription.id, effectiveProviderKey(subscription)]));
    try {
      backfillTurnUsage(this.options.conn, watermark, this.now(), this.options.send, (subscriptionId) => providers.get(subscriptionId) ?? subscriptionId);
    } catch (error) {
      // No final chunk: the host keeps holding live turns back, so none moves its watermark past the turns this
      // backfill failed to count; `project.db` keeps them, and the next wake backfills from the unchanged watermark.
      console.error('relay-engine: backfilling token usage failed', error);
    }
  }

  private async reconcilePull({ repo, prNumber }: Snapshot<'handoff.pull'>): Promise<PullOutcome> {
    const { pipeline, conn, githubRepo } = this.options;
    if (!pipeline) return 'pending';
    const linked = conn.prepare(`SELECT 1 FROM slices WHERE pr_state = 'open' AND pr_number = ?1
        AND github_pull_repo(pr_url) = ?2 COLLATE NOCASE
      UNION ALL SELECT 1 FROM milestones WHERE pr_state = 'open' AND pr_number = ?1
        AND github_pull_repo(pr_url) = ?2 COLLATE NOCASE LIMIT 1`);
    const isLinked = () => Boolean(linked.get(prNumber, repo));
    // A changed origin cannot prove that a saved link was removed or that its merge landed.
    if (githubRepo !== undefined && githubRepo !== repo.toLowerCase()) return isLinked() ? 'pending' : 'unlinked';
    return pipeline.reconcilePull(isLinked);
  }

  /** Handles one message from the server, always checking durable handoffs in full even on the trusted fast path. */
  async receive(raw: unknown): Promise<void> {
    const tagged = serverToEngine.parseTrusted(raw, false);
    const message = this.options.checkInFull === false && tagged.type !== 'handoff.previews' && tagged.type !== 'handoff.pull'
      ? tagged : serverToEngine.parse(raw);
    if (this.draining && message.type !== 'lifecycle.shutdown') return; // the database is closing: nothing new starts
    await (this.on[message.type] as (message: ServerToEngine) => void | Promise<void>)(message);
  }

  /** Answers procedure `name` as a server call would be, for the engine's own tools, which act through the same procedures; refused once draining. */
  answer<N extends RpcName>(name: N, input: RpcInput<N>): Promise<RpcOutput<N>> {
    if (this.draining) return Promise.reject(new Error('The engine is draining'));
    const handler = this.handlers[name] as ((input: RpcInput<N>) => Promise<RpcOutput<N>>) | undefined;
    if (!handler) return Promise.reject(new Error(`This engine does not answer ${name}`));
    const answered = handler(input);
    void this.track(answered.then(() => undefined, () => undefined)); // the drain waits for it before the database closes
    return answered;
  }

  /** Asks the server for a global concurrency lease; if aborted while waiting, releases any late grant so no slot leaks. */
  requestLease(kind: LeaseKind, runId: string, signal?: AbortSignal, remote: RemoteAsk = false, need?: MachineNeed): Promise<LeaseAnswer> {
    if (this.draining || signal?.aborted) return Promise.resolve({ granted: false, reason: 'expired' });
    const requestId = randomUUID();
    const id = isId('run', runId) ? runId : (randomUUID() as RunId);
    const placement = typeof remote === 'string' ? { remoteTool: remote } : remote ? { remote } : {};
    const needs = need ? { need: { os: [...need.os], ...(need.arch ? { arch: [...need.arch] } : {}), ...(need.labels ? { labels: [...need.labels] } : {}) } } : {};
    return this.awaitLease(requestId, { type: 'lease.request', requestId, kind, runId: id, ...placement, ...needs }, signal);
  }

  /**
   * Asks the server to keep a lease alive; answers `granted`, or why it was refused (`expired` once it lapsed). Once
   * the engine drains no answer can arrive, so the lease is `expired`.
   */
  renewLease(leaseId: string, kind: LeaseKind, signal?: AbortSignal): Promise<'granted' | LeaseDenial> {
    if (this.draining || signal?.aborted) return Promise.resolve('expired');
    const requestId = randomUUID();
    return this.awaitLease(requestId, { type: 'lease.renew', requestId, leaseId, kind }, signal)
      .then((answer) => (answer.granted ? 'granted' : answer.reason));
  }

  /** Releases a previously granted global concurrency lease back to the server. */
  releaseLease(leaseId: string): void {
    this.placements.delete(leaseId);
    if (!this.draining) this.options.send({ type: 'lease.release', leaseId });
  }

  /**
   * Leaves the project complete and closes it: pending view changes and dirty Markdown records are flushed, a bounded
   * `incremental_vacuum` and `optimize` run, the final `sync.summary` is sent, and SQLite is closed. Running chat turns
   * are cancelled and their runners ended first, so their last writes land. Runs once.
   */
  drain(request?: Extract<ServerToEngine, { type: 'lifecycle.drain' | 'lifecycle.shutdown' }>): Promise<void> {
    this.draining ??= this.close(request !== undefined);
    return this.draining;
  }

  /**
   * Waits for calls still being answered, then leaves the project complete. The database is closed and `onClosed`
   * called even when a step fails (a closed IPC channel, a failed flush); `lifecycle.drained` is sent only on success.
   */
  private async close(hostRequested: boolean): Promise<void> {
    let schedule: Extract<EngineToServer, { type: 'lifecycle.drained' }>['schedule'];
    const { conn, send } = this.options;
    try {
      try {
        await this.stopWriters();
        this.hub.flush();
        conn.maintain();
        this.syncInbox(true);
        this.sendSummary();
        if (hostRequested) schedule = this.wakeSchedule();
        else this.sendTriggersSync();
      } finally {
        this.hub.close();
        this.streams.close();
        this.cards.close();
        this.stopChanges();
        conn.db.close();
        await this.headSender.flushed(); // `onClosed` disconnects; a host that never reads kills this process past its grace
      }
      if (schedule) await (this.options.sendFlushed ?? send)({ type: 'lifecycle.drained', schedule });
      else send({ type: 'lifecycle.drained' });
    } finally {
      this.options.onClosed();
    }
  }

  /** The final schedule must include writes made by runners and handoffs as they stop. */
  private async stopWriters(): Promise<void> {
    const events = this.options.events?.drain();
    this.closeSchedulers();
    const cleaning = this.autoCleanup?.close(); // its timers stop now; a sweep under way is awaited below, before the database closes
    const archClosing = this.options.architecture?.close();
    clearTimeout(this.summaryTimer);
    this.summaryTimer = undefined;
    this.unsynced.clear();
    for (const answer of this.leases.values()) answer({ granted: false, reason: 'expired' }); // their grants are no longer received
    this.leases.clear();
    this.abandonedLeases.clear();
    this.stopCalls.abort();
    this.options.worktrees?.events.close();
    this.options.bridge?.close(new Error('The engine is draining')); // nor are the host's answers
    await events;
    // A failed terminal teardown must not skip the other runners or close SQLite under them.
    await this.options.handovers?.close(); // an attempt under way ends first: it retires a chat's runner
    const terminal = this.terminal.close().catch(error => console.error('relay-engine: closing terminal failed', error));
    await Promise.all([terminal, this.options.runner?.close(), this.options.btw?.close()]);
    await this.options.tools?.drain();
    await this.options.pipeline?.close();
    await Promise.allSettled(this.calls);
    await Promise.allSettled([cleaning, archClosing]);
  }

  /** Keeps `call` among the calls the drain waits for until it settles. */
  private track(call: Promise<void>): Promise<void> {
    this.calls.add(call);
    return call.finally(() => this.calls.delete(call));
  }

  /** Sends a lease message and waits for its reply; abandoned on abort, so a late grant is released by `answerLease`. */
  private awaitLease(requestId: string, message: EngineToServer, signal?: AbortSignal): Promise<LeaseAnswer> {
    return new Promise((resolve) => {
      const onAbort = (): void => {
        if (!this.leases.delete(requestId)) return;
        this.abandonedLeases.add(requestId);
        resolve({ granted: false, reason: 'expired' });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.leases.set(requestId, (answer) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(answer);
      });
      this.options.send(message);
    });
  }

  private answerLease(requestId: string, answer: LeaseAnswer): void {
    if (this.abandonedLeases.delete(requestId)) {
      if (answer.granted && !this.draining) this.options.send({ type: 'lease.release', leaseId: answer.leaseId });
      return;
    }
    this.leases.get(requestId)?.(answer);
    this.leases.delete(requestId);
  }

  /** Reports the Inbox head when it differs from the one last read, or `always`. */
  private syncInbox(always = false): void {
    const before = this.head;
    this.head = before === undefined ? this.inboxHead.load() : this.inboxHead.update(before, this.headChanges);
    this.headChanges.clear();
    if (always || this.head !== before) this.headSender.offer(this.head);
  }

  /** A pending timer is never pushed back, so sustained writes cannot starve what it sends. */
  private scheduleSync(type: 'sync.summary' | 'sync.triggers' | 'sync.inbox'): void {
    if (this.draining) return;
    this.unsynced.add(type);
    this.summaryTimer ??= setTimeout(() => {
      this.summaryTimer = undefined;
      const { conn } = this.options;
      if (!this.draining && conn.db.isOpen) {
        if (this.unsynced.has('sync.summary')) this.sendSummary();
        if (this.unsynced.has('sync.triggers')) this.sendTriggersSync();
        if (this.unsynced.has('sync.inbox')) this.syncInbox();
      }
      this.unsynced.clear();
    }, this.options.summaryDebounceMs ?? SUMMARY_DEBOUNCE_MS);
    this.summaryTimer.unref();
  }

  private onDbChange(change: { readonly table: string; readonly entityId: string | number }): void {
    const { triggers } = this.options;
    if (['slices', 'milestones', 'releases', 'runs', 'project_settings'].includes(change.table)) this.scheduleSync('sync.summary');
    if (this.movesWakeHint(change.table)) this.scheduleSync('sync.triggers');
    if (change.table === 'inbox_state') this.snoozes.arm();
    if (this.inboxHead.tables.has(change.table)) {
      const ids = this.headChanges.get(change.table) ?? new Set();
      this.headChanges.set(change.table, ids.add(change.entityId));
      this.scheduleSync('sync.inbox');
    }
    // After the committer's own work: a trigger's run is its own transaction, and its failure is never the committer's.
    if (triggers && change.table === 'baselines') queueMicrotask(() => this.fireOnBaseline(triggers, change.entityId));
  }

  /** Whether a write to `table` may move what `sync.triggers` tells the host: a trigger, a reminder, or the audit schedule. */
  private movesWakeHint(table: string): boolean {
    const { triggers, reminders, architecture } = this.options;
    return (table === 'workflow_triggers' && !!triggers) || (table === 'chat_reminders' && !!reminders)
      || (table === 'project_settings' && !!architecture);
  }

  private closeSchedulers(): void {
    this.snoozes.close();
    this.options.wakes?.close();
    this.options.triggers?.close(); // no schedule or event starts a run while the drain ends the rest
    this.options.reminders?.close(); // no reminder wakes a chat while the drain ends the rest
  }

  private sendTriggersSync(): void {
    if (this.options.triggers || this.options.reminders || this.options.architecture) this.options.send({ type: 'sync.triggers', ...this.wakeSchedule() });
  }

  /**
   * What the host wakes this engine by once it hibernates: the earliest trigger, reminder, audit or pending event delivery,
   * and whether a preview crash fires anything.
   */
  private wakeSchedule() {
    const { triggers, reminders, architecture, conn, blobs } = this.options;
    const summary = triggers ? triggers.scheduleSummary() : { nextScheduleAt: null, hasPreviewTrigger: false };
    const times = [summary.nextScheduleAt, reminders?.nextScheduleAt() ?? null, architecture?.nextScheduleAt() ?? null, new DomainEventsStore(conn, blobs).nextDue()]
      .filter((at): at is number => at !== null);
    const nextScheduleAt = times.length > 0 ? Math.min(...times) : null;
    return { nextScheduleAt, hasPreviewTrigger: summary.hasPreviewTrigger };
  }

  /** Fires the `baseline_failed` triggers when baseline `baselineId` was kept as failed. */
  private fireOnBaseline(triggers: Triggers, baselineId: string | number): void {
    if (this.draining) return;
    try {
      const facts = baselineFailure(this.options.conn, baselineId);
      if (facts) triggers.onEvent('baseline_failed', facts);
    } catch (error) {
      console.error('relay-engine: the baseline_failed triggers did not fire:', error);
    }
  }

  private readonly reportPulls: ReturnType<typeof openPulls>;

  private sendSummary(): void {
    this.reportPulls(this.summary(), this.options.githubRepo, this.options.send);
  }

  private summary(): Extract<EngineToServer, { type: 'sync.summary' }>['summary'] {
    const { architectureEnabled, ...counts } = this.options.conn.prepare(SUMMARY).get() as {
      active: number; queued: number; releaseReady: number; architectureEnabled: number;
    };
    // The project's title is the server's to keep (in `global.db`); the engine reports only what `project.db` holds.
    return { title: '', ...counts, updatedAt: this.now(), ...(architectureEnabled === 1 ? { architectureEnabled: true } : {}) };
  }

  private subscribe(subId: string, view: Extract<ServerToEngine, { type: 'view.sub' }>['view']): void {
    // The contract has no view error to send: a view this engine does not serve is the server's to route elsewhere.
    if (this.hub.serves(view)) this.hub.subscribe(subId, view);
  }

  private async call({ callId, call }: RpcCall): Promise<void> {
    const handler = this.handlers[call.name] as ((input: unknown) => Promise<unknown>) | undefined;
    if (!handler) {
      this.options.send({ type: 'rpc.error', callId, error: { code: 'notFound', message: `This engine does not answer ${call.name}`, reason: 'not_available_here' } });
      return;
    }
    try {
      const output = await handler(call.input);
      this.options.send({ type: 'rpc.answer', callId, answer: { name: call.name, output } as RpcAnswer });
    } catch (error) {
      this.options.send({ type: 'rpc.error', callId, error: error instanceof ProblemError ? { code: 'failed', message: error.message, ...error.payload } : { code: 'failed', message: error instanceof Error ? error.message : String(error) } });
    }
  }
}

