import type { ProductView } from '../shared/contracts/product';
import { Activity } from './activity';
import { diskReader, Health, pidAlive } from './health/Health';
import type { TaskEvent } from './orchestration/Orchestrator';
import type { RelayActions } from './orchestration/relayActions';
import { Upkeep } from './knowledge/Upkeep';
import { deleteInternalChats } from './store/deleteChat';
import { pruneLeftovers } from './changes/leftovers';
import { runtimeRequests, type ChangeEvent, type StreamDelta, type RuntimeRequestName, type RuntimeResponse, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { validate } from '../shared/validate';
import { JournalStore } from './store/JournalStore';
import { MilestoneTags } from './slices/MilestoneTags';
import { ProjectChats } from './sessions/ProjectChats';
import { ProjectState } from './store/ProjectState';
import { OrchestrationStore } from './store/OrchestrationStore';
import { StoreCore, silentLog, type Outcome } from './store/StoreCore';
import { ProcessRegistry, type ReconcileReport } from './processes/ProcessRegistry';
import { homedSpawner, NodeProcessInspector, NodeProcessSpawner } from './processes/ProcessSpawner';
import { SessionManager } from './sessions/SessionManager';
import type { RiskRules, Tier } from './review/risk';
import { Changes } from './changes/Changes';
import { ShellCommandRunner, type CommandRunner } from './commands/CommandRunner';
import { Consents } from './store/Consents';
import { Checks } from './checks/Checks';
import { NewCore } from './core/NewCore';
import { lookCopiesOf, type LookCopies } from './core/lookCopy';
import { PlanRows } from './plan/PlanRows';
import { Pipeline } from './core/pipeline';
import { approvedOf, heldOf, nowSaid, progressOf, proofOf as coreProofOf, reviewOf, shownAs, stateOf, timesOf, triesOf } from './core/sliceLog';
import { heldToBuild } from '../shared/core';
import { Receipts } from './receipts/Receipts';
import type { Run } from '../shared/contracts/orchestration';
import { SliceRuns } from './slices/SliceRuns';
import { FullRuns } from './checks/FullRuns';
import { SliceRecords } from './slices/SliceRecords';
import { SliceQuestions } from './slices/SliceQuestions';
import { FileChanges } from './slices/FileChanges';
import type { ActivityEntry, SliceDelivered, SliceRecord, SliceState, SliceView } from '../shared/contracts/slices';
import { Milestones } from './slices/Milestones';
import { ProductRuns } from './product/ProductRuns';
import { ProductRefresh } from './product/ProductRefresh';
import { sliceLabel } from '../shared/refresh';
import { UsageService } from './usage/UsageService';
import { RunFolders } from './worktrees/RunFolders';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { Blobs } from './store/Blobs';
import { Worktrees } from './worktrees/Worktrees';
import { ToolServer } from './mcp/ToolServer';
import { Orchestrator } from './orchestration/Orchestrator';
import type { ToolContext } from './orchestration/tools';
import { NodeGitRunner, type GitRunner } from './git/Git';
import { GitActivity } from './git/GitActivity';
import type { Session } from '../shared/contracts/journal';
import type { LimitStop } from '../shared/contracts/dashboard';
import { Releases } from './release/Releases';
import { PullRequests } from './release/PullRequests';
import { landNow, prepareCopy, sliceSubject } from './landing/landCore';
import { landOrPutUp } from './landing/landPipeline';
import { checkFoundIn, commitLineOf } from './replyParsing';
import { chatRequests } from './requests/chatRequests';
import { sessionRequests } from './requests/sessionRequests';
import { sliceRequests } from './requests/sliceRequests';
import { projectRequests } from './requests/projectRequests';
import { requestParts } from './requests/requestParts';
import { sessionDeps, processBrowsers, processHome } from './wiring/sessions';
import { newCoreDeps, usageDeps } from './wiring/usage';
import { milestonesDeps, worktreeHooks } from './wiring/milestones';
import { productRefreshDeps, leaveProduct, answerListeners } from './wiring/product';
import { orchestratorDeps, findCheck, sliceRecordsDeps, pullRequestsDeps, releasesDeps } from './wiring/slices';
import { pipelineDeps, fullRunsDeps, sliceRunsDeps } from './wiring/pipeline';
import { toolContext, toolServerHandlers } from './wiring/tools';
import { checkAndTell, checkFor, coreActivity, retireSliceResults, revertIfAsked, sliceEnded } from './sliceEnd';
import { carryOnAfterLimit, carryOnWhenLimitsReset, limitStops, reachedResetAt, readUsage, readUsageWhenQuiet, rememberLimitReset } from './limitCarryOn';
import { accounts, offered, offeredAt, takeReading } from './readings';
import { start, copyOnlyOf, ownsChat, inOthersCopy, inOwnCopy } from './start';
import { liftQuiet } from './restart';
import { shutdown, freeze, close } from './stopping';
import { relayTouched, keepRelayFolder, closeFinishedJobs, bringInJobCopies, trimIdle, warmChats, retired, removeLeftoverCopies, tidyPayloads, chatBusy } from './housekeeping';
import { answerConsult, rewatchConsults, endSliceQuestions, settleChat, dismissNeed, withdrawStaleQuestions, withdrawOrphanCards } from './openQuestions';
import { agentEnv, delivered, testCommandOf, plannedCheck } from './coreFacts';
import { isOutcome, type RuntimeDeps, type RecoveryReport, type SharedReading, type LandResult, type Handlers } from './runtimeTypes';

export { checkFoundIn, commitLineOf };
export type { RuntimeDeps, RecoveryReport, SharedReading, LandResult };

/**
 * The headless core (brief, section 6). It owns the store, and answers its clients (the VS Code
 * host and the MCP server) through `request` and `onChange`. No `vscode` here.
 */
export class Runtime {
  readonly journal: JournalStore;
  readonly orchestration: OrchestrationStore;
  /** What opening the store found in flight from before a restart, and marked as such. */
  readonly recovery: RecoveryReport;
  readonly processes: ProcessRegistry;
  readonly sessions: SessionManager;
  readonly changes: Changes;
  readonly orchestrator: Orchestrator;
  readonly consents: Consents;
  readonly usage: UsageService;
  readonly checks: Checks;
  /** The new core, switched on one project at a time (docs/plans/relay-core.md): whether it is on, its merge, its baseline. */
  /** A project's plan as rows of the store, once it was moved there (docs/plans/relay-core.md, rule 2; `src/plan/PlanStore.ts`). */
  readonly planRows: PlanRows;
  readonly newCore: NewCore;
  readonly receipts: Receipts;
  /** The new core's slice pipeline (docs/plans/relay-core.md, rule 3). */
  readonly pipeline: Pipeline;
  readonly upkeep: Upkeep;
  /** Relay watching itself for the kinds of trouble it has had (see `Health`). */
  readonly health: Health;
  /** Whether anything is still working on a job, a chat or a slice: the one answer everywhere (see `Activity`). */
  readonly activity: Activity;

  /**
   * The time, by the engine's clock: what everything that is compared with times in the store uses
   * (tests set it). Timeouts and stopwatches measure real time, and use the real clock.
   */
  now(): number {
    return this.core.clock.now();
  }

  /** Where agents' profile roots are made, when there is such a place (`RuntimeDeps.profilesHome`). */
  profilesHome: string | undefined;

  agentEnv(session: { id: string; cwd?: string | null }, own: Record<string, string> | undefined): Record<string, string> {
    return agentEnv(this, session, own);
  }

  delivered(project: string, specPath: string, checks: { met: number; total: number }, product: Pick<ProductView, 'run' | 'backups'>): SliceDelivered | null {
    return delivered(this, project, specPath, checks, product);
  }

  testCommandOf(project: string): string | undefined {
    return testCommandOf(this, project);
  }

  plannedCheck(project: string, lanes: string[], reviewers: string[]): Tier {
    return plannedCheck(this, project, lanes, reviewers);
  }
  /** A milestone's release, the last step of the pipeline (rule 7): prepared when its last slice is merged. */
  readonly releases: Releases;
  /** Pull-request mode: a slice's work put up for the project's own checks, in place of being merged by Relay. */
  readonly pullRequests: PullRequests;
  readonly pullRequestMode: (project: string) => boolean;
  /** Relay's own folder for copies of projects (the new core's merge and update copies are made in it). */
  /** Where build copies are made (`<home>/worktrees`), when they are. */
  readonly copiesHome: string | undefined;
  /** The Relay home this Relay is (`RuntimeDeps.relayHome`). */
  readonly relayHome: string;
  /** Whether this store is this home's (`ownStore`), once read. */
  storeOwned: boolean | undefined;
  /** The store is another Relay home's (copied from it): nothing is carried on or started by itself, for the whole run. */
  othersStore = false;
  releaseSoon: NodeJS.Timeout | undefined;
  readonly slices: SliceRuns;
  /** One record per roadmap slice: the only truth about where it is, and what merges approved work. */
  readonly sliceRecords: SliceRecords;
  /** Which slice a question is about, and its one question (docs/how-relay-works.md, "One question, one place"). */
  readonly sliceQuestions: SliceQuestions;
  /** The record of the work: each file an agent changed for a job, turn by turn, with its reason. */
  readonly fileChanges: FileChanges;
  /** Milestones as branches: where slices are merged, and merged into the project when all are done. */
  readonly milestones: Milestones;
  /** Running the product for the owner to test: main, or a milestone's work so far. */
  readonly product: ProductRuns;
  /** Brings the running product up to date by itself after a merge changes files (the recipe's `refresh`). */
  readonly refresh: ProductRefresh;
  readonly commands: CommandRunner;
  readonly worktrees: Worktrees | undefined;
  /** Everything Relay does with git, and what it left behind (Library › Git). */
  readonly git: GitActivity;
  readonly tools: ToolContext;
  /** What Relay's screens can do, offered to agents as tools: set by the host once its own parts exist. */
  relayActions: RelayActions | undefined;
  /**
   * The roadmap as agents are told it, for a project: set by the host from the plan its screens are drawn from
   * (`planStatusText` in src/shared/planStatus.ts), so the `roadmap_status` tool and a fresh start's project state
   * can never say other than the Board does. Undefined for a folder that is not the host's project.
   */
  roadmapText: ((project: string) => string | undefined) | undefined;
  readonly toolServer: ToolServer;
  readonly carryOn: boolean;
  readonly riskRulesOf: (project: string) => RiskRules;
  readonly signedIn = new Map<string, { label: string | null; email: string | null; plan: string | null }>();
  /** What each AI tool offers, as read in another project, and when (newer than this project's own reading wins). */
  readonly offeredElsewhere = new Map<string, { options: unknown[]; at: number }>();
  /** Where a reading this project made is sent to be shared (the app's other projects); nowhere by default. */
  shareReading: (reading: SharedReading) => void = () => undefined;
  readonly trials = new Map<string, { command: string; args: string[]; env?: Record<string, string> }>();
  readonly core: StoreCore;
  /** What a slice's plan says of how it is built (the host's reading of it). */
  readonly slicePlanOf: RuntimeDeps['slicePlan'];
  /** Small things remembered for this project between runs (the app's replacement for VS Code's workspace state). */
  readonly projectState: ProjectState;
  /** Each milestone's short tag, given once and kept. */
  readonly milestoneTags: MilestoneTags;
  /** Each project's own chat with the agent in charge, and Relay's notes in it. */
  readonly projectChats: ProjectChats;
  /** The full test run and its time budget (D.6). */
  readonly fullRuns: FullRuns;
  fullRunTimer: NodeJS.Timeout | undefined;
  /** The reading of each AI tool's usage that waits for replies to stop coming (see `readUsageWhenQuiet`). */
  readonly usageSoon = new Map<string, NodeJS.Timeout>();
  readonly usageQuietMs: number;
  /** The kinds of AI tool the team's agents run on. */
  readonly runnerKinds: () => string[];
  private readonly recordsHome: string | undefined;
  readonly storeQuietMs: number;
  stopping = false;
  /** When each usage limit that stopped work was last seen to start again, by AI tool (`carryOnWhenLimitsReset`). */
  readonly limitsSeen = new Map<string, number>();
  limitTimer: NodeJS.Timeout | undefined;
  readonly toolNameFor: (runnerKind: string) => string | undefined;
  /** Nothing is started by Relay itself yet (`RuntimeDeps.quiet`): lifted by the owner's first message. */
  quietStart = false;
  /** A quiet start held back carrying work on and starting work by itself, until the owner writes (`liftQuiet`). */
  held = false;
  /** Looks at every project's milestones for a release to prepare (set by `start`). */
  releaseAll: () => void = () => undefined;
  readonly gitRunner: GitRunner;
  readonly lookCopies: LookCopies;
  /** A spec's acceptance items, when the host can read them. */
  readonly acceptanceItems: NonNullable<RuntimeDeps['acceptance']>['items'] | undefined;
  private readonly handlers: Handlers;

  /** `askLead`, with the engine's dependencies. */
  private readonly leadAsks: (folder: string, text: string) => Promise<string | undefined>;

  constructor(deps: RuntimeDeps) {
    // (the roadmap as agents are told it: the host's, written from the plan its screens show; without a host, what the engine was given)
    const roadmapOf = (project: string | undefined): string | undefined => (project ? (this.roadmapText?.(project) ?? deps.roadmapStatus?.(project)) : undefined);
    this.gitRunner = deps.git ?? new NodeGitRunner();
    this.openProjects = () => deps.projects?.() ?? [];
    this.acceptanceItems = deps.acceptance ? (input) => deps.acceptance?.items(input) : undefined;
    this.carryOn = deps.continueAfterRestart !== false;
    this.quietStart = deps.quiet === true;
    this.relayHome = nodePath.resolve(deps.relayHome ?? process.env.RELAY_HOME ?? nodePath.join(os.homedir(), '.relay'));
    this.lookCopies = lookCopiesOf({ home: this.relayHome, git: this.gitRunner, parts: () => ({ journal: this.journal, newCore: this.newCore }) });
    this.leadAsks = (folder, text) => this.askAside(deps, folder, text);
    this.toolNameFor = (kind) => deps.toolNameFor?.(kind);
    this.riskRulesOf = (project) => deps.riskRules?.(project) ?? {};
    const startedAt = (deps.clock ?? { now: () => Date.now() }).now();
    const inspector = deps.inspector ?? new NodeProcessInspector();
    this.health = new Health(() => ({ journal: this.journal, store: this.orchestration, worktrees: this.worktrees, activity: this.activity, isLive: (id) => this.sessions.isLive(id), pidAlive, groupAlive: (pid) => inspector.groupAlive(pid), disk: diskReader(this.relayHome, deps.storePath, deps.worktreesHome), startedAt }));
    // (every warning Relay logs is counted, so one that keeps coming back is noticed)
    const watched = this.health.watch(deps.log ?? silentLog);
    this.core = new StoreCore({ path: deps.storePath, clock: deps.clock, ids: deps.ids, log: watched });
    this.slicePlanOf = deps.slicePlan;
    this.journal = new JournalStore(this.core);
    // (a project's pictures and long tool outputs are kept as files beside its store; one in memory keeps them in its rows)
    const projectUploadsDir = deps.storePath !== ':memory:' ? nodePath.join(nodePath.dirname(deps.storePath), 'uploads') : undefined;
    if (deps.storePath !== ':memory:') {
      this.journal.blobs = new Blobs(nodePath.join(nodePath.dirname(deps.storePath), 'blobs'));
    }
    this.storeQuietMs = deps.timing?.storeQuietMs ?? 30_000;
    this.orchestration = new OrchestrationStore(this.core);
    this.sliceQuestions = new SliceQuestions({ journal: this.journal, store: this.orchestration });
    this.projectState = new ProjectState(this.core, this.core.clock);
    this.milestoneTags = new MilestoneTags(this.core);
    this.planRows = new PlanRows(this.core);
    this.projectChats = new ProjectChats({
      core: this.core,
      journal: this.journal,
      openClosed: (input) => this.sessions.openClosed(input),
      agents: () => deps.agents?.() ?? [],
    });
    this.activity = new Activity(this.orchestration, this.journal);
    this.recovery = this.core.transaction(() => ({ ...this.journal.recover(), ...this.orchestration.recover() }));
    if (Object.values(this.recovery).some((count) => count > 0)) {
      this.core.log.info('runtime.recovered', { ...this.recovery });
    }

    const log = watched;
    const clock = this.core.clock;
    // (everything Relay starts carries its home, by which it is known as this Relay's at the next start)
    const spawner = homedSpawner(deps.spawner ?? new NodeProcessSpawner(), this.relayHome);
    this.processes = new ProcessRegistry(this.orchestration, inspector, clock, log, {
      termGraceMs: deps.timing?.termGraceMs ?? 3000,
      killGraceMs: deps.timing?.killGraceMs ?? 2000,
      pollMs: deps.timing?.pollMs ?? 50,
    }, processBrowsers(this, deps), processHome(this));
    this.changes = new Changes(deps.git ?? new NodeGitRunner(), log, deps.recordsHome);
    this.recordsHome = deps.recordsHome;
    this.profilesHome = deps.profilesHome;
    this.usageQuietMs = deps.timing?.usageQuietMs ?? 30_000;
    this.runnerKinds = () => [...new Set((deps.agents?.() ?? []).map((agent) => agent.runnerKind))];
    this.sessions = new SessionManager(sessionDeps(this, deps, { log, clock, spawner, roadmapOf, projectUploadsDir }));

    this.consents = new Consents(this.core, () => deps.permissions?.() !== 'ask');
    this.commands = deps.commands ?? new ShellCommandRunner(spawner, this.processes, deps.commandShell ?? 'login', inspector);
    this.copiesHome = deps.worktreesHome;
    this.newCore = new NewCore(newCoreDeps(this, deps, { log }));
    this.usage = new UsageService(usageDeps(this, deps, { log }));
    // After a reply, the runner's limits are read again (at most once a minute), once replies have stopped coming:
    // routing must not use stale numbers, and a reading must not start an AI tool of its own after every reply of a
    // busy job. (Not after a reply in a chat of Relay's own: the reading itself is one.)
    this.sessions.onTurnEnded(({ session }) => !this.journal.isInternal(session.id) && readUsageWhenQuiet(this, session.runnerKind));
    this.fileChanges = new FileChanges({ core: this.core, store: this.orchestration, journal: this.journal, log });
    this.sessions.onTurnEnded(({ session, turn }) => this.fileChanges.turnEnded(session, turn));
    this.worktrees = deps.worktreesHome
      ? new Worktrees({ core: this.core, git: deps.git ?? new NodeGitRunner(), changes: this.changes, commands: this.commands, consents: this.consents, log, home: deps.worktreesHome })
      : undefined;
    this.git = new GitActivity({ core: this.core, git: deps.git ?? new NodeGitRunner(), log, worktrees: () => this.worktrees, runState: (runId) => this.orchestration.getRun(runId)?.state, runInfo: (runId) => ((run) => (run ? { title: run.objective.split('\n')[0].slice(0, 100), agent: this.journal.getSession(run.coordinatorSessionId)?.agentName ?? null } : undefined))(this.orchestration.getRun(runId)) });
    if (this.worktrees) {
      worktreeHooks(this, this.worktrees, deps);
    }
    this.milestones = new Milestones(milestonesDeps(this, deps, { log }));
    this.product = new ProductRuns({ core: this.core, commands: this.commands, log, worktrees: () => this.worktrees, milestones: () => this.milestones, slices: () => this.sliceRecords, backupsOf: deps.backupsOf, portOwner: deps.portOwner, answers: deps.addressAnswers, ask: deps.readFailedStarts === false ? undefined : (project, text) => this.askAside(deps, project, text), state: this.projectState });
    this.refresh = new ProductRefresh(productRefreshDeps(this, deps, { log }));
    // (a copy removed by any path, by hand, replaced by a newer build or tidied away, stops the product running from it first)
    if (this.worktrees) {
      leaveProduct(this, this.worktrees);
    }
    const folders = new RunFolders({ worktrees: this.worktrees, store: this.orchestration, journal: this.journal, sessions: this.sessions, consents: this.consents, log, milestones: () => this.milestones, prepared: (run, folder) => revertIfAsked(this, run, folder) });
    answerListeners(this);
    this.orchestrator = new Orchestrator(orchestratorDeps(this, deps, { log, folders }));
    const gitRunner = deps.git ?? new NodeGitRunner();
    this.checks = new Checks({ store: this.orchestration, changes: this.changes, commands: this.commands, consents: this.consents, sessions: this.sessions, log });
    // (on the new core the test command is the recipe's, and a command run in a copy is given the copy's own ports)
    this.checks.recipe = { test: (project) => this.newCore.testCommand(project), env: (cwd, project) => this.newCore.envFor(cwd, project) };
    // (each run's whole output, beside the project's store; where nothing says, in the system's temporary folder)
    this.checks.outputDir = (project) => (deps.backupsOf ? nodePath.join(nodePath.dirname(deps.backupsOf(project)), 'test-output') : nodePath.join(os.tmpdir(), 'relay-test-output', createHash('sha1').update(project).digest('hex').slice(0, 12)));
    this.checks.findCheck = findCheck(this, deps);
    this.receipts = new Receipts({ store: this.orchestration, journal: this.journal, worktrees: this.worktrees, changes: this.changes, git: gitRunner, clock, log, stalePacks: deps.stalePacks });
    this.upkeep = new Upkeep({ journal: this.journal, sessions: this.sessions, changes: this.changes, worktrees: this.worktrees, log, agents: () => deps.agents?.() ?? [], host: deps.knowledgeUpkeep, guarded: (sessionId) => this.guarded(sessionId), sealed: (folder) => this.newCore.on(folder), retryMs: deps.timing?.upkeepRetryMs });
    this.sliceRecords = new SliceRecords(sliceRecordsDeps(this, { log }));
    this.pullRequestMode = (project) => deps.pullRequestMode?.(project) === true;
    this.pullRequests = new PullRequests(pullRequestsDeps(this, deps, { log, gitRunner }));
    this.releases = new Releases(releasesDeps(this, deps, { log, gitRunner }));
    this.pipeline = new Pipeline(pipelineDeps(this, deps, { log, gitRunner }));
    this.activity.core = (runId) => this.pipeline.atWork(runId);
    this.fullRuns = new FullRuns(fullRunsDeps(this, deps, { log }));
    this.slices = new SliceRuns(sliceRunsDeps(this, deps, { log }));
    this.tools = toolContext(this, deps, { log, clock, roadmapOf });
    this.toolServer = new ToolServer(toolServerHandlers(this), log);

    const parts = requestParts(this, projectUploadsDir);
    this.handlers = {
      ...chatRequests(this, deps, parts),
      ...sessionRequests(this, deps, parts),
      ...sliceRequests(this, deps, parts),
      ...projectRequests(this, deps, parts),
    };
  }

  /**
   * Answers one request. The parameters come from another process or a webview, so they are checked
   * first. Never rejects: a failure is an answer too.
   */
  async request<K extends RuntimeRequestName>(name: K, params: unknown): Promise<RuntimeResponse<K>> {
    const contract = Object.hasOwn(runtimeRequests, name) ? runtimeRequests[name] : undefined;
    if (!contract) {
      return { ok: false, error: { code: 'unknown_request', issues: [] } };
    }
    const checked = validate(contract.params, params);
    if (!checked.ok) {
      return { ok: false, error: { code: 'invalid_params', issues: checked.issues } };
    }
    // (the owner wrote something: from here Relay starts what it needs as always, and carries on what a quiet start held)
    if (name === 'session.send' || name === 'session.start') {
      this.quietStart = false;
      await liftQuiet(this);
    }
    try {
      const answer = await (this.handlers[name] as (params: unknown) => unknown)(checked.value);
      if (answer === undefined) {
        return { ok: false, error: { code: 'not_found', issues: [] } };
      }
      if (isOutcome(answer)) {
        return answer.ok ? { ok: true, value: answer.value as RuntimeResult<K> } : { ok: false, error: { code: answer.reason === 'not_found' ? 'not_found' : answer.reason === 'said_in_chat' ? 'said_in_chat' : 'refused', issues: [answer.detail] } };
      }
      return { ok: true, value: answer as RuntimeResult<K> };
    } catch {
      this.core.log.warn('runtime.request_failed', { request: name });
      return { ok: false, error: { code: 'failed', issues: [] } };
    }
  }

  /** Committed changes, in order. Returns the function that stops listening. */
  onChange(listener: (event: ChangeEvent) => void): () => void {
    return this.core.onChange(listener);
  }

  /**
   * The words of a reply or a thought as its AI tool sends them, ahead of the store (`StreamDelta`): the narrow live
   * line an open chat draws a reply from while it is written. Nothing else is made from it; no view is made again.
   */
  onStream(listener: (delta: StreamDelta) => void): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }
  readonly streamListeners = new Set<(delta: StreamDelta) => void>();

  /** A chat's agent is about to start an installed app (`SessionManager.headsUp`): what the window says as a toast. */
  onHeadsUp(listener: (input: { sessionId: string; app: string; text: string }) => void): () => void {
    this.headsUpListeners.add(listener);
    return () => this.headsUpListeners.delete(listener);
  }
  readonly headsUpListeners = new Set<(input: { sessionId: string; app: string; text: string }) => void>();

  /**
   * Run once after construction: closes what an earlier host left running and can prove is ours
   * (brief, section 8.4). Sessions are not resumed here; that is the user's call.
   */
  /**
   * The specs being built right now: a job for the spec is open, and an agent or a build, check and
   * review in it is still at work. Read from the store, so it is right after a reload, and a job
   * that was left open with nothing happening in it does not count.
   */
  activeSpecs(): { specPath: string; runId: string; sessionId: string }[] {
    return this.activity.buildingSpecs();
  }


  answerConsult(runId: string, agent: string, ended: Promise<TaskEvent>): void {
    answerConsult(this, runId, agent, ended);
  }

  rewatchConsults(): void {
    rewatchConsults(this);
  }

  /** Jobs are added to a project one at a time: each is combined with what the one before it added. The merge lock. */
  private landing: Promise<unknown> = Promise.resolve();
  /** The jobs waiting to be added or being added now, each with its one go at it. */
  private readonly landingNow = new Map<string, Promise<LandResult>>();
  /** The merge queue, in order: the one being merged first, then those waiting their turn (a job's id, or a milestone's merge). */
  private readonly mergeQueue: { id: string; name: string | null }[] = [];
  milestoneMerges = 0;

  /**
   * Adds a finished job's work to the project it came from (see `run.land`). Several jobs may finish
   * close together; they are taken in turn, so each is tested together with what was added before it.
   */
  async land(runId: string): Promise<LandResult> {
    // (asked again while it is waiting or being added: the same go, not a second one in the line)
    const under = this.landingNow.get(runId);
    if (under) {
      return under;
    }
    // Said at once: it waits its turn behind any other being added, and the owner sees that it does
    this.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
    const next = (async (): Promise<LandResult> => {
      // Not while an agent still works in the job's copy (a knowledge check after its approval, a follow-up): the copy
      // is removed once its work is added. Waited for BEFORE it takes its place in the line, and so is the wording of
      // its one commit (the project's own rule may have an agent reword it): the merge lock is never held while an
      // agent works (tiktok, 2026-11-30: a slice held it for 17 minutes while its builder looked into a failure)
      const stopped = await this.quietCopy(runId);
      if (stopped) {
        return stopped;
      }
      await this.subjectFirst(runId).catch(() => undefined);
      return this.inTurn({ id: runId, name: this.sliceName(runId) ?? null }, () => this.landTurn(runId));
    })();
    this.landingNow.set(runId, next);
    void next.catch(() => undefined).finally(() => this.landingNow.delete(runId));
    // The slice's own record follows, whoever asked for the merge
    void next.then(
      (result) => (this.sessions.closing && result.state !== 'added' && result.state !== 'nothing' ? undefined : this.sliceRecords.landed(runId, result)),
      () => this.sliceRecords.sync(),
    );
    return next;
  }

  /**
   * Takes a place at the back of the merge queue and does the work once its turn comes (the merge lock): first come,
   * first served, and one that comes back (it gave way, and passed its tests again) joins at the back. A slice that
   * has to wait says so in its list, with whom it waits after, and how long it waited (`Pipeline.waited`).
   */
  inTurn<T>(entry: { id: string; name: string | null }, work: () => Promise<T>): Promise<T> {
    const ahead = this.mergeQueue[0];
    const queuedAt = Date.now();
    this.mergeQueue.push(entry);
    if (ahead) {
      this.pipeline.waited(entry.id, 'merge', ahead.name);
    }
    const next = this.landing.then(async () => {
      if (ahead) {
        this.pipeline.waited(entry.id, 'merge', ahead.name, Date.now() - queuedAt);
      }
      try {
        return await work();
      } finally {
        this.mergeQueue.splice(this.mergeQueue.indexOf(entry), 1);
      }
    });
    this.landing = next.catch(() => undefined);
    return next;
  }

  /** Waits until no agent works in a job's copy (a knowledge check, a follow-up), outside the merge lock. A result when it is not to be merged now. */
  private async quietCopy(runId: string): Promise<LandResult | undefined> {
    await this.upkeep.quietFor(runId);
    const deadline = Date.now() + 30 * 60_000;
    while (this.activity.working(runId).length) {
      // (Relay is quitting: no verdict. It stays waiting, and is added when Relay next starts)
      if (this.sessions.closing) {
        this.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
        return { state: 'blocked' as const, files: [], text: 'Relay quit before it could be added; it is added when Relay next starts.' };
      }
      if (Date.now() > deadline) {
        const result = { state: 'blocked' as const, files: [], text: 'An agent is still working in its copy of the project. Its work is added when that agent has finished.' };
        this.orchestration.setLanding(runId, result);
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return undefined;
  }

  /** A slice of the pipeline's one commit message, worked out before its turn (`sliceSubject` keeps it): never under the merge lock. */
  private async subjectFirst(runId: string): Promise<void> {
    const run = this.orchestration.getRun(runId);
    const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
    const title = this.pipeline.titleOf(runId);
    if (run && worktree?.state === 'ready' && title && this.pipeline.ownsRun(runId)) {
      await sliceSubject(this, run, worktree, title);
    }
  }

  /** A job's slice as every list names it ("M2 11"; "Side 08"): its milestone's tag and its number. Undefined for a job that is no slice's. */
  sliceName(runId: string): string | undefined {
    const record = this.sliceRecords.ofRun(runId);
    const parts = /(?:^|\/)milestones\/([^/]+)\/(\d{1,3})[^/]*$/.exec(record?.specPath ?? '');
    if (!record || !parts) {
      return this.pipeline.titleOf(runId)?.slice(0, 60);
    }
    const tag = this.milestoneTags.of(record.project, [parts[1]]).get(parts[1]) ?? parts[1];
    return `${tag} ${parts[2].padStart(2, '0')}`;
  }

  /** One job's go at being added, in its turn (under the merge lock). */
  private async landTurn(runId: string): Promise<LandResult> {
    this.orchestrator.landing.add(runId);
    this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
    // (where it lands, read before its copy goes with the merge: the running product there is refreshed after it)
    const landingRun = this.orchestration.getRun(runId);
    const into = (landingRun?.worktreeId ? this.worktrees?.get(landingRun.worktreeId)?.repoRoot : undefined) ?? this.sliceRecords.ofRun(runId)?.project;
    try {
      const result = await landNow(this, runId);
      if (result.state === 'added' && into && result.files.length) {
        const record = this.sliceRecords.ofRun(runId);
        this.refresh.merged(into, { runId, label: sliceLabel(record?.specPath, this.pipeline.titleOf(runId) ?? landingRun?.objective.split('\n')[0].slice(0, 60) ?? 'the work'), files: result.files });
      }
      // (cut short by Relay quitting, a question cancelled by the quit: not a verdict. It waits, to be added on the
      // next start, rather than being recorded as refused or blocked for good)
      if (this.sessions.closing && result.state !== 'added' && result.state !== 'nothing') {
        this.orchestration.setLanding(runId, { state: 'waiting', files: [], text: '' });
        return result;
      }
      // The one record of how it went, kept with the job: in, or why not. One that gave way is not being added any
      // more: it is back in its own copy, and nothing stands against its merge
      if (result.state === 'added' || (result.state === 'nothing' && this.orchestration.landedAt(runId) === null && !this.holdsWork(runId))) {
        this.orchestration.markLanded(runId);
      } else if (result.state === 'nothing' || result.gaveWay) {
        this.orchestration.setLanding(runId, null);
      } else {
        this.orchestration.setLanding(runId, { state: result.state, files: result.files, text: result.text, ...(result.tried?.length ? { tried: result.tried } : {}) });
      }
      return result;
    } catch (error) {
      this.orchestration.setLanding(runId, { state: 'blocked', files: [], text: 'Something went wrong adding it. Try again.' });
      throw error;
    } finally {
      this.orchestrator.landing.delete(runId);
    }
  }

  /** Runs the project check on a job's files as they are, and tells the chat that asked how it went, as a message. */
  checkAndTell(run: Run, cwd: string, caller: string, project: string | undefined, about?: string, then?: () => void): void {
    checkAndTell(this, run, cwd, caller, project, about, then);
  }

  /**
   * An agent in a chat asks for the project's tests to be run: on a slice's work as it is now, in the slice's own
   * folder; on a milestone's combined work, in the milestone's folder; or, with neither, on the project as it is
   * in the user's own folder. Returns why not, or null once it has started: the result arrives in that chat as a
   * message. A slice's run is evidence for the slice; the other two are a short job of the chat's own.
   */
  checkFor(caller: string, project: string, target: { slice?: string; milestone?: string }): string | null {
    return checkFor(this, caller, project, target);
  }

  /** The Activity of a slice of the new core: read from its event list alone. Undefined for any other slice. */
  coreActivity(project: string, specPath: string, plan?: { text: string; checks: number }): ActivityEntry[] | undefined {
    return coreActivity(this, project, specPath, plan);
  }

  async sliceEnded(record: SliceRecord): Promise<void> {
    return sliceEnded(this, record);
  }

  /** The jobs whose failed result in their chat has been cleared (`retireSliceResults`): never read again. */
  readonly resultsRetired = new Set<string>();

  /**
   * What an earlier job's chat said of a slice that failed there ("Failed … Try it again, or stop it?") is cleared once
   * it no longer stands (docs/how-relay-works.md, "No stale state"): the slice was built again and merged, marked done,
   * or failed again in a later job, whose own line says so. It stays, quiet, saying what became of it. Each job once.
   */
  retireSliceResults(project: string, specPath: string, keepRunId: string, how: 'merged' | 'marked' | 'again', runs?: Run[]): void {
    retireSliceResults(this, project, specPath, keepRunId, how, runs);
  }

  /** The agent that built a job's work (the builder of its last build, check and review). */
  builderOf(runId: string): string | undefined {
    const loop = this.orchestration
      .listLoops(runId)
      .filter((candidate) => candidate.kind === 'review_loop')
      .at(-1);
    return typeof loop?.config.builder === 'string' ? loop.config.builder : this.pipeline.builderOf(runId);
  }

  /** A slice of the new core as its record and its view show it: every part read from its event list (core/sliceLog.ts). */
  coreOf(record: SliceRecord): { state: SliceState; reason: string | null; view: NonNullable<SliceView['core']>; output: string | null; approved: boolean } | undefined {
    // (asked for every slice at every look: only one with a list is the pipeline's)
    if (!this.pipeline?.owns(record.id)) {
      return undefined;
    }
    const events = this.pipeline.log.of(record.id);
    const shown = shownAs(events);
    if (!shown) {
      return undefined;
    }
    const failedTest = events.filter((event) => event.kind === 'test' && event.data.exit !== 0 && !event.data.none).at(-1);
    const held = heldOf(events);
    return { ...shown, approved: approvedOf(events), view: { state: stateOf(events), held, line: progressOf(events), tries: triesOf(events), proof: coreProofOf(events), review: reviewOf(events), times: timesOf(events, this.now()), now: nowSaid(events) }, output: failedTest?.kind === 'test' ? (failedTest.data.tail ?? null) : null, ...(held?.kind === 'baseline' ? { waits: heldToBuild(this.newCore.view(record.project), this.now()) } : {}) };
  }

  /**
   * A clash, settled by an agent in the worktree it is in: the merge is left under way there with git's
   * markers in the files, the agent is given the one task of settling them, and what it left is then
   * checked (see Worktrees.settled). True when it is settled; otherwise the worktree is as it was.
   */
  async settleClash(input: { run: Run; worktreeId: string; agent: string; what: string; files: string[]; whileMerging?: boolean }): Promise<boolean> {
    if (!this.worktrees) {
      return false;
    }
    const kept = await this.worktrees.sync(input.worktreeId, { keep: true });
    if (!kept.ok) {
      return false;
    }
    if (!kept.value.clash.length) {
      return true; // (it no longer clashes)
    }
    const files = kept.value.clash;
    // (a slice of the new core: its reply ending is the signal, as for its build. Nothing depends on a report: what it
    // left is measured, `Worktrees.settled`)
    const core = this.coreStepFor(input.run, 'clash');
    const started = this.orchestrator.startTask(input.run, {
      title: `Settle a clash: ${input.what}`,
      spec: [
        `Other work was merged before this was, and both changed ${files.join(', ')}. A merge of that work is under way in this folder: ${files.length === 1 ? 'that file holds' : 'those files hold'} git's conflict markers (<<<<<<<, =======, >>>>>>>).`,
        'Settle each clash so that what BOTH changes were for is kept, and remove every marker. Change nothing else, and do not start the work again.',
        'When the files are right, stage them with `git add` and finish the merge with `git commit --no-edit`. Relay then runs the tests and merges it.',
        core ? 'Then end your reply. If you cannot settle it, say why in your reply.' : 'Report with report_done when it is done, or when you cannot settle it (say why in your summary).',
      ].join('\n\n'),
      role: 'other',
      agent: input.agent,
      whileMerging: input.whileMerging,
      ...(core ? { core } : {}),
    });
    if (started.ok) {
      // (a slice of the new core: its builder at work on the clash is a line of its list, from when it starts)
      const step = core && input.whileMerging ? { role: 'merge' as const, step: core.step, taskId: started.value.taskId, agent: input.agent } : undefined;
      if (step) {
        this.pipeline.mergeLogged(input.run.id, 'agent_started', { ...step, reason: 'clash' });
      }
      const event = await started.value.ended;
      const sessionId = event.kind === 'reported' ? event.sessionId : this.orchestration.getDispatch(started.value.dispatchId)?.sessionId;
      if (sessionId) {
        await this.sessions.settled(sessionId);
      }
      if (step) {
        this.pipeline.mergeLogged(input.run.id, 'agent_ended', { ...step, ok: event.kind === 'reported', ...(event.kind === 'reported' ? {} : { why: event.reason }), ...(sessionId ? { sessionId } : {}) });
      }
    }
    this.core.log.info('clash.settle_ended', { runId: input.run.id, started: started.ok });
    return this.worktrees.settled(input.worktreeId);
  }

  /**
   * The tests fail on work that is about to be merged: an agent finds out why and fixes it, in the folder the work
   * is in, before the owner hears of it. The cause may be the code or the folder itself (packages half installed,
   * a link replaced by a copy), so the agent is told to look at both. What it reported, the cause first; null when
   * it could not be asked or did not report.
   */
  async repair(input: { run: Run; agent: string; what: string; command: string; output: string; whileMerging?: boolean }): Promise<string | null> {
    // (a slice of the new core: its reply ending is the signal, and what it said is its account. The tests, run again,
    // are what says whether it is fixed: an agent that fixes it and reports nothing has still fixed it)
    const core = this.coreStepFor(input.run, 'repair');
    const started = this.orchestrator.startTask(input.run, {
      title: `Fix a failure: ${input.what}`,
      spec: [
        `The tests fail on ${input.what}, as it stands in this folder (\`${input.command}\`). It is not merged until they pass.`,
        'Find the cause first. It may be the code. It may also be this folder itself: packages that are missing or half installed, a shared folder that was replaced by a copy, a file the tests need that is not here. Fix whichever it is, here in this folder. Do not start the work again, and change no more than the fix needs.',
        `The end of the output:\n\n\`\`\`\n${input.output.slice(-4000)}\n\`\`\``,
        core
          ? 'Then end your reply with one plain sentence that says what the cause was, and what you did. If you cannot fix it, say what the cause is and what the owner would have to do.'
          : 'Commit any code you change. Then report with report_done. Begin your summary with one plain sentence that says what the cause was, then say what you did. If you cannot fix it, say what the cause is and what the owner would have to do.',
        core ? 'Relay runs the tests again when your reply ends.' : 'Relay runs the tests again when you report.',
      ].join('\n\n'),
      role: 'other',
      agent: input.agent,
      whileMerging: input.whileMerging,
      ...(core ? { core } : {}),
    });
    if (!started.ok) {
      return null;
    }
    // (a slice of the new core: its builder at work on the failure is a line of its list, from when it starts)
    const step = core && input.whileMerging ? { role: 'merge' as const, step: core.step, taskId: started.value.taskId, agent: input.agent } : undefined;
    if (step) {
      this.pipeline.mergeLogged(input.run.id, 'agent_started', { ...step, reason: 'repair' });
    }
    const event = await started.value.ended;
    const sessionId = event.kind === 'reported' ? event.sessionId : this.orchestration.getDispatch(started.value.dispatchId)?.sessionId;
    if (sessionId) {
      await this.sessions.settled(sessionId);
    }
    if (step) {
      const said = event.kind === 'reported' ? event.summary.trim().split('\n')[0].slice(0, 300) : '';
      this.pipeline.mergeLogged(input.run.id, 'agent_ended', { ...step, ok: event.kind === 'reported', ...(event.kind === 'reported' ? {} : { why: event.reason }), ...(sessionId ? { sessionId } : {}), ...(said ? { said } : {}) });
    }
    this.core.log.info('failure.repair_ended', { runId: input.run.id, reported: event.kind === 'reported' });
    if (core && event.kind === 'reported') {
      return event.summary.trim().slice(0, 1500) || 'It ended its reply without saying what the cause was.';
    }
    return event.kind === 'reported' && event.summary.trim() ? event.summary.trim().slice(0, 1500) : null;
  }

  /**
   * For a job of the new core's pipeline: the step an agent is given while its slice is being merged (a clash to
   * settle, a failure on the merged result to fix), named so that each is its own, and ended by its reply ending
   * (docs/plans/relay-core.md, rule 3). Undefined for any other job, which reports as before.
   */
  private coreStepFor(run: Run, what: 'clash' | 'repair'): { ends: 'turn'; step: string } | undefined {
    if (!this.pipeline.ownsRun(run.id)) {
      return undefined;
    }
    const n = this.orchestration.listTasks(run.id).filter((task) => this.orchestrator.coreStep(task.id)?.step.startsWith(`${what}#`)).length + 1;
    return { ends: 'turn', step: `${what}#${n}` };
  }

  readonly openProjects: () => string[];
  relaySoon: NodeJS.Timeout | undefined;

  relayTouched(): void {
    relayTouched(this);
  }

  async keepRelayFolder(): Promise<void> {
    return keepRelayFolder(this);
  }

  /** A job's own copy of the project still holds its work (it has not been added, or thrown away). */
  holdsWork(runId: string): boolean {
    const run = this.orchestration.getRun(runId);
    return !!run?.worktreeId && this.worktrees?.get(run.worktreeId)?.state === 'ready';
  }

  closeFinishedJobs(sessionId?: string): number {
    return closeFinishedJobs(this, sessionId);
  }

  async bringInJobCopies(addSlice: (repoRoot: string, slice: { title: string; plan: string }) => Promise<{ specPath: string } | { problem: string }>): Promise<number> {
    return bringInJobCopies(this, addSlice);
  }

  /** The copies of earlier builds being removed now, superseded by a merged build of the same slice: each removed once. */
  readonly superseding = new Set<string>();

  /** How many times an agent is asked to fix failing tests on work about to be merged before the owner is. */
  private static readonly FIX_TRIES = 2;

  /** A build's copy made self-contained from the project's recipe (`landing/landCore.ts`). */
  async prepareCopy(repoRoot: string, copy: string, checkoutMs?: number): Promise<{ missing: string } | undefined> {
    return prepareCopy(this, repoRoot, copy, checkoutMs);
  }

  /** The top of each job's commit, once worked out (`sliceSubject`). */
  readonly subjects = new Map<string, string>();

  /** Asks Lead something in a chat of Relay's own that only looks, opened for that and closed (`askAside`): adding a project asks it what its files do not settle, and what a failing check found. */
  askLead(folder: string, text: string): Promise<string | undefined> {
    return this.leadAsks(folder, text);
  }

  /**
   * Asks an agent something in a chat of Relay's own that only looks (it may read the project's files, and change
   * nothing), opened for that and closed: never listed anywhere. Its reply, or undefined when no agent could answer.
   */
  async askAside(deps: RuntimeDeps, folder: string, text: string): Promise<string | undefined> {
    const agents = (deps.agents?.() ?? []).filter((candidate) => candidate.runnerKind);
    const agent = agents.find((candidate) => candidate.name === 'Lead') ?? agents[0];
    if (!agent || this.startsNothing) {
      return undefined;
    }
    const opened = await this.sessions.open({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: folder, internal: true, lookOnly: true });
    if (!opened.ok) {
      return undefined;
    }
    try {
      this.sessions.send(opened.value.id, { source: 'system', from: 'Relay', text });
      await this.sessions.settled(opened.value.id);
      return this.journal
        .listItems(opened.value.id)
        .filter((item) => item.kind === 'assistant_message')
        .map((item) => String(item.payload.text ?? ''))
        .join('\n');
    } finally {
      await this.sessions.close(opened.value.id);
      // (asked and answered: nothing of it is kept)
      deleteInternalChats(this.core, [opened.value.id]);
    }
  }

  /** The merge step of a slice of the pipeline, or putting it up as a pull request (`landing/landPipeline.ts`). */
  async landOrPutUp(runId: string): Promise<LandResult | { state: 'pr_open' | 'pr_closed'; files: string[]; text: string; number: number | null; url: string | null }> {
    return landOrPutUp(this, runId);
  }

  reachedResetAt(runnerKind: string): number | null {
    return reachedResetAt(this, runnerKind);
  }

  rememberLimitReset(runnerKind: string, resetsAt: number): void {
    rememberLimitReset(this, runnerKind, resetsAt);
  }

  /** The usage limits that have stopped work, as they stand now: the one rule, `stoppedByLimit`. */
  limitStops(): LimitStop[] {
    return limitStops(this);
  }

  /**
   * Carries on the chats a usage limit stopped (all of them, or those of one AI tool): each is started again where it
   * needs to be and told to carry on from where it stopped, in the same chat, so it remembers everything. Asked for
   * by the owner ("Carry on now"), and done by Relay itself once a limit that was reached has started again
   * (`carryOnWhenLimitsReset`). How many were carried on.
   */
  async carryOnAfterLimit(runnerKind?: string): Promise<number> {
    return carryOnAfterLimit(this, runnerKind);
  }

  /**
   * Work a usage limit stopped starts again by itself when the limit does: looked at every minute. A limit Relay saw
   * reached, with the time it starts again, is carried on once that time has passed. One whose time the AI tool does
   * not say is the owner's to carry on, from its card.
   */
  async carryOnWhenLimitsReset(): Promise<void> {
    return carryOnWhenLimitsReset(this);
  }

  /** Whether Relay is still holding back from starting anything by itself (a quiet start, before the owner's first message). */
  get quiet(): boolean {
    return this.quietStart;
  }

  /**
   * Whether Relay starts nothing in a project by itself now: no agent, no test run, no commit. A quiet start, until the
   * owner's first message; a store of another Relay home's (`ownStore`), for the whole run, since its projects, chats
   * and copies are that Relay's. Without it a store held at its start still had its timers run the project's full
   * tests in that Relay's project folder, carry on the chats a usage limit stopped, and start Lead there for a project
   * being added (2026-12-01).
   */
  get startsNothing(): boolean {
    return this.quietStart || this.othersStore;
  }

  /** How many chats have a reply under way or are being started. */
  working(): number {
    return this.core.get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE internal = 0 AND state IN ('working', 'starting')")?.n ?? 0;
  }

  /**
   * The timer's reading of every AI tool's usage: not forced, so one read within the minute is not read again, and a
   * tool that has just said its own figures is left alone (`UsageService.refresh`, `background`).
   */
  async readUsage(): Promise<void> {
    return readUsage(this);
  }

  async trimIdle(policy: { keep?: number; maxIdleMs?: number } = {}): Promise<string[]> {
    return trimIdle(this, policy);
  }

  warmChats(): { id: string; lastActivity: number }[] {
    return warmChats(this);
  }

  /** Closes chats idle for longer than `maxIdleMs`; a helper's copy goes with its chat. */
  async retireIdle(maxIdleMs: number): Promise<string[]> {
    return this.retired(await this.sessions.retireIdle(maxIdleMs));
  }

  /** Closes chats the app's one warm-chat limit asked this engine to close, each only if it is still idle. */
  async closeWarm(ids: readonly string[]): Promise<string[]> {
    return this.retired(await this.sessions.closeIdle(ids));
  }

  async retired(ids: string[]): Promise<string[]> {
    return retired(this, ids);
  }

  async removeLeftoverCopies(): Promise<string[]> {
    return removeLeftoverCopies(this);
  }

  async tidyPayloads(): Promise<{ moved: number; swept: number; reclaimed: 'incremental' | 'vacuumed' | 'none' | 'stopped' }> {
    return tidyPayloads(this);
  }

  /** Clears what usage readings left behind before they stopped leaving anything (see `pruneLeftovers`). Once, at start. */
  pruneLeftovers(): Promise<{ rows: number; records: number }> {
    return pruneLeftovers({ core: this.core, recordsHome: this.recordsHome, isLive: (id) => this.sessions.isLive(id), stopped: () => this.stopping, log: this.core.log });
  }

  chatBusy(sessionId: string): boolean {
    return chatBusy(this, sessionId);
  }

  /** Who each kind of AI tool says is signed in, when it has said. */
  accounts(): Record<string, { label: string | null; email: string | null; plan: string | null }> {
    return accounts(this);
  }

  /** What each AI tool said it offers, the last time Relay asked it (see `runners.probe`), here or in another project. */
  offered(): { name: string; options: unknown[] }[] {
    return offered(this);
  }

  /** When the newest reading of what the AI tools offer was made, here or in another project: -Infinity when none was. */
  offeredAt(): number {
    return offeredAt(this);
  }

  /** A reading another project made (see `SharedReading`): kept as this project's own, and not shared again. */
  takeReading(reading: SharedReading): void {
    takeReading(this, reading);
  }

  /** An agent changed files it may not, and Relay put them back or moved them: a Health warning, not a line in the chat. */
  guarded(sessionId: string): void {
    this.health.note({ kind: 'agent_guard', severity: 'warning', what: 'An agent changed files it may not change (read only, outside its copy, or not knowledge). Relay put them back or moved them into its copy.', count: 1, ids: [sessionId] }, this.now());
  }

  /**
   * A slice that is stopped, put back to Planned or merged has nothing to ask the owner: what its job asked is
   * withdrawn everywhere (`SessionManager.withdraw`), and so is any question repeating it (old data: Lead asked it
   * again before a slice's question was one question). Returns how many were withdrawn.
   */
  withdrawSliceQuestions(specPath: string, why: string): number {
    return this.endSliceQuestions(specPath, why);
  }

  endSliceQuestions(specPath: string, why: string): number {
    return endSliceQuestions(this, specPath, why);
  }

  settleChat(sessionId: string, line: string): boolean {
    return settleChat(this, sessionId, line);
  }

  dismissNeed(input: { sessionId: string; questionId?: string; gateId?: string }, by: 'owner' | 'lead'): Outcome<{ dismissed: true }> {
    return dismissNeed(this, input, by);
  }

  withdrawStaleQuestions(): void {
    withdrawStaleQuestions(this);
  }

  withdrawOrphanCards(): void {
    withdrawOrphanCards(this);
  }

  async start(): Promise<ReconcileReport> {
    return start(this);
  }

  copyOnlyOf(sessionId: string): string | undefined {
    return copyOnlyOf(this, sessionId);
  }

  ownsChat(session: Session): boolean {
    return ownsChat(this, session);
  }

  inOthersCopy(folder: string): boolean {
    return inOthersCopy(this, folder);
  }

  inOwnCopy(folder: string): boolean {
    return inOwnCopy(this, folder);
  }

  /** Where the agent tools are served, and the secret for it. For the MCP server processes only. */
  get toolEndpoint(): { url: string; token: string } {
    return { url: this.toolServer.url, token: this.toolServer.token };
  }

  async shutdown(): Promise<void> {
    return shutdown(this);
  }

  async freeze(): Promise<void> {
    return freeze(this);
  }

  get schemaVersion(): number {
    return this.core.schemaVersion;
  }

  close(): void {
    close(this);
  }
}
