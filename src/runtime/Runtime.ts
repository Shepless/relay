import { MAIN_TARGET, type ProductView } from '../shared/contracts/product';
import { slimItem } from '../shared/slim';
import { TOUCHED_NOTICE, type Touch } from '../shared/touched';
import { Workflows, type WorkflowDef } from './workflows/Workflows';
import { Activity } from './activity';
import { Health, pidAlive } from './health/Health';
import { inside, profileEnv, profileRootOf } from './browser/agentBrowser';
import type { TaskEvent } from './orchestration/Orchestrator';
import { sliceKnowledge } from './slices/sliceKnowledge';
import type { RelayActions } from './orchestration/relayActions';
import { ownChanges, type Kept } from './changes/pending';
import { buildJobView } from './board/jobView';
import type { Proposal } from '../shared/contracts/runtimeApi';
import { Upkeep, upkeepLine, type UpkeepHost, type UpkeepTask } from './knowledge/Upkeep';
import type { TaskKnowledge } from './orchestration/knowledge';
import { chatTree, deleteChat, deleteInternalChats } from './store/deleteChat';
import { DISPATCH_TRANSITIONS, isTerminal } from './store/transitions';
import { pruneLeftovers } from './changes/leftovers';
import { titleFrom, titleFromSummary } from '../shared/title';
import { runtimeRequests, type AgentInfo, type ChangeEvent, type StreamDelta, type RuntimeParams, type RuntimeRequestName, type RuntimeResponse, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { relativeInside } from '../shared/contracts/changes';
import { validate } from '../shared/validate';
import { JournalStore, type RecoveryCounts } from './store/JournalStore';
import { MilestoneTags } from './slices/MilestoneTags';
import { ProjectChats } from './sessions/ProjectChats';
import { chatHistory } from './sessions/history';
import { ProjectState } from './store/ProjectState';
import { OrchestrationStore, type OrchestrationRecoveryCounts } from './store/OrchestrationStore';
import { StoreCore, ok, refuse, silentLog, type Clock, type IdSource, type Outcome, type RuntimeLog } from './store/StoreCore';
import { AcpAdapter } from './acp/session/AcpAdapter';
import { dialectFor } from './acp/dialects';
import { ProcessRegistry, type ReconcileReport } from './processes/ProcessRegistry';
import { homedSpawner, NodeProcessInspector, NodeProcessSpawner, STARTED_BY, type ProcessInspector, type ProcessSpawner } from './processes/ProcessSpawner';
import type { McpServerSpec, RunnerLaunch } from './runners/RunnerAdapter';
import { SessionManager, type AgentSettings, type NextRoute, type SessionRoute } from './sessions/SessionManager';
import { riskOf, type RiskRules, type Tier } from './review/risk';
import { Changes } from './changes/Changes';
import { ShellCommandRunner, type CommandRunner } from './commands/CommandRunner';
import { Consents } from './store/Consents';
import { buildDashboard, helperJobEnded, loopStory, settledChat } from './board/dashboard';
import { DISMISS } from '../shared/needs';
import { fitMessage, subjectOf, typeOf } from './core/commitMessage';
import type { WorkNode } from '../shared/contracts/dashboard';
import { buildMeasures } from './board/measures';
import { Checks, couldNotStart } from './checks/Checks';
import { NewCore } from './core/NewCore';
import { PlanRows } from './plan/PlanRows';
import { moveToRemote, pullForward, type UpToDate } from './core/update';
import { Pipeline } from './core/pipeline';
import { activityOfLog, approvedOf, flakyNote, heldOf, nowSaid, progressOf, proofOf as coreProofOf, reviewOf, shownAs, stateOf, stepsOf, timesOf, triesOf } from './core/sliceLog';
import type { TestSlots } from './core/testSlots';
import { heldToBuild, outsideSaid, putRightSaid } from '../shared/core';
import { resolveProjectCheck, withCheckCommand } from './checks/projectCheck';
import { Receipts } from './receipts/Receipts';
import { ReviewLoop, type ReviewLoopDeps } from './review/ReviewLoop';
import type { Run } from '../shared/contracts/orchestration';
import { SliceRuns } from './slices/SliceRuns';
import { FullRuns } from './checks/FullRuns';
import { SliceRecords } from './slices/SliceRecords';
import { SliceQuestions } from './slices/SliceQuestions';
import { antigravityHoldsReadOnly, antigravityToolPermission, canIsolateAntigravityReadOnly, ensureAntigravityReadOnlySettings, isolateAntigravityReadOnly, upgradeAntigravityReadOnlyHookIfPresent } from './acp/dialects/antigravitySettings';
import { FileChanges } from './slices/FileChanges';
import { activityOf, fileHistory, planTaken } from './board/activity';
import { sliceReceipt, sliceResultLine, type SliceReceiptFacts } from './slices/SliceReceipt';
import type { ActivityEntry, SliceDelivered, SliceRecord, SliceState, SliceView } from '../shared/contracts/slices';
import { proofOf } from './board/delivered';
import { revertIn } from './git/revert';
import { Milestones, type RoadmapMilestone } from './slices/Milestones';
import { BACKUP_TRIES, ProductRuns } from './product/ProductRuns';
import { ProductRefresh } from './product/ProductRefresh';
import { sliceLabel } from '../shared/refresh';
import { UsageService } from './usage/UsageService';
import type { UsageLimit } from '../shared/contracts/usage';
import { RunFolders } from './worktrees/RunFolders';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { numberOf } from '../shared/sliceTag';
import { Blobs } from './store/Blobs';
import { movePayloads, reclaimSpace, sweepBlobs } from './store/payloadMove';
import { Worktrees } from './worktrees/Worktrees';
import type { Worktree } from '../shared/contracts/worktrees';
import { ToolServer } from './mcp/ToolServer';
import { Orchestrator, type OrchestratorLimits } from './orchestration/Orchestrator';
import { callTool, describeTools, type KnowledgePack, type ToolContext } from './orchestration/tools';
import { workerPreamble } from './orchestration/workerPreamble';
import { NodeGitRunner, type GitRunner } from './git/Git';
import { GitActivity } from './git/GitActivity';
import type { Session } from '../shared/contracts/journal';
import { recordPath, recordsRoot } from './records';
import type { LimitStop } from '../shared/contracts/dashboard';
import { limitStanding } from '../shared/limits';
import { limitedOf, stoppedByLimit } from './usage/stopped';
import { Releases } from './release/Releases';
import { PullRequests, type Exec } from './release/PullRequests';
import { remoteOf, type ReleaseRecipe } from './release/recipe';

/** What the runtime is given instead of reaching for it, so tests can replace each one. */
export interface RuntimeDeps {
  /** The workspace's database file (or ':memory:'). */
  storePath: string;
  clock?: Clock;
  ids?: IdSource;
  log?: RuntimeLog;
  git?: GitRunner;
  spawner?: ProcessSpawner;
  inspector?: ProcessInspector;
  /** How to start the runner of a session's agent. Undefined when the agent has no runner configured. */
  launchFor?(session: Session): (RunnerLaunch & { nativeSubagents?: boolean }) | undefined;
  /** The AI tool `launchFor` starts for a session, by the same reading of its agent (see `SessionManagerDeps.launchKindFor`). */
  launchKindFor?(session: Session): string | undefined;
  /** The agents a chat can be started with. */
  agents?(): AgentInfo[];
  preambleFor?(session: Session): string | undefined;
  /**
   * When the host starts again after closing mid-work (a window reload or close), carry on by itself:
   * continue the chats that were working, with their memory, and let mail start the others. Default true.
   */
  continueAfterRestart?: boolean;
  /**
   * Start no AI tool by itself (RELAY_NO_PROBE=1): no reading of what a tool offers, no usage reading, no question
   * asked aside, no knowledge upkeep and no timed full test run, and no work carried on or started (`liftQuiet`),
   * until the owner sends a message. For a throwaway copy of the app started for a screenshot check, where a started
   * AI tool makes macOS ask for permissions.
   */
  quiet?: boolean;
  /** Approved work of a slice is merged by itself (always, in the product; a test turns it off to drive the merge step by step). */
  autoMerge?(): boolean;
  /** A project's roadmap as its files say it now: each milestone and the specs of its slices. Without it, slices merge into the user's checkout as jobs do. */
  roadmapFor?(project: string): RoadmapMilestone[] | undefined;
  /** 'auto' (default): agents and Relay get on with the work without asking; 'ask': permission and consent cards. Read each time it is used. */
  permissions?(): 'auto' | 'ask';
  /** What a session's agent file asks for: model, effort, mode, and whether it may only look. */
  settingsFor?(session: Session): AgentSettings | undefined;
  /** Where a chat whose reply was cut off by a usage limit carries on: the agent's fallback list, in its order (`tried`: passed over). */
  nextRouteFor?(session: Session, tried?: { runner: string; model?: string }[]): NextRoute | undefined;
  /** Where a chat runs when the owner picks another AI tool for it in its picker. */
  routeTo?(session: Session, runner: string, model: string | undefined): SessionRoute | undefined;
  /** Where a new chat for an agent should run, when not simply on its own AI tool and model (fallbacks, a rival model family). */
  routeFor?(agentName: string, need: { differFromSession?: string; secondOpinion?: boolean; /** The size of the check it is part of, for a reviewer (D.7: its effort follows it). */ tier?: Tier; /** The review round (1 = initial check, 2+ = re-check of prior findings). */ round?: number; /** A builder's turn: `fix` is the small fixes after an approval (the Fast tier, when the tiers are set). */ step?: 'build' | 'fix' }): SessionRoute | undefined;
  mcpServersFor?(session: Session): McpServerSpec[];
  clientInfo?: { name: string; version: string };
  /** The knowledge packs that concern a session's agent (brief, section 12). */
  knowledgeFor?(session: Session): KnowledgePack[];
  /** A slice's acceptance items and the ruling on a verifier's claims about them (see `ReviewLoopDeps.acceptance`). */
  acceptance?: ReviewLoopDeps['acceptance'];
  /** Told when a spec's sign-off was approved: the host records the spec as agreed. */
  specApproved?(input: { root: string; specPath: string; specText: string }): void;
  /** Writes an accepted suggestion to the knowledge files. Returns what went wrong, or null. */
  applyProposal?(proposal: Proposal): Promise<string | null>;
  /** The projects open in the window (their main folders), whose `.relay/` Relay keeps committed. */
  projects?(): string[];
  /** Marks a spec inside a folder's .relay as agreed, as it stands. Returns what went wrong, if anything. */
  agreeSpec?(input: { root: string; specPath: string }): string | undefined;
  /** The workflows a chat in this folder can start: the user's shared ones and the project's own. */
  workflowsFor?(cwd: string | null): WorkflowDef[];
  /** What the host knows and decides about keeping knowledge up to date. */
  knowledgeUpkeep?: UpkeepHost;
  /** The knowledge that fits a task a worker is given: found from the task's words and the files it names. */
  knowledgeForTask?(input: { session: Session; taskText: string; role: string; folder: string }): Promise<TaskKnowledge[]>;
  /** How to start the agent-facing MCP server process: the script, and the program and environment that run it. */
  mcpServer?: { script: string; command: string; env?: Record<string, string> };
  /** The command that starts a runner kind's CLI, for reading its usage (`agy` for Antigravity). */
  runnerCommandFor?(runnerKind: string): string | undefined;
  /** The owner chose "Release by itself" for a project: a milestone is released when its last slice is merged, and said afterwards (off when not given). */
  releaseByItself?(project: string): boolean;
  /** The owner chose "Open pull requests instead of merging" for a project (off when not given). */
  pullRequestMode?(project: string): boolean;
  /** Runs `gh` for pull-request mode. Replaced in tests that have no `gh`. */
  exec?: Exec;
  /** An AI tool by the name the owner knows it under ("Claude Code"), for saying which one is out of usage. */
  toolNameFor?(runnerKind: string): string | undefined;
  /** Reads Codex's own record of its limits. Replaced in tests. */
  readCodexUsage?(): Promise<UsageLimit[] | undefined>;
  /** The roadmap's status as text, where no host gives it from its plan (`Runtime.roadmapText`): an engine run by itself, in a test. */
  roadmapStatus?(folder: string): string;
  /** Reviewers a change must have because of the paths it touches (explicit rules only), each with its rule. */
  requiredReviewersFor?(files: string[], folder: string): { agent: string; reason: string }[];
  /** A project's budget for its full test run, in minutes (`tests.fullRunBudget`). */
  fullRunBudget?(project: string): number;
  /** How a slice's plan says it is built: its title, the paths it may change, and the reviewers the Lead named in it. */
  /** Antigravity's own settings file, read (never written) for its `toolPermission`. Left out: the owner's, under the home folder. */
  antigravitySettings?: string;
  slicePlan?(cwd: string, specPath: string): { title?: string; /** What it is for, in its plan's one sentence. */ outcome?: string; /** The done slice it changes (Request changes). */ follows?: string; lanes: string[]; reviewers: string[]; /** The done slice it takes back out (Revert, stage 5). */ reverts?: string; /** The backup of the owner's data to put back once it is in. */ restoreData?: string } | undefined;
  /** What a project says about its paths, for the size of a check (`riskOf`): its path rules and its UI areas. */
  riskRules?(project: string): RiskRules;
  /** Knowledge packs whose review is overdue. */
  stalePacks?(folder: string): string[];
  /** Where run worktrees are made. Without it, runs work in the coordinator's folder. */
  /** A chat left untouched this long, with nothing asked of the user, counts as done. 0 or left out: never. Read each time it is used. */
  chatsDoneAfterMs?(): number;
  worktreesHome?: string;
  /** Where a project's backups of its data are kept (`~/.relay/projects/<id>/backups`). None kept without it. */
  backupsOf?: (project: string) => string;
  /** What program already listens on a port of this computer: a product is not started over it. */
  portOwner?: (port: number) => Promise<{ pid: string; command: string } | undefined>;
  /** Whether the product's address answers (a start is running only once it does): a real request when left out. */
  addressAnswers?: (url: string) => Promise<boolean>;
  /** How long a refresh after a merge waits for more merges, and how often it asks the address: shortened in tests. */
  refreshTiming?: { settleMs?: number; answerMs?: number };
  /** A failed start of the product is read by Lead before the owner is asked (on unless false: tests). */
  readFailedStarts?: boolean;
  /** Where Relay keeps its own record of folders that are not in git, so their changes can be shown and undone too. */
  recordsHome?: string;
  /**
   * Where each agent's own profile root is made (`<relay home>/agent-profiles`, `agentBrowser.ts`): given to it in its
   * environment, so the browsers it starts are found by it, and ended with it.
   */
  profilesHome?: string;
  /**
   * The Relay home this Relay is (`RELAY_HOME`, else ~/.relay; left out: read so). Every process it starts carries it
   * (`RELAY_STARTED_BY`), every process and chat it records is marked with it, and at start it acts only on what is its own:
   * a store copied from another home holds that home's processes, chats and copies, which this Relay never ends,
   * continues or removes (2026-12-01).
   */
  relayHome?: string;
  /** Runs a project's own commands (worktree setup, the project check). */
  commands?: CommandRunner;
  /** The app-wide test slots (`TestSlots`): every run of a project's tests Relay makes itself (a build copy's, a merged result's, a baseline's) takes one. Without it they are not held back. */
  testSlots?: TestSlots;
  /** 'none' runs project commands with plain `sh` instead of the user's login shell (tests). */
  commandShell?: 'login' | 'none';
  limits?: Partial<OrchestratorLimits>;
  /** Waiting times, shortened in tests. */
  timing?: { stopGraceMs?: number; termGraceMs?: number; killGraceMs?: number; pollMs?: number; resumeBusyWaitMs?: number; /** How long no reply may have ended before usage is read after one (30 s). */ usageQuietMs?: number; /** How long nothing may have been written, with no chat at work, before the room moved payloads left is given back (30 s). */ storeQuietMs?: number; /** How long after a knowledge check failed it is tried once more (ten minutes). */ upkeepRetryMs?: number; /** The new core's pipeline: its safety-net look, how long an agent may sit idle on a step, how long before something blocked is tried again. */ pipeline?: { tickMs?: number; staleMs?: number; retryMs?: number; answerMs?: number } };
}

export type RecoveryReport = RecoveryCounts & OrchestrationRecoveryCounts;

/**
 * Something read from an AI tool that is the same in every project (A.12: one Claude Code account is one account
 * everywhere): its usage limits, what it offers, who is signed in. In the app one project reads them and the others
 * are given the reading, so the tools are not asked once per project.
 */
export type SharedReading =
  | { kind: 'usage'; runnerKind: string; limits: UsageLimit[]; full: boolean }
  | { kind: 'offered'; name: string; options: unknown[]; at: number }
  | { kind: 'account'; runnerKind: string; account: { label: string | null; email: string | null; plan: string | null } };

type Answer<T> = T | undefined | Outcome<T> | Outcome<unknown>;
type Handlers = { [K in RuntimeRequestName]: (params: RuntimeParams<K>) => Answer<RuntimeResult<K>> | Promise<Answer<RuntimeResult<K>>> };

/** Said when something asks to rename, finish or delete the project's own chat. */
const KEPT_CHAT = 'This is the project\'s own chat with the agent in charge. It is kept: it cannot be renamed, marked done or deleted.';

const isOutcome = (value: unknown): value is Outcome<unknown> => typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';

/**
 * The headless core (brief, section 6). It owns the store, and answers its clients (the VS Code
 * host and the MCP server) through `request` and `onChange`. No `vscode` here.
 */
/** How adding a job's work went. `carried`: the user's own changes that were put back on top of it; `setAside`: ones kept in git's stash to be brought back. */
export type LandResult = { state: 'added' | 'nothing' | 'clash' | 'tests_failed' | 'refused' | 'blocked' | 'in_the_way'; files: string[]; text: string; /** A slice of the pipeline let go of the merge lock: its merged result failed twice, or a clash needs its builder. It goes back to its own copy, and nothing is recorded against its merge (`Pipeline.giveWay`). */ gaveWay?: 'tests' | 'clash'; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string; /** What an agent tried when its tests failed on the combined work, before the owner was asked. */ tried?: { agent: string; said: string }[] };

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
  readonly reviewLoop: ReviewLoop;
  /** The new core's slice pipeline (docs/plans/relay-core.md, rule 3). */
  readonly pipeline: Pipeline;
  readonly workflows: Workflows;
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
  private profilesHome: string | undefined;

  /**
   * THE environment every agent is started with, whatever its AI tool: its own command's, then its own profile root
   * (`profileEnv`, a folder made for it, by which the browsers it starts are ended with it), then, in a copy of a
   * project, the copy's own `docker compose` names.
   */
  agentEnv(session: { id: string; cwd?: string | null }, own: Record<string, string> | undefined): Record<string, string> {
    if (this.profilesHome) {
      try {
        fs.mkdirSync(profileRootOf(this.profilesHome, session.id), { recursive: true });
      } catch {
        // (the variable alone still finds what it starts)
      }
    }
    return {
      ...(own ?? {}),
      ...(this.profilesHome ? profileEnv(this.profilesHome, session.id) : {}),
      ...(this.newCore.isCopy(session.cwd) ? this.newCore.agentEnv(session.cwd) : {}),
    };
  }

  /**
   * A done slice as the owner is shown it (Part E, the done card and Home's Done row): what it does now (its builder's
   * sentence), its proof (`proofOf`, the one rule), where it is ("Live in your running product" while the product runs
   * from the project, else "In your project"), whether the owner has opened it since, and the backup of their data
   * made just before it was added (B.3a), which Revert offers to put back. Null when it is not done.
   */
  delivered(project: string, specPath: string, checks: { met: number; total: number }, product: Pick<ProductView, 'run' | 'backups'>): SliceDelivered | null {
    const record = this.sliceRecords.get(project, specPath);
    if (!record || record.state !== 'done') {
      return null;
    }
    const run = record.runId ? this.orchestration.getRun(record.runId) : undefined;
    // The backup Relay took as it added this slice's work. A slice of the pipeline's has its id on its event list,
    // written as it was taken (`Pipeline.backedUp`); one built before has only its job's words to be found by
    const owned = this.pipeline.owns(record.id);
    const kept = owned ? this.pipeline.backupOf(record.id) : undefined;
    const title = owned ? undefined : run?.objective.split('\n')[0].slice(0, 120);
    const backup = kept ? (product.backups ?? []).find((one) => one.id === kept.id) : title ? (product.backups ?? []).find((one) => one.why === `before "${title}" reaches the product` && one.at <= (record.mergedAt ?? record.updatedAt)) : undefined;
    return {
      doesNow: record.doesNow ?? null,
      // (a slice of the pipeline's: the proof its event list gives, the one rule for it; never the old tables, where it has nothing)
      proof: owned ? coreProofOf(this.pipeline.log.of(record.id)) : run ? proofOf(this.orchestration, run.id, checks) : '',
      where: product.run?.state === 'running' && product.run.target === MAIN_TARGET ? 'Live in your running product' : 'In your project',
      seen: this.sliceRecords.seenAt(record.id) !== null,
      restore: backup ? { id: backup.id, at: backup.at } : null,
    };
  }

  /**
   * The slices of a project that the new core's pipeline is moving now, between Building and Merged (held ones too),
   * by their titles: while there is one, the new core is not turned off (its merge and its folder rule are the pipeline's).
   */
  coreInFlight(project: string): string[] {
    const key = realPath(project);
    const records = new Set(
      this.core
        .all<{ id: string; project: string }>('SELECT id, project FROM slices WHERE run_id IS NOT NULL')
        .filter((row) => realPath(row.project) === key)
        .map((row) => row.id),
    );
    return this.pipeline.log
      .unfinished()
      .filter((sliceId) => records.has(sliceId))
      .map((sliceId) => this.pipeline.log.of(sliceId).filter((event) => event.kind === 'begun').at(-1))
      .map((begun) => (begun?.kind === 'begun' ? begun.data.title : 'A slice'));
  }

  /**
   * Why turning the new core on or off for a project cannot be done right now, or undefined when it can:
   * the one SSOT rule for every caller (Settings toggle and agent tool), checking both in-flight pipeline slices
   * and active old-core runs against the canonicalized project path.
   */
  newCoreToggleProblem(project: string, targetOn: boolean): string | undefined {
    const key = realPath(project);
    const sameProject = (candidate: string | null | undefined): boolean => !!candidate && realPath(candidate) === key;
    if (!targetOn) {
      const busy = this.coreInFlight(project);
      if (busy.length) {
        return `${busy.length === 1 ? `"${busy[0]}" is` : `${busy.length} slices are`} being built on the new core. Turn it off once ${busy.length === 1 ? 'it is' : 'they are'} merged, or stopped and put back to Planned.`;
      }
    }
    const active = this.orchestration.listRuns().filter((run) => {
      if (run.state !== 'active' || this.pipeline.ownsRun(run.id)) {
        return false;
      }
      const root = (run.worktreeId ? this.worktrees?.get(run.worktreeId)?.repoRoot : undefined) ?? this.journal.getSession(run.coordinatorSessionId)?.cwd;
      return sameProject(root);
    });
    if (active.length) {
      return `${active.length === 1 ? 'A job is' : `${active.length} jobs are`} running on this project. Turn the new core ${targetOn ? 'on' : 'off'} once ${active.length === 1 ? 'it has' : 'they have'} finished or been stopped.`;
    }
    if (targetOn) {
      const busy = this.coreInFlight(project);
      if (busy.length) {
        return `${busy.length === 1 ? `"${busy[0]}" is` : `${busy.length} slices are`} still in flight on the new core.`;
      }
    }
    return undefined;
  }

  /**
   * The command a project's builds are tested with, or undefined when it has none Relay knows of. On the new core,
   * once its baseline has run, it is the recipe's (what Relay itself ran and saw pass: tiktok's is `make test`,
   * which nothing else finds); otherwise the one found as before (`resolveProjectCheck`). Asked wherever something
   * is said or decided from whether the project has tests, so the two never disagree.
   */
  testCommandOf(project: string): string | undefined {
    const proved = this.newCore.testCommand(project);
    return proved !== undefined ? (proved === 'none' ? undefined : proved) : (resolveProjectCheck(project).command ?? undefined);
  }

  /**
   * How big a check a slice will get, before it is built: `riskOf` (the one rule) from its plan's lanes, read as the
   * review loop reads them before a build. Its build decides it again from the change; the slice's record keeps that.
   */
  plannedCheck(project: string, lanes: string[], reviewers: string[]): Tier {
    const rules = { ...this.riskRulesOf(project), noTests: !this.testCommandOf(project), namedReviewers: reviewers.length };
    return riskOf({ files: lanes.map((path) => ({ path })), planned: true }, rules).tier;
  }
  /** A milestone's release, the last step of the pipeline (rule 7): prepared when its last slice is merged. */
  readonly releases: Releases;
  /** Pull-request mode: a slice's work put up for the project's own checks, in place of being merged by Relay. */
  readonly pullRequests: PullRequests;
  private readonly pullRequestMode: (project: string) => boolean;
  /** Relay's own folder for copies of projects (the new core's merge and update copies are made in it). */
  /** Where build copies are made (`<home>/worktrees`), when they are. */
  readonly copiesHome: string | undefined;
  /** The Relay home this Relay is (`RuntimeDeps.relayHome`). */
  readonly relayHome: string;
  /** Whether this store is this home's (`ownStore`), once read. */
  private storeOwned: boolean | undefined;
  /** The store is another Relay home's (copied from it): nothing is carried on or started by itself, for the whole run. */
  private othersStore = false;
  private releaseSoon: NodeJS.Timeout | undefined;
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
  private readonly toolServer: ToolServer;
  private readonly carryOn: boolean;
  private readonly riskRulesOf: (project: string) => RiskRules;
  private readonly signedIn = new Map<string, { label: string | null; email: string | null; plan: string | null }>();
  /** What each AI tool offers, as read in another project, and when (newer than this project's own reading wins). */
  private readonly offeredElsewhere = new Map<string, { options: unknown[]; at: number }>();
  /** Where a reading this project made is sent to be shared (the app's other projects); nowhere by default. */
  shareReading: (reading: SharedReading) => void = () => undefined;
  private readonly trials = new Map<string, { command: string; args: string[]; env?: Record<string, string> }>();
  private readonly core: StoreCore;
  /** What a slice's plan says of how it is built (the host's reading of it). */
  private readonly slicePlanOf: RuntimeDeps['slicePlan'];
  /** Small things remembered for this project between runs (the app's replacement for VS Code's workspace state). */
  readonly projectState: ProjectState;
  /** Each milestone's short tag, given once and kept. */
  readonly milestoneTags: MilestoneTags;
  /** Each project's own chat with the agent in charge, and Relay's notes in it. */
  readonly projectChats: ProjectChats;
  /** The full test run and its time budget (D.6). */
  readonly fullRuns: FullRuns;
  private fullRunTimer: NodeJS.Timeout | undefined;
  /** The reading of each AI tool's usage that waits for replies to stop coming (see `readUsageWhenQuiet`). */
  private readonly usageSoon = new Map<string, NodeJS.Timeout>();
  private readonly usageQuietMs: number;
  /** The kinds of AI tool the team's agents run on. */
  private readonly runnerKinds: () => string[];
  private readonly recordsHome: string | undefined;
  private readonly storeQuietMs: number;
  private stopping = false;
  /** When each usage limit that stopped work was last seen to start again, by AI tool (`carryOnWhenLimitsReset`). */
  private readonly limitsSeen = new Map<string, number>();
  private limitTimer: NodeJS.Timeout | undefined;
  private readonly toolNameFor: (runnerKind: string) => string | undefined;
  /** Nothing is started by Relay itself yet (`RuntimeDeps.quiet`): lifted by the owner's first message. */
  private quietStart = false;
  /** A quiet start held back carrying work on and starting work by itself, until the owner writes (`liftQuiet`). */
  private held = false;
  /** Looks at every project's milestones for a release to prepare (set by `start`). */
  private releaseAll: () => void = () => undefined;
  private readonly gitRunner: GitRunner;
  /** A spec's acceptance items, when the host can read them. */
  private readonly acceptanceItems: NonNullable<RuntimeDeps['acceptance']>['items'] | undefined;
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
    this.leadAsks = (folder, text) => this.askAside(deps, folder, text);
    this.toolNameFor = (kind) => deps.toolNameFor?.(kind);
    this.riskRulesOf = (project) => deps.riskRules?.(project) ?? {};
    const startedAt = (deps.clock ?? { now: () => Date.now() }).now();
    const inspector = deps.inspector ?? new NodeProcessInspector();
    this.health = new Health(() => ({ journal: this.journal, store: this.orchestration, worktrees: this.worktrees, activity: this.activity, isLive: (id) => this.sessions.isLive(id), pidAlive, groupAlive: (pid) => inspector.groupAlive(pid), startedAt }));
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
    }, deps.profilesHome ? {
      home: deps.profilesHome,
      // (said in Relay's health, so a recurrence is seen)
      leftRunning: (found) => this.health.note({ kind: 'agent_browser', severity: 'warning', what: 'A browser an agent started was still running after the agent ended. Relay ended it.', count: found.length, ids: [...new Set(found.flatMap((browser) => (browser.sessionId ? [browser.sessionId] : [])))] }, this.now()),
      ...(deps.worktreesHome ? { copies: deps.worktreesHome, copyOf: (sessionId: string) => this.copyOnlyOf(sessionId), ownCopy: (folder: string) => this.inOwnCopy(folder) } : {}),
    } : undefined, {
      home: this.relayHome,
      // (left running, never signalled: said in Relay's health, so the owner can see what was not ended and why)
      strays: (found) => {
        for (const why of ['other_home', 'unproven'] as const) {
          const these = found.filter((stray) => stray.why === why);
          if (these.length) {
            this.health.note({ kind: 'stray_process', severity: 'warning', what: why === 'other_home' ? 'A process this project\'s store lists as running was started by another Relay (another RELAY_HOME). Relay left it alone.' : 'A process this project\'s store lists as running could not be shown to be this Relay\'s (it does not carry this Relay\'s home, or that cannot be read). Relay left it alone.', count: these.length, ids: these.map((stray) => String(stray.record.pid)) }, this.now());
          }
        }
      },
    });
    this.changes = new Changes(deps.git ?? new NodeGitRunner(), log, deps.recordsHome);
    this.recordsHome = deps.recordsHome;
    this.profilesHome = deps.profilesHome;
    this.usageQuietMs = deps.timing?.usageQuietMs ?? 30_000;
    this.runnerKinds = () => [...new Set((deps.agents?.() ?? []).map((agent) => agent.runnerKind))];
    this.sessions = new SessionManager({
      changes: this.changes,
      // (a listener that throws never stops the reply being written)
      onDelta: (delta) => this.streamListeners.forEach((listener) => {
        try {
          listener(delta);
        } catch {
          // (the window's line closed as it was written to)
        }
      }),
      // (a session in a job's copy: the project the copy was made from, watched for files written there by mistake)
      projectOf: (session) => (session.worktreeId ? this.worktrees?.get(session.worktreeId)?.repoRoot : undefined),
      // (the new core: a chat in the project folder only looks there, and what its steps change there is put back)
      projectFolder: { looksOnly: (session) => this.newCore.looksOnly(session), watch: (session, folder) => this.newCore.watch(session, folder) },
      journal: this.journal,
      guarded: (sessionId) => this.guarded(sessionId),
      registry: this.processes,
      clock,
      log,
      stopGraceMs: deps.timing?.stopGraceMs,
      settingsFor: deps.settingsFor,
      routeFor: deps.routeFor,
      nextRouteFor: deps.nextRouteFor,
      routeTo: deps.routeTo,
      launchKindFor: deps.launchKindFor,
      // (the next chat for this agent should see the limit, so it starts on a fallback)
      onUsageLimit: (session) => {
        const resetsAt = this.reachedResetAt(session.runnerKind);
        if (resetsAt) {
          this.rememberLimitReset(session.runnerKind, resetsAt);
        }
        void this.request('usage.refresh', { runnerKind: session.runnerKind });
      },
      resetsAtFor: (runnerKind) => this.reachedResetAt(runnerKind),
      onHeadsUp: (input) => this.headsUpListeners.forEach((listener) => listener(input)),
      permissions: deps.permissions,
      continueAfterRestart: deps.continueAfterRestart !== false,
      // The session's own preamble, then a short index of the packs that concern it. Pack text is
      // never sent here: an agent reads a pack with knowledge_get when its task touches it.
      preambleFor: (session) => {
        // (only the packs that concern this agent are listed; any pack can still be read by name)
        const packs = (deps.knowledgeFor?.(session) ?? []).filter((pack) => pack.concerns !== false);
        const index = packs.length
          ? `<knowledge-index>\nThis project keeps knowledge packs. Read one in full with the knowledge_get tool when your task touches it.\n${packs.map((pack) => `- ${pack.name}: ${pack.summary}`).join('\n')}\n</knowledge-index>`
          : '';
        // (the project's own chat: what Relay has left the owner in it, so its agent can say what Relay suggested)
        return [deps.preambleFor?.(session) ?? '', index, this.projectChats.told(session.id) ?? ''].filter(Boolean).join('\n\n') || undefined;
      },
      instructionsFor: (session) => deps.preambleFor?.(session),
      asideFor: (session) => this.projectChats.untold(session.id),
      // (a slice's question is one question, however many cards show it: answering one answers them all)
      twinsOf: (sessionId, item) => this.sliceQuestions.twins(sessionId, item),
      // (a chat of another Relay home's, in a store copied from it, never continues that Relay's conversation, nor starts in its copies)
      home: { home: this.relayHome, owns: (session) => this.ownsChat(session), othersCopy: (folder) => this.inOthersCopy(folder) },
      uploadsDir: projectUploadsDir,
      // (Antigravity asks before it acts when isolated to Relay's own `relay-read-only` CLI dir, or when its own setting says so)
      keepsReadOnly: (runnerKind, session) => {
        if (runnerKind !== 'antigravity') {
          return true;
        }
        const launch = session ? deps.launchFor?.(session) : undefined;
        if (canIsolateAntigravityReadOnly(launch) && ensureAntigravityReadOnlySettings(deps.antigravitySettings)) {
          return true;
        }
        if (antigravityHoldsReadOnly(antigravityToolPermission(deps.antigravitySettings))) {
          return true;
        }
        this.health.note({ kind: 'agent_guard', severity: 'warning', what: 'Antigravity is set to always proceed, so Relay cannot keep its read-only chats from writing; Lead and reviewers run elsewhere.', count: 1, ids: [] }, this.now());
        return false;
      },
      // (for an agent started fresh in a chat: the roadmap and where each slice stands, as its own tool would read it)
      stateFor: (session) => roadmapOf((session.worktreeId ? this.worktrees?.get(session.worktreeId)?.repoRoot : undefined) ?? session.cwd ?? undefined),
      mcpServersFor: (session) => [
        ...(deps.mcpServersFor?.(session) ?? []),
        ...(deps.mcpServer && this.toolServer.listening
          ? // (its pid is recorded when it says hello: it carries this home as everything Relay starts does, since an AI
            // tool may start it with only a few of its own variables)
            [{ name: 'relay', command: deps.mcpServer.command, args: [deps.mcpServer.script], env: { ...(deps.mcpServer.env ?? {}), RELAY_URL: this.toolServer.url, RELAY_TOKEN: this.toolServer.token, RELAY_CALLER: session.id, [STARTED_BY]: this.relayHome } }]
          : []),
      ],
      adapterFor: (session, sink) => {
        // (a start command being tried for a tool is used for Relay's own chat on it, and for nothing else)
        const trial = this.journal.isInternal(session.id) ? this.trials.get(session.agentName) : undefined;
        const usual = deps.launchFor?.(session);
        // (started the same way as the tool's usual command: through the same kind of shell)
        const launch = trial ? { ...trial, shell: usual?.shell ?? ('login' as const), nativeSubagents: true } : usual;
        if (!launch) {
          throw new Error(`No runner is configured for ${session.agentName}.`);
        }
        const wanted = deps.settingsFor?.(session);
        const readOnly = (() => {
          // (a chat asked only to look is read only in its runner's own terms as well)
          if (this.journal.getSession(session.id)?.runner?.lookOnly) {
            return true;
          }
          // (nor is one given work that changes files, whatever its agent usually may do)
          if (this.journal.getSession(session.id)?.runner?.mayChange) {
            return false;
          }
          // (nor does any chat change files in the project folder of a project on the new core)
          if (this.newCore.looksOnly(session)) {
            return true;
          }
          return wanted?.access === 'read' || (wanted?.access === undefined && wanted?.readOnly === true);
        })();
        const askOnly = !readOnly && (wanted?.access === 'ask' || (wanted?.access === undefined && deps.permissions?.() === 'ask'));
        if (session.runnerKind === 'antigravity' && !this.journal.isInternal(session.id) && !readOnly) {
          upgradeAntigravityReadOnlyHookIfPresent(deps.antigravitySettings);
        }
        const isolatedLaunch = session.runnerKind === 'antigravity' && !this.journal.isInternal(session.id) && (readOnly || askOnly) ? isolateAntigravityReadOnly(launch, deps.antigravitySettings, { readOnly }) : launch;
        // Grant Antigravity sessions (both read-only Lead and writable workers) workspace visibility into staged uploads
        const effectiveLaunch = (() => {
          if (session.runnerKind !== 'antigravity' || this.journal.isInternal(session.id) || !projectUploadsDir || !isolatedLaunch.args.includes('acp')) {
            return isolatedLaunch;
          }
          try {
            fs.mkdirSync(projectUploadsDir, { recursive: true, mode: 0o700 });
          } catch {
            return isolatedLaunch;
          }
          return { ...isolatedLaunch, args: [...isolatedLaunch.args, '--add-dir', projectUploadsDir] };
        })();
        return new AcpAdapter({
          sessionId: session.id,
          launch: { ...effectiveLaunch, env: this.agentEnv(session, effectiveLaunch.env) },
          nativeSubagents: effectiveLaunch.nativeSubagents,
          readOnly,
          dialect: dialectFor(session.runnerKind),
          spawner,
          registry: this.processes,
          sink,
          log,
          clientInfo: deps.clientInfo ?? { name: 'relay', version: '0.0.0' },
          resumeBusyWaitMs: deps.timing?.resumeBusyWaitMs,
          onNotification: (method, params) => {
            this.usage.notification(session.runnerKind, method, params);
            // Who is signed in, when the tool says: kept in memory only, shown on its subscription, never logged
            const status = method === '_auth/status_update' ? (params.authStatus as { label?: unknown; account?: { email?: unknown; plan?: unknown } } | undefined) : undefined;
            if (status) {
              const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
              const account = { label: text(status.label), email: text(status.account?.email), plan: text(status.account?.plan) };
              this.signedIn.set(session.runnerKind, account);
              this.shareReading({ kind: 'account', runnerKind: session.runnerKind, account });
            }
          },
        });
      },
    });

    this.consents = new Consents(this.core, () => deps.permissions?.() !== 'ask');
    this.commands = deps.commands ?? new ShellCommandRunner(spawner, this.processes, deps.commandShell ?? 'login', inspector);
    this.copiesHome = deps.worktreesHome;
    this.newCore = new NewCore({
      core: this.core,
      state: this.projectState,
      git: deps.git ?? new NodeGitRunner(),
      changes: this.changes,
      commands: this.commands,
      log,
      home: deps.worktreesHome,
      activity: () => this.git,
      ask: (folder, text) => this.askAside(deps, folder, text),
      testSlots: deps.testSlots,
      // (and in a store of another Relay home's: its project's baseline and spare copy are that Relay's)
      quiet: () => this.startsNothing,
    });
    this.usage = new UsageService({
      core: this.core,
      commands: this.commands,
      log,
      commandFor: deps.runnerCommandFor,
      readCodex: deps.readCodexUsage,
      noted: (runnerKind, limits, full) => this.shareReading({ kind: 'usage', runnerKind, limits, full }),
      // A chat of Relay's own on that runner: opened, asked the one command, closed. Never listed anywhere.
      askRunner: async (runnerKind, command, cwd) => {
        const agent = (deps.agents?.() ?? []).find((candidate) => candidate.runnerKind === runnerKind);
        if (!agent || this.quietStart) {
          return undefined;
        }
        const opened = await this.sessions.open({ agentName: agent.name, runnerKind, cwd, internal: true });
        if (!opened.ok) {
          return undefined;
        }
        try {
          this.sessions.send(opened.value.id, { source: 'system', text: command });
          await this.sessions.settled(opened.value.id);
          return this.journal
            .listItems(opened.value.id)
            .filter((item) => item.kind === 'assistant_message')
            .map((item) => String(item.payload.text ?? ''))
            .join('\n');
        } finally {
          await this.sessions.close(opened.value.id);
          // (read and done with: nothing of it is kept)
          deleteInternalChats(this.core, [opened.value.id]);
        }
      },
    });
    // After a reply, the runner's limits are read again (at most once a minute), once replies have stopped coming:
    // routing must not use stale numbers, and a reading must not start an AI tool of its own after every reply of a
    // busy job. (Not after a reply in a chat of Relay's own: the reading itself is one.)
    this.sessions.onTurnEnded(({ session }) => !this.journal.isInternal(session.id) && this.readUsageWhenQuiet(session.runnerKind));
    this.fileChanges = new FileChanges({ core: this.core, store: this.orchestration, journal: this.journal, log });
    this.sessions.onTurnEnded(({ session, turn }) => this.fileChanges.turnEnded(session, turn));
    this.worktrees = deps.worktreesHome
      ? new Worktrees({ core: this.core, git: deps.git ?? new NodeGitRunner(), changes: this.changes, commands: this.commands, consents: this.consents, log, home: deps.worktreesHome })
      : undefined;
    this.git = new GitActivity({ core: this.core, git: deps.git ?? new NodeGitRunner(), log, worktrees: () => this.worktrees, runState: (runId) => this.orchestration.getRun(runId)?.state, runInfo: (runId) => ((run) => (run ? { title: run.objective.split('\n')[0].slice(0, 100), agent: this.journal.getSession(run.coordinatorSessionId)?.agentName ?? null } : undefined))(this.orchestration.getRun(runId)) });
    if (this.worktrees) {
      this.worktrees.core = { on: (repoRoot) => this.newCore.on(repoRoot), mainOf: (repoRoot) => this.newCore.mainOf(repoRoot), recipeOf: (repoRoot) => this.newCore.recipeOf(repoRoot), prepare: (repoRoot, copy, checkoutMs) => this.prepareCopy(repoRoot, copy, checkoutMs), takeSpare: (repoRoot, target, branch, start) => this.newCore.takeSpare(repoRoot, target, branch, start) };
      this.worktrees.activity = this.git;
      // A message of Relay's that the project's own rule refuses: an agent writes one that follows it, in a chat of
      // Relay's own that only looks (it may read the rule), opened for that and closed. Never listed anywhere
      this.worktrees.reword = async ({ folder, message, refusal }) => {
        const said = await this.askAside(deps, folder, rewordAsk(message, refusal));
        return said === undefined ? undefined : commitLineOf(said);
      };
    }
    this.milestones = new Milestones({
      core: this.core,
      git: deps.git ?? new NodeGitRunner(),
      log,
      worktrees: () => this.worktrees,
      slices: () => this.sliceRecords,
      activity: () => this.git,
      roadmap: (project) => deps.roadmapFor?.(project),
      check: (input) => this.checks.run({ runId: input.runId, cwd: input.cwd, project: input.project, askSessionId: this.orchestration.getRun(input.runId)?.coordinatorSessionId ?? '' }),
      // (never while a quiet start holds back what Relay does by itself: its store may be a copy of the owner's)
      autoMerge: () => !this.quietStart && !this.held && (deps.autoMerge?.() ?? true),
      // (the merge queue: in the same line as a job's or a slice's work going into the project)
      inLine: (work) => this.inTurn({ id: `milestone:${++this.milestoneMerges}`, name: 'a milestone' }, work),
      beforeMerge: async (project, title) => (this.product.backsUp(project) ? this.product.backup(project, `before the milestone "${title}" reaches the product`) : null),
      retiring: async (project, key) => {
        const running = this.product.view(project).run;
        if (running?.target === key && running.state !== 'stopped') {
          await this.product.stop(project);
        }
      },
      settle: async ({ title, worktreeId, runId, files }) => {
        // (settled by the builder of its last slice, as a job of its own in that slice's chat, working in the milestone's worktree)
        const last = this.orchestration.getRun(runId);
        const builder = this.builderOf(runId);
        const created = last && builder ? this.orchestrator.runCreate(last.coordinatorSessionId, { objective: `Merge the milestone ${title}` }) : undefined;
        const run = created?.ok ? this.orchestration.getRun(created.value.runId as string) : undefined;
        if (!run || !builder) {
          return false;
        }
        this.orchestration.setRunWorktree(run.id, worktreeId);
        try {
          return await this.settleClash({ run, worktreeId, agent: builder, what: `the milestone ${title}`, files });
        } finally {
          this.orchestration.setRunState(run.id, 'completed');
        }
      },
      repair: async ({ title, worktreeId, runId, command, output }) => {
        // (by the builder of its last slice, as a job of its own in that slice's chat, working in the milestone's worktree)
        const last = this.orchestration.getRun(runId);
        const builder = this.builderOf(runId);
        const created = last && builder ? this.orchestrator.runCreate(last.coordinatorSessionId, { objective: `Fix the tests on the milestone ${title}` }) : undefined;
        const run = created?.ok ? this.orchestration.getRun(created.value.runId as string) : undefined;
        if (!run || !builder) {
          return null;
        }
        this.orchestration.setRunWorktree(run.id, worktreeId);
        try {
          const said = await this.repair({ run, agent: builder, what: `the whole milestone ${title}`, command, output });
          return said === null ? null : { agent: builder, said };
        } finally {
          this.orchestration.setRunState(run.id, 'completed');
        }
      },
    });
    this.product = new ProductRuns({ core: this.core, commands: this.commands, log, worktrees: () => this.worktrees, milestones: () => this.milestones, slices: () => this.sliceRecords, backupsOf: deps.backupsOf, portOwner: deps.portOwner, answers: deps.addressAnswers, ask: deps.readFailedStarts === false ? undefined : (project, text) => this.askAside(deps, project, text), state: this.projectState });
    this.refresh = new ProductRefresh({
      product: this.product,
      commands: this.commands,
      log,
      now: () => this.core.clock.now(),
      state: this.projectState,
      answers: deps.addressAnswers,
      timing: deps.refreshTiming,
      ask: deps.readFailedStarts === false ? undefined : (project, text) => this.askAside(deps, project, text),
      // (said afterwards, as a note of Relay's in the project's chat: it asks nothing)
      said: (project, id, text) => {
        if (this.projectChats.post(project, { id, text, actions: [] })) {
          this.projectChats.settle(project, id, { state: 'done' });
        }
      },
      sliceEvent: (runId, refreshed) => this.pipeline.refreshed(runId, refreshed),
      // (Lead is given the work in a chat of its own, the way it works out how the product runs: never the owner)
      askLead: async (project, text, title) => {
        const agents = (deps.agents?.() ?? []).filter((candidate) => candidate.runnerKind);
        const agent = agents.find((candidate) => candidate.name === 'Lead') ?? agents[0];
        if (!agent || this.startsNothing) {
          return;
        }
        const opened = await this.sessions.open({ agentName: agent.name, runnerKind: agent.runnerKind, cwd: project });
        if (!opened.ok) {
          return;
        }
        this.journal.setRunnerInfo(opened.value.id, { runner: { ...(opened.value.runner ?? {}), title } });
        this.sessions.send(opened.value.id, { source: 'system', from: 'Relay', text });
      },
    });
    // (a copy removed by any path, by hand, replaced by a newer build or tidied away, stops the product running from it first)
    if (this.worktrees) {
      this.worktrees.leaving = async (folder) => {
        await this.product.stopIfFrom(folder);
        // (and the containers of the copy's own Compose project go with it)
        await this.newCore.containersDown(folder);
      };
    }
    const folders = new RunFolders({ worktrees: this.worktrees, store: this.orchestration, journal: this.journal, sessions: this.sessions, consents: this.consents, log, milestones: () => this.milestones, prepared: (run, folder) => this.revertIfAsked(run, folder) });
    // A consent card's answer: remembered when it is to stand, and acted on
    this.sessions.onRuntimeAnswer((_sessionId, question, answer) => {
      const consent = question.payload.consent as { key?: unknown; label?: unknown; worktreeId?: unknown } | undefined;
      if (!consent || typeof consent.key !== 'string' || !('optionId' in answer)) {
        return;
      }
      if (answer.optionId === 'always') {
        this.consents.set(consent.key, String(consent.label ?? ''), 'allow');
      }
      if ((consent as { check?: unknown }).check) {
        this.checks.answered(consent.key, answer.optionId === 'always' || answer.optionId === 'once');
      }
      if ((answer.optionId === 'always' || answer.optionId === 'once') && typeof consent.worktreeId === 'string') {
        void this.worktrees?.runSetup(consent.worktreeId);
      }
    });
    // "Keep the changes?" for an agent that asks first: keep moves the chat's baseline; undo puts the files back and tells the agent
    this.sessions.onRuntimeAnswer((sessionId, question, answer) => {
      const review = question.payload.changeReview as { files?: unknown } | undefined;
      if (!review || !('optionId' in answer)) {
        return;
      }
      const files = Array.isArray(review.files) ? (review.files as string[]) : [];
      void (async () => {
        if (answer.optionId === 'undo') {
          for (const file of files) {
            await this.request('session.undo', { sessionId, path: file });
          }
          if (this.sessions.isLive(sessionId)) {
            this.sessions.send(sessionId, { source: 'system', from: 'Relay', text: `The user undid the changes you made to: ${files.join(', ')}. The files are as they were before. Ask before changing files.` });
          }
        } else {
          for (const file of files) {
            await this.request('session.keep', { sessionId, path: file });
          }
        }
      })();
    });
    this.orchestrator = new Orchestrator({
      journal: this.journal,
      store: this.orchestration,
      sessions: this.sessions,
      processes: this.processes,
      log,
      agents: () => deps.agents?.() ?? [],
      folderFor: (input) => folders.folderFor(input),
      worktrees: this.worktrees,
      limits: deps.limits,
      knowledgeForTask: deps.knowledgeForTask,
      questions: this.sliceQuestions,
      titleOf: (specPath) => {
        // (the slice's own project: where its record is kept)
        const project = this.core.get<{ project: string }>('SELECT project FROM slices WHERE spec_path = ? ORDER BY updated_at DESC LIMIT 1', specPath)?.project;
        return project ? deps.slicePlan?.(project, specPath)?.title : undefined;
      },
    });
    const gitRunner = deps.git ?? new NodeGitRunner();
    this.checks = new Checks({ store: this.orchestration, changes: this.changes, commands: this.commands, consents: this.consents, sessions: this.sessions, log });
    // A project's test command that could not even start here: an agent reads the project and says what its developers
    // run, and what a copy needs linked to run it. Relay keeps both in the project's `.relay/` (committed by itself)
    // (on the new core the test command is the recipe's, and a command run in a copy is given the copy's own ports)
    this.checks.recipe = { test: (project) => this.newCore.testCommand(project), env: (cwd, project) => this.newCore.envFor(cwd, project) };
    // (each run's whole output, beside the project's store; where nothing says, in the system's temporary folder)
    this.checks.outputDir = (project) => (deps.backupsOf ? nodePath.join(nodePath.dirname(deps.backupsOf(project)), 'test-output') : nodePath.join(os.tmpdir(), 'relay-test-output', createHash('sha1').update(project).digest('hex').slice(0, 12)));
    this.checks.findCheck = async ({ project, command, output }) => {
      const said = await this.askAside(deps, project, findCheckAsk(command, output, this.worktrees?.settingsOf(project).link ?? []));
      const found = said === undefined ? undefined : checkFoundIn(said);
      if (!found) {
        return undefined;
      }
      const rulesFile = nodePath.join(recordsRoot(project), 'rules.md');
      const settingsFile = nodePath.join(recordsRoot(project), 'worktrees.json');
      const before = (file: string) => {
        try {
          return fs.readFileSync(file, 'utf8');
        } catch {
          return undefined;
        }
      };
      const rules = before(rulesFile);
      const settings = before(settingsFile);
      await fs.promises.mkdir(nodePath.dirname(rulesFile), { recursive: true });
      await fs.promises.writeFile(rulesFile, withCheckCommand(rules ?? '', found.command));
      const linked = (await this.worktrees?.addLinks(project, found.link)) ?? [];
      this.core.log.info('check.command_found', { project, was: command, now: found.command, linked: linked.join(', ') });
      void this.worktrees?.keepRelay(project).catch(() => false);
      const undo = async () => {
        for (const [file, text] of [[rulesFile, rules], [settingsFile, settings]] as const) {
          await (text === undefined ? fs.promises.rm(file, { force: true }) : fs.promises.writeFile(file, text));
        }
        this.core.log.info('check.command_undone', { project, was: found.command });
        void this.worktrees?.keepRelay(project).catch(() => false);
      };
      return { command: found.command, undo };
    };
    this.receipts = new Receipts({ store: this.orchestration, journal: this.journal, worktrees: this.worktrees, changes: this.changes, git: gitRunner, clock, log, stalePacks: deps.stalePacks });
    this.upkeep = new Upkeep({ journal: this.journal, sessions: this.sessions, changes: this.changes, worktrees: this.worktrees, log, agents: () => deps.agents?.() ?? [], host: deps.knowledgeUpkeep, guarded: (sessionId) => this.guarded(sessionId), sealed: (folder) => this.newCore.on(folder), retryMs: deps.timing?.upkeepRetryMs });
    this.reviewLoop = new ReviewLoop({
      settled: (sessionId) => this.sessions.settled(sessionId),
      acceptance: deps.acceptance,
      sliceTaken: ({ caller, specPath, runId }) => {
        const project = this.journal.getSession(caller)?.cwd;
        const record = project ? this.sliceRecords.get(project, specPath) : undefined;
        const underWay = record && ['building', 'checking', 'reviewing', 'merging'].includes(record.state);
        // (its own job carrying on, a fix round or a build started for it by Relay, is not a second build)
        return underWay && record.runId && record.runId !== runId ? `this slice is already being built (run ${record.runId}), started from the Roadmap or another chat. Do not build it again: wait for that build, which reports in its own chat` : undefined;
      },
      onRuled: (run, ruling, stamp) => {
        const project = this.journal.getSession(run.coordinatorSessionId)?.cwd;
        const items = run.specPath && project ? (this.acceptanceItems?.({ root: this.sliceRecords.ofRun(run.id)?.project ?? project, specPath: run.specPath })?.items ?? []) : [];
        this.sliceRecords.ruled(run.id, ruling, (n) => items.find((item) => item.n === n)?.id ?? `c${n}`, stamp);
      },
      onCovered: (run, covered, stamp) => {
        const project = this.journal.getSession(run.coordinatorSessionId)?.cwd;
        const items = run.specPath && project ? (this.acceptanceItems?.({ root: this.sliceRecords.ofRun(run.id)?.project ?? project, specPath: run.specPath })?.items ?? []) : [];
        this.sliceRecords.covered(run.id, covered.map((row) => ({ checkId: items.find((item) => item.n === row.n)?.id ?? `c${row.n}`, text: `Covered by \`${row.test}\` (${row.reused ? 'reused' : 'new'}): passed in Relay's run.`, files: [row.file] })), stamp);
      },
      onSpecApproved: (input) => deps.specApproved?.(input),
      store: this.orchestration,
      journal: this.journal,
      orchestrator: this.orchestrator,
      checks: this.checks,
      changes: this.changes,
      receipts: this.receipts,
      worktrees: this.worktrees,
      log,
      requiredReviewersFor: deps.requiredReviewersFor,
      riskRules: deps.riskRules,
      onTier: (run, tier) => void this.sliceRecords.tiered(run.id, tier),
    });
    this.workflows = new Workflows({
      store: this.orchestration,
      journal: this.journal,
      orchestrator: this.orchestrator,
      sessions: this.sessions,
      reviewLoop: this.reviewLoop,
      checks: this.checks,
      log,
      folderOf: (run) => {
        const worktree = run.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
        return worktree?.state === 'ready' ? worktree.path : (this.journal.getSession(run.coordinatorSessionId)?.cwd ?? process.cwd());
      },
      workflowsFor: (cwd) => deps.workflowsFor?.(cwd) ?? [],
      agreeSpec: deps.agreeSpec,
    });
    this.sliceRecords = new SliceRecords({
      core: this.core,
      store: this.orchestration,
      journal: this.journal,
      log,
      land: (runId) => this.mergeOrPutUp(runId),
      pullRequestOf: (runId) => this.pullRequests.of(runId),
      holdsWork: (runId) => this.holdsWork(runId),
      chatBusy: (sessionId) => this.chatBusy(sessionId),
      // (never while a quiet start holds back what Relay does by itself: its store may be a copy of the owner's)
      autoMerge: () => !this.quietStart && !this.held && (deps.autoMerge?.() ?? true),
      headOf: async (runId) => {
        const run = this.orchestration.getRun(runId);
        const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
        const head = worktree?.state === 'ready' ? await this.gitRunner.run(worktree.path, ['rev-parse', '--short', 'HEAD']) : undefined;
        return head?.code === 0 ? head.stdout.trim() : undefined;
      },
      ended: (record) => void this.sliceEnded(record).catch(() => log.warn('slice.result_failed', { sliceId: record.id })),
      ofCore: (record) => this.coreOf(record),
      // (a slice stopped, put back to Planned or merged: what its job asked the owner is withdrawn everywhere)
      questionsEnd: (record, why) => this.withdrawSliceQuestions(record.specPath, why),
      supersede: (project, specPath, keepRunId) => {
        // An earlier build of the slice, never merged: the merged one replaces it
        const runs = this.orchestration.listRuns();
        for (const run of runs.filter((candidate) => candidate.id !== keepRunId && candidate.specPath?.replace(/\\/g, '/') === specPath && candidate.worktreeId && this.orchestration.landedAt(candidate.id) === null && this.journal.getSession(candidate.coordinatorSessionId)?.cwd === project)) {
          // (once: it is asked from every record's change and every sync, and a removal under way is not begun again)
          const copy = run.worktreeId as string;
          if (this.holdsWork(run.id) && !this.activity.busy(run.id) && !this.superseding.has(copy)) {
            this.superseding.add(copy);
            void this.worktrees
              ?.remove(copy, { discard: true, superseded: true })
              .catch(() => undefined)
              .finally(() => this.superseding.delete(copy));
          }
        }
        // (and what an earlier job's chat said of its failure is cleared: the slice is merged now)
        this.retireSliceResults(project, specPath, keepRunId, 'merged', runs);
      },
    });
    this.pullRequestMode = (project) => deps.pullRequestMode?.(project) === true;
    this.pullRequests = new PullRequests({
      core: this.core,
      git: gitRunner,
      log,
      exec: deps.exec,
      copyOf: (runId) => {
        const run = this.orchestration.getRun(runId);
        const record = this.sliceRecords.ofRun(runId);
        const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
        return record && worktree?.state === 'ready' ? { path: worktree.path, branch: worktree.branch, project: record.project, specPath: record.specPath } : undefined;
      },
      describe: (runId) => {
        const record = this.sliceRecords.ofRun(runId);
        const plan = record ? this.slicePlanOf?.(record.project, record.specPath) : undefined;
        const ruled = record ? this.sliceRecords.checks(record.project, record.specPath) : [];
        const said = (this.orchestration.listTasks(runId).filter((task) => task.role === 'build' && typeof (task.result as { doesNow?: unknown } | null)?.doesNow === 'string').at(-1)?.result as { doesNow?: string } | undefined)?.doesNow;
        return {
          title: plan?.title ?? (record ? nodePath.posix.basename(record.specPath).replace(/\.md$/i, '') : 'A slice'),
          asked: plan?.outcome ?? null,
          doesNow: record?.doesNow ?? said ?? null,
          proof: (record && this.pipeline.owns(record.id) ? coreProofOf(this.pipeline.log.of(record.id)) : proofOf(this.orchestration, runId, { met: ruled.filter((check) => check.status === 'met').length, total: ruled.length })) || null,
          files: [...this.fileChanges.reasons(runId)].map(([path, reason]) => ({ path, why: reason.why })),
        };
      },
      failed: (runId, text) => {
        this.orchestration.setLanding(runId, { state: 'blocked', files: [], text });
        this.sliceRecords.sync();
      },
      // (a slice of the new core: its pipeline is told, and says what its pull request came to in its own event list)
      closed: (runId) => (this.sliceRecords.sync(), this.pipeline.look(runId)),
      bringIn: (runId) => (this.pipeline.ownsRun(runId) ? this.pipeline.advance(this.sliceRecords.ofRun(runId)?.id as string) : this.landPullRequest(runId)),
    });
    this.releases = new Releases({
      core: this.core,
      state: this.projectState,
      git: gitRunner,
      commands: this.commands,
      log,
      roadmap: (project) => deps.roadmapFor?.(project),
      tagOf: (project, ids) => this.milestoneTags.of(project, ids),
      slice: (project, specPath) => {
        const milestone = deps.roadmapFor?.(project)?.find((candidate) => candidate.slices.includes(specPath));
        const record = this.sliceRecords.get(project, specPath);
        // (merged: its record says done; one finished before slices had records, when its roadmap has it ticked)
        if (record ? record.state !== 'done' : !milestone?.ticked?.includes(specPath)) {
          return undefined;
        }
        const plan = this.slicePlanOf?.(project, specPath);
        return { title: milestone?.titles?.[specPath] ?? plan?.title ?? nodePath.posix.basename(specPath).replace(/\.md$/i, ''), doesNow: record?.doesNow ?? null, reverts: !!plan?.reverts, follows: !!plan?.follows };
      },
      byItself: (project) => deps.releaseByItself?.(project) === true,
      ask: (project, text) => this.askAside(deps, project, text),
      // (said afterwards, as a note of Relay's in the project's chat: it asks nothing)
      said: (project, id, text) => {
        if (this.projectChats.post(project, { id, text, actions: [] })) {
          this.projectChats.settle(project, id, { state: 'done' });
        }
      },
    });
    this.pipeline = new Pipeline({
      core: this.core,
      store: this.orchestration,
      journal: this.journal,
      orchestrator: this.orchestrator,
      sessions: this.sessions,
      checks: this.checks,
      changes: this.changes,
      git: gitRunner,
      worktrees: this.worktrees,
      newCore: this.newCore,
      log,
      agents: () => deps.agents?.() ?? [],
      slice: (sliceId) => this.sliceRecords.byId(sliceId),
      attach: (run) => this.sliceRecords.attach(run),
      sync: () => this.sliceRecords.sync(),
      land: (runId) => this.landOrPutUp(runId),
      folderNotes: (runId, since) =>
        this.git
          .forRun(runId)
          .filter((action) => action.at >= since && (action.kind === 'outside_changes' || action.kind === 'outside_left' || action.kind === 'folder_put_right'))
          .sort((a, b) => a.at - b.at)
          // (the sentences Relay's notes in the project's chat say them with: `outsideSaid`, `putRightSaid`)
          .map((action) => (action.kind === 'outside_changes' ? outsideSaid({ files: (action.detail ?? '').split('\n').filter(Boolean), commit: action.ref }) : action.kind === 'folder_put_right' ? putRightSaid(action) : `${action.text}.`)),
      usageOut: (sessionId) => this.limitStops().some((stop) => stop.sessions.includes(sessionId)),
      saidDoesNow: (sliceId, text) => this.sliceRecords.saidDoesNow(sliceId, text),
      putBack: (sliceId) => this.sliceRecords.putBack(sliceId),
      tiered: (runId, tier) => void this.sliceRecords.tiered(runId, tier),
      planOf: (cwd, specPath) => deps.slicePlan?.(cwd, specPath),
      riskRules: deps.riskRules,
      requiredReviewersFor: deps.requiredReviewersFor,
      routeFor: deps.routeFor && ((agentName, need) => deps.routeFor?.(agentName, need)),
      fallbackFor: (session, tried) => {
        const next = deps.nextRouteFor?.(session, tried);
        if (!next || next.room === false) {
          return undefined;
        }
        const { sameTool: _same, room: _room, ...route } = next;
        return route;
      },
      timing: deps.timing?.pipeline,
      testSlots: deps.testSlots,
      nameOf: (runId) => this.sliceName(runId),
    });
    this.activity.core = (runId) => this.pipeline.atWork(runId);
    this.fullRuns = new FullRuns({
      core: this.core,
      commands: this.commands,
      consents: this.consents,
      state: this.projectState,
      log,
      budgetMinutes: (project) => deps.fullRunBudget?.(project) ?? 3,
      busy: (project) => this.sliceRecords.list(project).some((record) => ['building', 'checking', 'reviewing', 'merging'].includes(record.state)),
      sliceState: (project, specPath) => this.sliceRecords.get(project, specPath)?.state,
    });
    this.slices = new SliceRuns({
      store: this.orchestration,
      sessions: this.sessions,
      orchestrator: this.orchestrator,
      agents: () => deps.agents?.() ?? [],
      log,
      keptCopy: (worktreeId) => this.worktrees?.get(worktreeId)?.state === 'ready',
      handOver: (worktreeId, runId) => this.worktrees?.handOver(worktreeId, runId),
      // (a project on the new core: the slice's life is the six-state pipeline; any other is built, checked and reviewed as before)
      pipeline: (caller, input) => (this.newCore.on(this.journal.getSession(caller)?.cwd) && input.runId && input.specPath ? this.pipeline.begin(caller, { runId: input.runId, title: input.title, spec: input.spec, builder: input.builder, reviewers: input.reviewers, lanes: input.lanes, specPath: input.specPath }) : this.reviewLoop.start(caller, input)),
      planOf: (cwd, specPath) => deps.slicePlan?.(cwd, specPath),
      // (no baseline, no builds: the new core's rule 4)
      held: (cwd, specPath) => this.newCore.holds(cwd, specPath),
      quietLead: (cwd) => this.newCore.on(cwd),
    });
    /** The project a session belongs to: the checkout its worktree came from, else its own folder. */
    const projectOf = (session: Session): string => (session.worktreeId ? this.worktrees?.get(session.worktreeId)?.repoRoot : undefined) ?? session.cwd ?? process.cwd();
    const maxDepth = deps.limits?.maxDepth ?? 2;
    this.tools = {
      orchestrator: this.orchestrator,
      session: (id) => this.journal.getSession(id),
      relay: () => this.relayActions,
      readOnly: (session) => {
        if (session.runner?.lookOnly) {
          return true;
        }
        const wanted = deps.settingsFor?.(session);
        return !session.runner?.mayChange && (this.newCore.looksOnly(session) || wanted?.access === 'read' || (wanted?.access === undefined && wanted?.readOnly === true));
      },
      // (the agent in charge, the team's default agent, in a chat of its own: the one given what changes how the
      // project runs and is built, its settings, and the owner's go; never a helper, nor an agent only asked to look)
      leads: (session) => session.dispatchId === null && !session.runner?.lookOnly && (deps.agents?.() ?? []).some((agent) => agent.name === session.agentName && agent.isDefault === true),
      knowledge: (session) => deps.knowledgeFor?.(session) ?? [],
      propose: (caller, input) => {
        const session = this.journal.getSession(caller);
        const proposal = this.orchestration.createProposal({ ...input, agent: session?.agentName ?? 'An agent', sessionId: session?.id ?? null });
        log.info('knowledge.proposed', { sessionId: caller, kind: input.kind });
        // Added to the project's knowledge at once, not asked about: the owner removes what they do not want from the
        // Knowledge screen. Only one that could not be written is kept as a suggestion to deal with there.
        if (deps.applyProposal) {
          void deps
            .applyProposal(proposal)
            .then((problem) => (problem ? log.warn('knowledge.proposal_not_added', { proposalId: proposal.id }) : void this.orchestration.resolveProposal(proposal.id, 'accepted')))
            .catch(() => log.warn('knowledge.proposal_not_added', { proposalId: proposal.id }));
        }
        return ok({ proposalId: proposal.id, next: 'Noted in the project\'s knowledge. Carry on with your task.' });
      },
      // (an agent's own chat, read back: what was said in it before it was started fresh)
      history: (caller, input) => (this.journal.getSession(caller) ? ok(chatHistory(this.journal.listItems(caller), input) as unknown as Record<string, unknown>) : refuse('not_found', 'this chat is no longer here')),
      recordDelivery: (sessionId, pack) => this.orchestration.recordKnowledgeDelivery({ sessionId, packName: pack.name, packHash: pack.hash, characters: pack.text.length }),
      procedures: {
        reviewLoop: (caller, input) => this.reviewLoop.start(caller, input),
        // An agent shows something for one check of its slice: kept as evidence, on the code as it is at that moment
        evidence: (caller, input) => {
          const runId = this.orchestrator.runOfWorker(caller);
          const record = runId ? this.sliceRecords.ofRun(runId) : undefined;
          if (!runId || !record) {
            return refuse('conflict', 'your task is not part of a roadmap slice, so it has no checks to record evidence for');
          }
          const items = this.acceptanceItems?.({ root: record.project, specPath: record.specPath })?.items ?? [];
          const item = items.find((candidate) => candidate.n === input.check);
          if (!item) {
            return refuse('not_found', items.length ? `the plan lists ${items.length} check${items.length === 1 ? '' : 's'}; there is no check ${input.check}` : 'the plan lists no checks');
          }
          const id = this.sliceRecords.shown(runId, { checkId: item.id ?? `c${item.n}`, result: input.result, text: input.what, files: (input.files ?? []).slice(0, 5), by: this.journal.getSession(caller)?.agentName ?? '' });
          // (which code it is on is worked out after the reply is on its way: taking stock of the files takes a moment)
          const run = this.orchestration.getRun(runId);
          const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
          if (id && worktree?.state === 'ready') {
            void this.changes
              .snapshot(worktree.path, { runId })
              .then((stamp) => stamp && this.sliceRecords.stampEvidence(id, stamp))
              .catch(() => undefined);
          }
          return ok({ next: 'Recorded. A check is ruled met from the review, on the code as it is then; carry on.' });
        },
        // A builder ticks a task of its slice's plan as it finishes it
        taskDone: (caller, input) => {
          const runId = this.orchestrator.runOfWorker(caller);
          const record = runId ? this.sliceRecords.ofRun(runId) : undefined;
          if (!runId || !record) {
            return refuse('conflict', 'your task is not part of a roadmap slice, so it has no plan to tick');
          }
          const tasks = deps.acceptance?.tasks?.({ root: record.project, specPath: record.specPath }) ?? [];
          if (input.task > tasks.length) {
            return refuse('not_found', tasks.length ? `the plan lists ${tasks.length} task${tasks.length === 1 ? '' : 's'}; there is no task ${input.task}` : 'the plan lists no tasks');
          }
          this.sliceRecords.taskDone(runId, input.task, this.journal.getSession(caller)?.agentName ?? '');
          return ok({ next: 'Ticked. Carry on.' });
        },
        // A quick question to another agent: it looks and answers, held to read only; the answer comes back as mail
        consult: (caller, input) => {
          const session = this.journal.getSession(caller);
          if (!session) {
            return refuse('not_found', `session ${caller} does not exist`);
          }
          // (an agent that was itself only asked a question answers it: it does not pass the question on, so questions cannot go round in circles)
          if (session.runner?.lookOnly) {
            return refuse('conflict', 'you were asked a question and can only answer it; say in your answer what you could not find out');
          }
          const allowed = this.orchestrator.mayGive(caller, input.agent);
          if (!allowed.ok) {
            return allowed;
          }
          // A short job of its own, so nothing it leaves behind (an unanswered question) gets in the way of the asker's real job
          const created = this.orchestrator.runCreate(caller, { objective: `A question for ${input.agent}` });
          if (!created.ok) {
            return created;
          }
          const run = this.orchestration.getRun(created.value.runId as string) as NonNullable<ReturnType<OrchestrationStore['getRun']>>;
          const started = this.orchestrator.startTask(run, {
            title: `Question from ${session.agentName}`,
            spec: [`${session.agentName} asks you a question. Look at whatever you need to answer it well. Do not change any file and do not start any work: only answer.`, input.question, 'Put your answer in the summary of your report (report_done).'].join('\n\n'),
            role: 'other',
            agent: input.agent,
            lookOnly: true,
            // (where the asker is working, with its files as they are now: not a fresh copy of the last commit)
            worktree: 'current',
          });
          if (!started.ok) {
            this.orchestration.setRunState(run.id, 'stopped');
            return started;
          }
          this.answerConsult(run.id, input.agent, started.value.ended);
          log.info('consult.started', { runId: run.id, taskId: started.value.taskId });
          return ok({ taskId: started.value.taskId, next: `${input.agent} is looking into it. The answer arrives as a message; carry on with what does not depend on it, or end your turn.` });
        },
        specSignoff: (caller, input) => {
          const session = this.journal.getSession(caller);
          const root = session ? projectOf(session) : undefined;
          const file = root ? recordPath(root, input.specPath) : undefined;
          // A spec is read from inside the project only
          if (!root || !file || !file.startsWith(root + nodePath.sep) || !fs.existsSync(file)) {
            return refuse('not_found', `there is no spec at ${input.specPath} in this project`);
          }
          const text = fs.readFileSync(file, 'utf8');
          return this.reviewLoop.startSignoff(caller, { ...input, specText: text, specStamp: `${text.length}c#${createHash('sha1').update(text).digest('hex').slice(0, 8)}` });
        },
        check: (caller, input) => {
          const run = this.orchestration.getRun(input.runId);
          if (!run || run.coordinatorSessionId !== caller) {
            return refuse('conflict', `run ${input.runId} is not a run of yours`);
          }
          const worktree = run.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
          const cwd = worktree?.state === 'ready' ? worktree.path : (this.journal.getSession(caller)?.cwd ?? process.cwd());
          this.checkAndTell(run, cwd, caller, worktree?.repoRoot);
          return ok({ runId: run.id, state: 'started', next: 'The check runs on its own. End your turn; the result arrives as a message.' });
        },
        roadmapStatus: (caller) => {
          const session = this.journal.getSession(caller);
          return session ? ok({ roadmap: roadmapOf(projectOf(session)) ?? 'This project has no roadmap.' }) : refuse('not_found', 'unknown session');
        },
        writeReport: (caller, input) => {
          const session = this.journal.getSession(caller);
          if (!session) {
            return refuse('not_found', 'unknown session');
          }
          const dir = nodePath.join(recordsRoot(projectOf(session)), 'reports');
          const name = `${new Date(clock.now()).toISOString().slice(0, 10)}-${input.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'report'}`;
          fs.mkdirSync(dir, { recursive: true });
          for (let n = 1; n < 100; n++) {
            const file = nodePath.join(dir, `${name}${n === 1 ? '' : `-${n}`}.md`);
            try {
              // Created, never replaced: an earlier report of the same name stays as it is
              fs.writeFileSync(file, `---\ntitle: ${JSON.stringify(input.title)}\ndate: ${new Date(clock.now()).toISOString().slice(0, 10)}\nkind: report\nauthor: ${JSON.stringify(session.agentName)}\n---\n\n${input.content}\n`, { flag: 'wx' });
              return ok({ path: file });
            } catch (error) {
              if ((error as { code?: string }).code !== 'EEXIST') {
                return refuse('conflict', 'the report could not be written');
              }
            }
          }
          return refuse('conflict', 'the report could not be written');
        },
        // A design to look at before a build (stage 2, owner's choice 2026-11-28): kept in Relay's records for the
        // project, never in the project, so asking for one changes nothing there
        saveDesign: (caller, input) => {
          const session = this.journal.getSession(caller);
          if (!session) {
            return refuse('not_found', 'unknown session');
          }
          const folder = input.feature.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'design';
          const dir = nodePath.join(recordsRoot(projectOf(session)), 'design', folder);
          try {
            fs.mkdirSync(dir, { recursive: true });
            const paths = input.files.map((file) => {
              const where = nodePath.join(dir, nodePath.basename(file.name));
              fs.writeFileSync(where, file.text);
              return where;
            });
            return ok({ paths, next: 'Give these paths in your report, so they can be shown to the user.' });
          } catch {
            return refuse('conflict', 'the design could not be saved');
          }
        },
      },
      // What a call that went through touched, kept with the caller's reply under way: one notice for each turn,
      // added to as the calls go through (the links under the reply, `linksOf` in src/shared/touched.ts)
      touched: (caller, touches) => {
        const turn = this.journal.runningTurn(caller);
        if (!turn) {
          return;
        }
        const itemId = `${TOUCHED_NOTICE}:${turn.id}`;
        const before = this.journal.getItem(caller, itemId);
        const kept = Array.isArray(before?.payload.touched) ? (before.payload.touched as Touch[]) : [];
        this.journal.streamItem({ sessionId: caller, itemId, turnId: turn.id, kind: 'notice', payload: { noticeKind: TOUCHED_NOTICE, touched: [...kept, ...touches] } });
      },
      newCore: (session) => this.newCore.on(projectOf(session)),
      buildsSlice: (session) => {
        // (on the new core nothing is built by hand: the pipeline gives every build and every check itself)
        if (this.newCore.on(projectOf(session))) {
          return false;
        }
        // (it, or a chat it works for, is in charge of a slice's job that is under way: not one that ended, nor one
        // a spec's sign-off made, which never builds)
        const jobs = this.orchestration.listRuns().filter((run) => run.specPath && run.state === 'active');
        for (let current: Session | undefined = session; current; current = current.parentSessionId ? this.journal.getSession(current.parentSessionId) : undefined) {
          if (jobs.some((run) => run.coordinatorSessionId === current?.id)) {
            return true;
          }
        }
        return false;
      },
      mayCoordinate: (session) => {
        let depth = 0;
        for (let current: Session | undefined = session; current?.parentSessionId; current = this.journal.getSession(current.parentSessionId)) {
          depth++;
        }
        return depth < maxDepth;
      },
    };
    this.toolServer = new ToolServer(
      {
        list: (caller) => describeTools(this.tools, caller),
        call: (caller, name, args) => callTool(this.tools, caller, name, args),
        hello: (caller, pid) => void (this.journal.getSession(caller) && this.processes.record(pid, caller)),
      },
      log,
    );

    const journal = this.journal;
    const orchestration = this.orchestration;
    const sessions = this.sessions;
    const changes = this.changes;
    /** The session's pending files, or a refusal when the session is unknown. */
    const pending = async (id: string) => {
      const session = journal.getSession(id);
      if (!session) {
        return undefined;
      }
      if (!session.cwd || !session.baseTree) {
        return { session, tracked: false, files: [] };
      }
      const now = await changes.snapshot(session.cwd, { sessionId: id });
      const differing = now ? await changes.diff(session.cwd, session.baseTree, now) : [];
      // Which of those files an agent in this chat (or helping in it, in this same folder) changed, and when
      const touched: { path: string; at: number }[] = [];
      for (const member of differing.length ? chatTree(this.core, id) : []) {
        if (journal.getSession(member)?.cwd !== session.cwd) {
          continue;
        }
        for (const item of journal.listItems(member)) {
          if (item.kind === 'edits' && Array.isArray(item.payload.files)) {
            touched.push(...(item.payload.files as { path: string }[]).map((file) => ({ path: file.path, at: item.createdAt })));
          }
        }
        // (a reply still under way: what has changed since it began counts as its own, as of now)
        const running = journal.listTurns(member).find((turn) => turn.state === 'running');
        if (running?.treeBefore && now) {
          touched.push(...(await changes.diff(session.cwd, running.treeBefore, now)).map((file) => ({ path: file.path, at: Number.MAX_SAFE_INTEGER })));
        }
      }
      return { session, tracked: true, files: ownChanges(differing, touched, (session.runner?.kept as Kept | undefined) ?? {}), now };
    };
    // Keeping and undoing in one chat happen one after another: two close together would each start
    // from the same baseline and the second would lose what the first kept
    const queues = new Map<string, Promise<unknown>>();
    const inTurn = <T,>(sessionId: string, work: () => Promise<T>): Promise<T> => {
      const next = (queues.get(sessionId) ?? Promise.resolve()).then(work, work);
      queues.set(
        sessionId,
        next.catch(() => undefined),
      );
      return next;
    };
    const startingSlices = new Set<string>();
    // What the user picked for a plain chat with an AI tool, when the tool offers it
    const picked = async (sessionId: string, wants: { model?: string; effort?: string }): Promise<void> => {
      for (const [category, wanted] of [['model', wants.model], ['effort', wants.effort]] as const) {
        const options = (journal.getSession(sessionId)?.runner?.options ?? []) as { id: string; category: string; current: string | null; values: { id: string; label: string }[] }[];
        const option = options.find((candidate) => candidate.category === category);
        const value = wanted && option?.values.find((candidate) => candidate.id === wanted || candidate.id.toLowerCase() === wanted.toLowerCase() || candidate.label.toLowerCase() === wanted.toLowerCase());
        if (option && value && option.current !== value.id) {
          await sessions.setOption(sessionId, option.id, value.id);
        }
      }
    };
    this.handlers = {
      'agents.list': () => deps.agents?.() ?? [],
      // (each says whether it holds anything to see: the chat list leaves out one that does not)
      'sessions.list': () => {
        const own = new Set(this.projectChats.all());
        const shown = journal.shownSessionIds();
        return journal.listSessions().map((session) => ({ ...session, shows: shown.has(session.id), ...(own.has(session.id) ? { project: true } : {}) }));
      },
      'project.chat': (params) => this.projectChats.ensure(params.cwd, params.agentName),
      'agent.chat': (params) => {
        const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
        // (one opened this way and never written in: the same one, so pressing twice leaves no empty chats behind)
        const unused = journal.listSessions().find((session) => session.agentName === params.agentName && session.cwd === params.cwd && session.runner?.direct === true && session.state === 'stopped' && !this.projectChats.is(session.id) && journal.listItems(session.id).every((item) => item.kind === 'notice'));
        if (unused) {
          return unused;
        }
        const made = sessions.openClosed({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd });
        journal.setRunnerInfo(made.id, { runner: { ...(journal.getSession(made.id)?.runner ?? {}), direct: true } }, true);
        return journal.getSession(made.id);
      },
      'session.transcript': (params) => {
        const session = journal.getSession(params.sessionId);
        if (!session) {
          return undefined;
        }
        // (an open chat asks only for what was written since its newest item; the totals tell it if it missed anything)
        const items = params.afterUpdatedAt === undefined ? journal.listItems(session.id, params.afterOrdinal) : journal.listItemsSince(session.id, params.afterUpdatedAt);
        // (what the chat shows whole: its pictures, read back from their files. Never a step's: a long chat is hundreds,
        // and a step's output is read whole only when it is unfolded, by `session.item`)
        return { session, turns: journal.listTurns(session.id), items: items.map((item) => journal.full(params.slim ? slimItem(item) : item, { steps: false })), draft: journal.getDraft(session.id), total: journal.itemTotals(session.id) };
      },
      'session.item': (params) => ((item) => item && journal.full(item))(journal.getItem(params.sessionId, params.itemId)),
      'session.open': async (params) => {
        const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
        const opened = await sessions.open({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd });
        if (!opened.ok) {
          return opened;
        }
        await picked(opened.value.id, params);
        return journal.getSession(opened.value.id) as Session;
      },
      // Server-mode file path validation across all 5 message/answer RPCs (prevents forged host file paths and loads canonical .meta.json)
      ...(() => {
        const attachmentsDir = nodePath.join(this.relayHome, 'attachments');
        const serverMode = () => process.env.RELAY_SERVER_MODE === '1';
        const isSafeRealPath = (candidate: string, rootDir: string): string | null => {
          try {
            const st = fs.lstatSync(candidate);
            if (!st.isFile()) {
              return null;
            }
            const realRoot = fs.realpathSync(rootDir);
            const realFile = fs.realpathSync(candidate);
            return realFile.startsWith(`${realRoot}${nodePath.sep}`) ? realFile : null;
          } catch {
            return null;
          }
        };
        const validateFiles = (
          files: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] | undefined,
        ): Outcome<{ path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] | undefined> => {
          if (!files?.length) {
            return ok(undefined);
          }
          const out: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[] = [];
          for (const file of files) {
            const underUploads = projectUploadsDir ? isSafeRealPath(file.path, projectUploadsDir) : null;
            if (underUploads) {
              const metaPath = nodePath.join(nodePath.dirname(underUploads), '.meta.json');
              try {
                const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { uploadId?: string; name?: string; size?: number; sha256?: string };
                if (typeof meta.uploadId === 'string' && typeof meta.name === 'string' && typeof meta.size === 'number' && typeof meta.sha256 === 'string') {
                  out.push({ uploadId: meta.uploadId, path: underUploads, name: meta.name, size: meta.size, sha256: meta.sha256 });
                  continue;
                }
              } catch {
                return refuse('conflict', `Uploaded file metadata is missing or invalid for ${file.name}.`);
              }
              return refuse('conflict', `Uploaded file metadata is invalid for ${file.name}.`);
            }
            if (serverMode()) {
              const underAttachments = isSafeRealPath(file.path, attachmentsDir);
              if (underAttachments) {
                out.push({ path: underAttachments, name: file.name });
                continue;
              }
              return refuse('conflict', `Attached file "${file.name}" must be uploaded through Relay.`);
            }
            out.push(file);
          }
          return ok(out);
        };
        const validateAnswer = <T extends Record<string, unknown>>(answer: T): Outcome<T> => {
          const files = 'files' in answer ? (answer.files as Parameters<typeof validateFiles>[0]) : undefined;
          if (!files?.length) {
            return ok(answer);
          }
          const checked = validateFiles(files);
          if (!checked.ok) {
            return checked;
          }
          return ok({ ...answer, files: checked.value });
        };
        return {
          // A new chat with its first message: the chat and the message are written and this answers; its agent is
          // started behind it and the message goes when it is live (what the owner picked for it is set first)
          'session.start': (params: RuntimeParams<'session.start'>) => {
            const checked = validateFiles(params.files);
            if (!checked.ok) {
              return checked;
            }
            const agent = deps.agents?.().find((candidate) => candidate.name === params.agentName);
            return sessions.openWith({ agentName: params.agentName, runnerKind: agent?.runnerKind ?? 'generic', cwd: params.cwd }, { source: 'user', text: params.text, images: params.images, files: checked.value }, (sessionId) => picked(sessionId, params));
          },
          // A chat whose agent was closed (marked done, or idle for a while) starts it again for a message: the
          // message is in the chat at once, and is sent when its agent is live (`sendWhenLive`)
          'session.send': (params: RuntimeParams<'session.send'>) => {
            const checked = validateFiles(params.files);
            if (!checked.ok) {
              return checked;
            }
            return sessions.sendWhenLive(params.sessionId, { source: 'user', text: params.text, images: params.images, files: checked.value });
          },
          'session.interrupt': (params: RuntimeParams<'session.interrupt'>) => {
            const checked = validateFiles(params.files);
            if (!checked.ok) {
              return checked;
            }
            const dispatch = this.orchestrator.currentDispatch(params.sessionId);
            return sessions.interrupt(params.sessionId, { text: params.text, images: params.images, files: checked.value, onTask: !!dispatch && (dispatch.state === 'ready' || dispatch.state === 'starting') });
          },
          'session.stop': async (params: RuntimeParams<'session.stop'>) => {
            const stopped = await sessions.stop(params.sessionId);
            return stopped.ok ? { stopped: stopped.value !== undefined } : stopped;
          },
          'session.takeBack': (params: RuntimeParams<'session.takeBack'>) => {
            const text = journal.dropQueued(params.sessionId, params.turnId);
            return text === undefined ? refuse('conflict', 'It has been sent already.') : { text };
          },
          'session.continue': (params: RuntimeParams<'session.continue'>) => {
            const waiting = sessions.continueQueue(params.sessionId);
            return waiting.ok ? { waiting: waiting.value } : waiting;
          },
          'session.answer': (params: RuntimeParams<'session.answer'>) => {
            const checked = validateAnswer(params.answer);
            if (!checked.ok) {
              return checked;
            }
            return sessions.answer(params.sessionId, params.questionId, checked.value);
          },
          'session.answers': (params: RuntimeParams<'session.answers'>) => {
            const normalized: typeof params.answers = [];
            for (const entry of params.answers) {
              if ('skip' in entry.answer || 'cancel' in entry.answer) {
                normalized.push(entry);
                continue;
              }
              const checked = validateAnswer(entry.answer);
              if (!checked.ok) {
                return checked;
              }
              normalized.push({ questionId: entry.questionId, answer: checked.value });
            }
            return sessions.answerAll(params.sessionId, normalized);
          },
        };
      })(),
      'needs.dismiss': (params) => this.dismissNeed(params, 'owner'),
      'session.fresh': (params) => sessions.startFresh(params.sessionId),
      'session.setOption': async (params) => {
        const set = await sessions.setOption(params.sessionId, params.optionId, params.value);
        return set.ok ? journal.getSession(params.sessionId) : set;
      },
      'session.move': (params) => sessions.moveChat(params.sessionId, params.runner, params.model),
      'runners.probe': async (params) => {
        // (a quiet start: no AI tool is started to be asked what it offers)
        if (this.quietStart) {
          return { read: false };
        }
        if (params.launch) {
          this.trials.set(params.name, params.launch);
        }
        const opened = await sessions.open({ agentName: params.name, runnerKind: params.runnerKind, cwd: params.cwd, internal: true }).finally(() => this.trials.delete(params.name));
        const id = opened.ok ? opened.value.id : journal.listInternalSessions().filter((session) => session.agentName === params.name).at(-1)?.id;
        if (opened.ok) {
          await sessions.close(opened.value.id);
        }
        // One reading per tool is kept: the newest that worked. A reading that failed leaves the last good one in place.
        for (const earlier of journal.listInternalSessions().filter((session) => session.agentName === params.name && !sessions.isLive(session.id))) {
          if (opened.ok ? earlier.id !== id : earlier.state === 'failed') {
            deleteChat(this.core, earlier.id);
          }
        }
        log.info('runner.probed', { runner: params.runnerKind, read: opened.ok });
        const options = opened.ok ? journal.getSession(opened.value.id)?.runner?.options : undefined;
        if (Array.isArray(options)) {
          this.shareReading({ kind: 'offered', name: params.name, options, at: this.now() });
        }
        return { read: opened.ok };
      },
      'session.delete': async (params) => {
        // (a chat already deleted whose row is kept for the jobs it was in charge of is not there to delete)
        const ids = journal.getSession(params.sessionId) && !journal.isInternal(params.sessionId) ? chatTree(this.core, params.sessionId) : [];
        if (!ids.length) {
          return undefined;
        }
        if (this.projectChats.is(params.sessionId)) {
          return refuse('conflict', KEPT_CHAT);
        }
        const tree = ids.map((id) => journal.getSession(id) as Session);
        const busy = tree.find((session) => session.state === 'working' || session.state === 'starting');
        if (busy) {
          return refuse('conflict', `${busy.agentName} is still working in this chat. Stop it first.`);
        }
        for (const session of tree) {
          if (sessions.isLive(session.id)) {
            await sessions.close(session.id);
          }
          // (the snapshot kept for "what did this chat change" goes with it)
          if (session.cwd && session.baseTree) {
            await this.changes.unpin(session.cwd, `sessions/${session.id}`).catch(() => undefined);
          }
        }
        const removed = deleteChat(this.core, params.sessionId);
        log.info('session.deleted', { sessionId: params.sessionId, sessions: removed.sessions, runs: removed.runs });
        return { sessions: ids };
      },
      'knowledge.upkeep': async (params) => {
        if (this.quietStart) {
          return refuse('conflict', 'Relay was started to start no AI tool by itself (RELAY_NO_PROBE)');
        }
        if (this.othersStore) {
          return refuse('conflict', 'this project\'s store was made by another Relay: its knowledge is that Relay\'s to build');
        }
        const session = await this.upkeep.startAlone(params.task as UpkeepTask, params.cwd);
        return session ? { sessionId: session.id } : refuse('conflict', 'the agent for this knowledge task could not be started');
      },
      'proposals.list': () => orchestration.listProposals(),
      'proposals.resolve': async (params) => {
        const proposal = orchestration.listProposals().find((candidate) => candidate.id === params.id);
        if (!proposal) {
          return { problem: 'That suggestion has already been dealt with.' };
        }
        // Accepted: written to the knowledge files first, and only marked accepted when that worked
        const problem = !params.accept ? null : deps.applyProposal ? await deps.applyProposal(proposal) : 'Relay does not know where this project keeps its knowledge.';
        if (problem) {
          return { problem };
        }
        orchestration.resolveProposal(proposal.id, params.accept ? 'accepted' : 'rejected');
        return { problem: null };
      },
      'session.setDone': (params) => {
        const session = journal.getSession(params.sessionId);
        if (!session || session.parentSessionId) {
          return session ? refuse('conflict', 'only a chat you started yourself can be marked done; a helper goes with the chat it helped in') : undefined;
        }
        if (this.projectChats.is(session.id)) {
          return refuse('conflict', KEPT_CHAT);
        }
        if (params.done) {
          const busy = chatTree(this.core, session.id).map((id) => journal.getSession(id)).find((member) => member?.state === 'working' || member?.state === 'starting');
          if (busy) {
            return refuse('conflict', `${busy.agentName} is still working in this chat. Wait for it, or stop it first.`);
          }
        }
        const marked = journal.setDone(session.id, params.done ? this.core.clock.now() : null);
        if (marked.ok && params.done) {
          this.closeFinishedJobs(session.id);
          // Nothing is left for its agents to do: they are closed now rather than after sitting idle, and a
          // message to the chat starts its agent again
          for (const id of chatTree(this.core, session.id)) {
            if (sessions.isLive(id) && journal.getSession(id)?.state === 'idle') {
              void sessions.close(id).then(() => sessions.markRetired([id]));
            }
          }
        }
        return marked;
      },
      'session.setTitle': (params) => {
        const session = journal.getSession(params.sessionId);
        if (session && this.projectChats.is(session.id)) {
          return refuse('conflict', KEPT_CHAT);
        }
        // (an empty title goes back to what was first asked)
        return session ? journal.setRunnerInfo(session.id, { runner: { ...(session.runner ?? {}), title: params.title.trim().slice(0, 80) } }) : undefined;
      },
      // (a chat that stopped with a problem or was cut off has no agent to close: closing it leaves it as it is, so it
      // is no longer asked about)
      'session.close': async (params) => {
        const closed = await sessions.close(params.sessionId);
        if (closed.ok && this.settleChat(params.sessionId, DISMISS.closed)) {
          return ok(journal.getSession(params.sessionId) as Session);
        }
        return closed;
      },
      'session.resume': (params) => sessions.resume(params.sessionId),
      'session.signIn': (params) => sessions.signIn(params.sessionId, params.methodId),
      'session.setDraft': (params) => {
        if (!journal.getSession(params.sessionId)) {
          return undefined;
        }
        journal.setDraft(params.sessionId, params.text);
        return {};
      },
      'session.changes': async (params) => {
        const found = await pending(params.sessionId);
        return found && { tracked: found.tracked, files: found.files };
      },
      'session.keep': (params) =>
        inTurn(params.sessionId, async () => {
        const found = await pending(params.sessionId);
        if (!found) {
          return undefined;
        }
        const { session } = found;
        if (!session.cwd || !session.baseTree || !found.now) {
          return refuse('conflict', 'this session\'s folder is not tracked by git');
        }
        const base = params.path === undefined ? found.now : await changes.keepFile(session.cwd, session.baseTree, params.path);
        if (!base) {
          return refuse('conflict', 'that file is not inside the session\'s folder');
        }
        journal.setBaseTree(session.id, base);
        // When it was kept is remembered, so a later change by someone else is not taken for this chat's
        const kept = (session.runner?.kept as Kept | undefined) ?? {};
        const at = this.core.clock.now();
        const inside = params.path === undefined ? undefined : (relativeInside(session.cwd, params.path) ?? params.path);
        journal.setRunnerInfo(session.id, { runner: { ...(journal.getSession(session.id)?.runner ?? {}), kept: inside === undefined ? { all: at } : { ...kept, files: { ...(kept.files ?? {}), [inside]: at } } } });
        await changes.pin(session.cwd, `sessions/${session.id}`, base);
        return { files: (await pending(session.id))?.files ?? [] };
        }),
      'session.undo': (params) =>
        inTurn(params.sessionId, async () => {
        const found = await pending(params.sessionId);
        if (!found) {
          return undefined;
        }
        const { session } = found;
        if (!session.cwd || !session.baseTree) {
          return refuse('conflict', 'this session\'s folder is not tracked by git');
        }
        // Only a file that is pending can be undone: never a path outside the folder, never an unchanged file
        const inside = relativeInside(session.cwd, params.path);
        if (!inside || !found.files.some((file) => file.path === inside)) {
          return refuse('conflict', 'that file has no pending change in this session');
        }
        await changes.restoreFile(session.cwd, session.baseTree, inside);
        // (marked on the chat, as a keep is, so every screen that lists its changes reads them again)
        journal.setRunnerInfo(session.id, { runner: { ...(journal.getSession(session.id)?.runner ?? {}), undoneAt: this.core.clock.now() } });
        return { files: (await pending(session.id))?.files ?? [] };
        }),
      'session.fileAtBase': async (params) => {
        const session = journal.getSession(params.sessionId);
        if (!session) {
          return undefined;
        }
        const text = session.cwd && session.baseTree ? await changes.fileAt(session.cwd, session.baseTree, params.path) : undefined;
        return { text: text ?? null };
      },
      'session.workers': (params) => {
        if (!journal.getSession(params.sessionId)) {
          return undefined;
        }
        return orchestration
          .listRuns()
          .filter((run) => run.coordinatorSessionId === params.sessionId)
          .flatMap((run) =>
            orchestration.listRunDispatches(run.id).map((dispatch) => {
              const task = orchestration.getTask(dispatch.taskId);
              const worker = dispatch.sessionId ? journal.getSession(dispatch.sessionId) : undefined;
              const summary = worker ? journal.lastOfKind(worker.id, 'summary') : undefined;
              const report = typeof task?.result?.summary === 'string' && task.result.dispatchId === dispatch.id ? task.result.summary : undefined;
              return {
                dispatchId: dispatch.id,
                taskId: dispatch.taskId,
                runId: run.id,
                title: task?.title ?? '',
                agent: dispatch.agentName,
                sessionId: dispatch.sessionId,
                dispatchState: dispatch.state,
                taskState: task?.state ?? 'pending',
                sessionState: worker?.state ?? null,
                lastResult: typeof summary?.payload.text === 'string' ? summary.payload.text : (report ?? null),
              };
            }),
          );
      },
      'run.stop': (params) => this.orchestrator.stopRun(params.runId),
      'run.measures': (params) => (orchestration.getRun(params.runId) ? buildMeasures(this.core, params.runId) : undefined),
      'dashboard.get': () => {
        // Usage of a tool that is no longer set up is not shown: its last figures stay in the store, unseen
        const kinds = deps.agents ? new Set(deps.agents().map((agent) => agent.runnerKind)) : undefined;
        // (a usage limit that has stopped work is one thing for the owner, not a chat "with a problem" each)
        const limits = this.limitStops();
        return { ...buildDashboard(journal, orchestration, this.usage.list().filter((row) => !kinds || kinds.has(row.runnerKind)), { recent: 12, doneAfterMs: deps.chatsDoneAfterMs?.(), now: this.core.clock.now(), limited: new Set(limits.flatMap((limit) => limit.sessions)) }), projectChats: this.projectChats.all(), limits };
      },
      'session.work': (params) => {
        // (a helper's own tree is found from its top-level chat down; only that chat and its helpers are read)
        let top = journal.getSession(params.sessionId);
        for (let depth = 0; top?.parentSessionId && depth < 12; depth++) {
          top = journal.getSession(top.parentSessionId);
        }
        if (!top) {
          return undefined;
        }
        // (read with the same limits as the Dashboard: a chat's own page and the lists can never differ on whether it is done)
        const all = buildDashboard(journal, orchestration, [], { recent: Number.MAX_SAFE_INTEGER, only: new Set(chatTree(this.core, top.id)), doneAfterMs: deps.chatsDoneAfterMs?.(), now: this.core.clock.now() });
        const works = [...all.now, ...all.yourTurn, ...all.recent];
        const own = works.find((work) => work.sessionId === params.sessionId);
        if (own) {
          return own;
        }
        const find = (node: WorkNode): WorkNode | undefined => (node.sessionId === params.sessionId ? node : node.children.map(find).find(Boolean));
        for (const work of works) {
          const node = find(work.root);
          if (node) {
            return { ...work, sessionId: node.sessionId, title: node.headline ?? work.title, root: node, loops: orchestration.listRuns().filter((run) => run.coordinatorSessionId === node.sessionId).flatMap((run) => orchestration.listLoops(run.id).map((loop) => loopStory(loop, orchestration, orchestration.listTasks(run.id)))) };
          }
        }
        return undefined;
      },
      'gate.resolve': (params) => {
        const resolved = this.orchestrator.gateResolve('user', params);
        return resolved.ok ? { gateId: params.gateId, state: 'resolved' } : resolved;
      },
      'slice.start': async (params) => {
        // One build of a slice at a time, whichever door it is started from (the Plan tab, the command, an agent)
        const spec = params.specPath.replace(/\\/g, '/');
        if (startingSlices.has(spec) || this.activeSpecs().some((entry) => entry.specPath.replace(/\\/g, '/') === spec)) {
          return refuse('conflict', 'this slice is already being built');
        }
        startingSlices.add(spec);
        try {
          const started = await this.slices.start(params);
          return started.ok ? { sessionId: started.value.session.id, runId: started.value.runId } : started;
        } finally {
          startingSlices.delete(spec);
        }
      },
      'tests.standing': (params) => this.fullRuns.standing(params.project),
      'slices.list': (params) => this.sliceRecords.list(params.project).map((record) => this.sliceRecords.view(record)),
      'slice.history': (params) => this.sliceRecords.history(params.project, params.specPath),
      'slice.evidence': (params) => ({ evidence: this.sliceRecords.evidence(params.project, params.specPath), revisions: this.sliceRecords.revisions(params.project, params.specPath) }),
      'slice.checks': (params) => this.sliceRecords.checks(params.project, params.specPath),
      'slice.tasksDone': (params) => this.sliceRecords.tasksDone(params.project, params.specPath),
      'slice.knowledge': (params) => {
        const specPath = params.specPath.replace(/\\/g, '/');
        // (every build of the slice in this project, oldest first: a build's project is its chat's folder, as its record has it)
        const runs = this.orchestration
          .listRuns()
          .filter((run) => run.specPath?.replace(/\\/g, '/') === specPath && this.journal.getSession(run.coordinatorSessionId)?.cwd === params.project)
          .sort((a, b) => a.createdAt - b.createdAt);
        return sliceKnowledge(this.core, runs, this.sliceRecords.get(params.project, specPath)?.runId ?? null);
      },
      'slice.retry': (params) => {
        // (the owner's Retry of a slice held by a late check: merged as it is)
        const held = this.sliceRecords.get(params.project, params.specPath)?.runId;
        if (held && this.heldBy(held)) {
          this.mergeAnyway.add(held);
        }
        // (the new core: tried again from where it is held, by its pipeline; nothing is built again by whoever asked)
        const record = this.sliceRecords.get(params.project, params.specPath);
        if (record && this.pipeline.owns(record.id)) {
          // (its pull request was closed without being merged: built again from its plan, on a new job, which puts up a new one)
          if (record.state === 'failed' && held && this.pullRequests.of(held)?.state === 'closed') {
            this.orchestration.setRunState(held, 'failed');
            return { did: 'build' as const };
          }
          return { did: this.pipeline.retry(record.id) ? ('merge' as const) : null };
        }
        const did = this.sliceRecords.retry(params.project, params.specPath) ?? null;
        // (built again: its last job, failed and left open by its agent in charge, is closed as failed first, as
        // that agent would have, so the new build is not taken for the old one still under way)
        const last = did === 'build' && held ? this.orchestration.getRun(held) : undefined;
        if (last?.state === 'active' && !this.activity.busy(last.id) && this.orchestration.setRunState(last.id, 'failed').ok) {
          this.core.log.info('run.closed_for_retry', { runId: last.id });
        }
        return { did };
      },
      'milestones.list': (params) =>
        this.milestones.list(params.project).map((record) => ({
          key: record.key,
          title: record.title,
          branch: record.branch,
          baseBranch: record.baseBranch,
          state: record.state,
          reason: record.reason,
          failure: this.milestones.failureOf(record),
          mergeCommit: record.mergeCommit,
          mergedAt: record.mergedAt,
          path: (record.worktreeId && this.worktrees?.get(record.worktreeId)?.path) || null,
        })),
      'failure.settle': async (params) => {
        if (params.action === 'switch') {
          return { problem: params.key ? await this.milestones.switchBack(params.project, params.key) : 'Only a milestone waits on a branch.' };
        }
        // (allowed for the project, as if the owner had answered "always" on the card; then tried again by itself)
        if (!this.checks.allow(params.project)) {
          return { problem: 'This project has no tests set for Relay to run.' };
        }
        // (a slice is tried again by whoever asked, as its Retry is: built again, or merged again)
        if (params.key) {
          await this.milestones.retry(params.project, params.key);
        }
        return { problem: null };
      },
      'milestone.retry': async (params) => ({ retried: await this.milestones.retry(params.project, params.key) }),
      // (the owner stops a build: its agents are stopped, and it is recorded as stopped with its work kept, not failed)
      'slice.stop': async (params) => {
        const record = this.sliceRecords.get(params.project, params.specPath);
        const core = record && this.pipeline.owns(record.id) ? this.pipeline.stop_(record.id) : undefined;
        const stopping = core ?? this.sliceRecords.stopBuild(params.project, params.specPath);
        if ('problem' in stopping) {
          return { problem: stopping.problem };
        }
        const stopped = await this.orchestrator.stopRun(stopping.runId);
        this.sliceRecords.sync();
        // (what its agents left running in its copy's own containers is stopped with them)
        for (const worktree of this.worktrees?.list().filter((one) => one.runId === stopping.runId && one.state !== 'removed') ?? []) {
          await this.newCore.containersDown(worktree.path).catch(() => undefined);
        }
        return { problem: stopped.ok ? null : (stopped.detail ?? 'Its build could not be stopped.') };
      },
      // (its builder did not build it, on purpose: the owner's "Put it back to Planned", or an agent's slice_mark not_done)
      'slice.putBack': async (params) => {
        const record = this.sliceRecords.get(params.project, params.specPath);
        if (!record || !this.pipeline.owns(record.id)) {
          return { problem: record ? 'It was built before Relay\'s new pipeline, so it cannot be put back to Planned. Build it again, or delete it.' : 'It is not being built: it is Planned already.' };
        }
        const problem = await this.pipeline.putBack(record.id, params.by);
        return { problem: problem && `${problem.charAt(0).toUpperCase()}${problem.slice(1)}.` };
      },
      'project.commitFirst': async (params) => {
        const problem = await this.milestones.commitFirst(params.project, params.message);
        if (!problem) {
          // (a slice held because the owner's changes were in the way goes in now, as a milestone did: stage 2, where
          // slices go straight into the project)
          for (const record of this.sliceRecords.list(params.project).filter((candidate) => candidate.state === 'failed' && candidate.runId && this.orchestration.landingOf(candidate.runId)?.state === 'in_the_way')) {
            this.sliceRecords.retry(params.project, record.specPath);
          }
        }
        return { problem };
      },
      // (looked at as it is asked: one started outside Relay is running too, `ProductRuns.standing`)
      'product.get': (params) => this.product.seen(params.project),
      'product.start': (params) => this.product.start(params.project, params.target),
      'product.stop': (params) => this.product.stop(params.project),
      'product.log': (params) => ({ log: this.product.logOf(params.project) }),
      'product.services': (params) => this.product.services(params.project),
      'product.serviceLog': async (params) => ({ log: await this.product.serviceLog(params.project, params.name) }),
      'product.saveRecipe': (params) => this.product.saveRecipe(params.project, params.recipe),
      'product.startNew': (params) => this.product.startNew(params.project),
      'product.restartService': async (params) => ({ problem: await this.product.restartService(params.project, params.name) }),
      'product.refresh': (params) => this.refresh.now(params.project, params.paths),
      'product.backup': async (params) => ({ problem: (await this.product.backup(params.project, 'Backed up when you asked')) ?? (this.product.backsUp(params.project) ? null : 'Relay does not know where this project keeps its data yet.') }),
      'product.restore': async (params) => ({ problem: await this.product.restore(params.project, params.id) }),
      'knowledge.list': (params) => {
        const session = params.sessionId ? journal.getSession(params.sessionId) : journal.listSessions().at(-1);
        return session ? (deps.knowledgeFor?.(session) ?? []).map((pack) => ({ name: pack.name, summary: pack.summary, hash: pack.hash, characters: pack.text.length })) : [];
      },
      'worktrees.list': () => this.worktrees?.list() ?? [],
      'worktree.changes': async (params) => {
        const files = await this.worktrees?.diff(params.worktreeId);
        return files?.ok ? { files: files.value } : (files ?? undefined);
      },
      'run.land': (params) => this.land(params.runId, { setAside: params.setAside }),
      'git.view': (params) => this.git.view(params.cwd),
      'git.graph': (params) => this.git.graph(params.cwd, 150),
      'git.commit': async (params) => (await this.git.commit(params.cwd, params.hash)) ?? undefined,
      'git.preview': async (params) => {
        const root = await this.git.repoOf(params.cwd);
        return root ? this.git.previews(root) : [];
      },
      // (a slice's changes: as merged once it is in, else in its copy as they are now)
      'slice.changes': async (params) => {
        const record = this.sliceRecords.get(params.project, params.specPath);
        if (!record) {
          return null;
        }
        const merged = async () => (record.mergeCommit ? this.git.merged(params.project, record.mergeCommit) : null);
        const run = record.runId ? this.orchestration.getRun(record.runId) : undefined;
        const found = record.state === 'done' ? await merged() : ((run?.worktreeId ? await this.worktrees?.changes(run.worktreeId) : undefined) ?? (await merged()));
        // (each file headed by who changed it and why, from the record of the work, where it has one: C.3)
        const said = record.runId ? this.fileChanges.reasons(record.runId) : new Map();
        return found && said.size ? { ...found, files: found.files.map((file) => ((one) => (one ? { ...file, who: one.who, why: one.why } : file))(said.get(file.path))) } : found;
      },
      'slice.activity': (params) => this.coreActivity(params.project, params.specPath, params.plan) ?? activityOf({ store: this.orchestration, journal: this.journal, sliceRecords: this.sliceRecords, fileChanges: this.fileChanges }, params.project, params.specPath, params.plan),
      // (its timeline: the same Activity, grouped by its steps, `stepsOf`; a slice of the new core's with its times and goes)
      'slice.steps': (params) => {
        const record = this.sliceRecords.get(params.project, params.specPath);
        const core = this.coreActivity(params.project, params.specPath, params.plan);
        return core && record ? stepsOf(core, { events: this.pipeline.log.of(record.id), now: this.now(), checks: params.plan?.checks }) : stepsOf(activityOf({ store: this.orchestration, journal: this.journal, sliceRecords: this.sliceRecords, fileChanges: this.fileChanges }, params.project, params.specPath, params.plan));
      },
      'file.history': (params) => fileHistory({ fileChanges: this.fileChanges, store: this.orchestration, specOf: (sliceId) => this.sliceRecords.specOf(sliceId) }, params.project, params.path),
      'git.job': async (params) => {
        const run = this.orchestration.getRun(params.runId);
        const described = run?.worktreeId ? await this.worktrees?.describe(run.worktreeId) : undefined;
        if (!described) {
          return null;
        }
        const last = this.orchestration.listChecks(params.runId).filter((check) => check.state === 'passed' || check.state === 'failed').at(-1);
        return { ...described, tested: last ? { command: last.command, at: last.endedAt ?? last.startedAt, passed: last.state === 'passed', stamp: last.treeStamp } : null, actions: this.git.forRun(params.runId) };
      },
      'git.drop': async (params) => {
        const root = await this.git.repoOf(params.cwd);
        return { problem: root ? await this.git.drop(root, params.stash) : 'This folder is not in git.' };
      },
      'git.patch': async (params) => {
        const root = await this.git.repoOf(params.cwd);
        return { patch: (root && (await this.git.stashPatch(root, params.stash))) || null };
      },
      'worktree.remove': async (params) => (await this.worktrees?.remove(params.worktreeId, { discard: params.discard })) ?? undefined,
      'usage.get': () => ({ limits: this.usage.list() }),
      'release.recipe': async (params) => ({ saved: this.releases.recipe(params.project) ?? null, suggestion: (await this.releases.suggest(params.project)) ?? null }),
      'release.saveRecipe': async (params) => ({ proved: await this.releases.saveRecipe(params.project, params.recipe as ReleaseRecipe, params.from) }),
      'release.go': async (params) => ({ problem: await this.releases.release(params.project, params.milestone) }),
      'release.notYet': (params) => ({ done: this.releases.notYet(params.project, params.milestone) }),
      'pullRequests.cannot': async (params) => ({ problem: await this.pullRequests.cannot(params.project) }),
      'pullRequests.check': async () => (await this.pullRequests.check(), {}),
      'usage.carryOn': async (params) => ({ carriedOn: await this.carryOnAfterLimit(params.runnerKind) }),
      'usage.refresh': async (params) => {
        const kinds = this.quietStart ? [] : params.runnerKind ? [params.runnerKind] : this.runnerKinds();
        await Promise.all(kinds.map((kind) => this.usage.refresh(kind, { force: true })));
        return { limits: this.usage.list() };
      },
      'answers.list': () => this.consents.list(),
      'answers.remove': (params) => {
        this.consents.remove(params.key);
        return {};
      },
      'runs.list': () => orchestration.listRuns(),
      'job.view': (params) => buildJobView(journal, orchestration, params.runId),
      'run.get': (params) => {
        const run = orchestration.getRun(params.runId);
        return (
          run && {
            run,
            tasks: orchestration.listTasks(run.id),
            dispatches: orchestration.listRunDispatches(run.id),
            gates: orchestration.listRunGates(run.id),
            checks: orchestration.listChecks(run.id),
            reviews: orchestration.listReviews(run.id),
            loops: orchestration.listLoops(run.id),
            worktree: (run.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined) ?? null,
          }
        );
      },
      'inbox.list': (params) => orchestration.inbox(params.to, { unreadOnly: params.unreadOnly, afterSequence: params.afterSequence }),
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
      await this.liftQuiet();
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
  private readonly streamListeners = new Set<(delta: StreamDelta) => void>();

  /** A chat's agent is about to start an installed app (`SessionManager.headsUp`): what the window says as a toast. */
  onHeadsUp(listener: (input: { sessionId: string; app: string; text: string }) => void): () => void {
    this.headsUpListeners.add(listener);
    return () => this.headsUpListeners.delete(listener);
  }
  private readonly headsUpListeners = new Set<(input: { sessionId: string; app: string; text: string }) => void>();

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


  /**
   * When a consulted agent answers (or cannot), the one who asked is told, and the question's own
   * short job is closed. The job is the asker's own, so the answer reaches it even when this was
   * set up again after a restart.
   */
  private answerConsult(runId: string, agent: string, ended: Promise<TaskEvent>): void {
    void ended.then((event) => {
      const current = this.orchestration.getRun(runId);
      if (!current || current.state !== 'active') {
        return;
      }
      this.orchestrator.notifyCoordinator(current, current.coordinatorSessionId, { subject: `${agent} answered your question`, body: event.kind === 'reported' ? event.summary : `${agent} did not answer (${event.reason.replace(/_/g, ' ')}).`, payload: { consult: true } });
      this.orchestration.setRunState(runId, event.kind === 'reported' ? 'completed' : 'stopped');
    });
  }

  /** After a restart: questions that were still being answered are watched again, so their answers still arrive and their jobs close. */
  private rewatchConsults(): void {
    for (const run of this.orchestration.listRuns().filter((candidate) => candidate.state === 'active' && candidate.objective.startsWith('A question for '))) {
      const task = this.orchestration.listTasks(run.id).find((candidate) => candidate.title.startsWith('Question from '));
      const dispatch = task ? this.orchestration.listDispatches(task.id).at(-1) : undefined;
      if (!task || !dispatch) {
        this.orchestration.setRunState(run.id, 'stopped');
        continue;
      }
      if (task.state === 'completed') {
        // (answered while nothing watched: the answer already went to the asker as mail)
        this.orchestration.setRunState(run.id, 'completed');
        continue;
      }
      this.answerConsult(run.id, dispatch.agentName, task.state === 'failed' ? Promise.resolve({ kind: 'ended', reason: String(task.result?.reason ?? 'failed') }) : this.orchestrator.observe(task.id));
    }
  }

  /** Jobs are added to a project one at a time: each is combined with what the one before it added. The merge lock. */
  private landing: Promise<unknown> = Promise.resolve();
  /** The jobs waiting to be added or being added now, each with its one go at it. */
  private readonly landingNow = new Map<string, Promise<LandResult>>();
  /** The merge queue, in order: the one being merged first, then those waiting their turn (a job's id, or a milestone's merge). */
  private readonly mergeQueue: { id: string; name: string | null }[] = [];
  private milestoneMerges = 0;

  /**
   * Adds a finished job's work to the project it came from (see `run.land`). Several jobs may finish
   * close together; they are taken in turn, so each is tested together with what was added before it.
   */
  async land(runId: string, options: { setAside?: boolean } = {}): Promise<LandResult> {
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
      return this.inTurn({ id: runId, name: this.sliceName(runId) ?? null }, () => this.landTurn(runId, options));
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
  private inTurn<T>(entry: { id: string; name: string | null }, work: () => Promise<T>): Promise<T> {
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
      await this.sliceSubject(run, worktree, title);
    }
  }

  /** A job's slice as every list names it ("M2 11"; "Side 08"): its milestone's tag and its number. Undefined for a job that is no slice's. */
  private sliceName(runId: string): string | undefined {
    const record = this.sliceRecords.ofRun(runId);
    const parts = /(?:^|\/)milestones\/([^/]+)\/(\d{1,3})[^/]*$/.exec(record?.specPath ?? '');
    if (!record || !parts) {
      return this.pipeline.titleOf(runId)?.slice(0, 60);
    }
    const tag = this.milestoneTags.of(record.project, [parts[1]]).get(parts[1]) ?? parts[1];
    return `${tag} ${parts[2].padStart(2, '0')}`;
  }

  /** One job's go at being added, in its turn (under the merge lock). */
  private async landTurn(runId: string, options: { setAside?: boolean }): Promise<LandResult> {
    // A check asked for after the reviewers approved (an audit of Lead's own) that says changes are needed holds
    // the merge: nothing is merged over a finding. The owner's Retry merges it as it is
    const held = this.mergeAnyway.delete(runId) ? undefined : this.heldBy(runId);
    if (held) {
      const result = { state: 'blocked' as const, files: [], text: held };
      this.orchestration.setLanding(runId, result);
      return result;
    }
    this.orchestrator.landing.add(runId);
    this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
    // (where it lands, read before its copy goes with the merge: the running product there is refreshed after it)
    const landingRun = this.orchestration.getRun(runId);
    const into = (landingRun?.worktreeId ? this.worktrees?.get(landingRun.worktreeId)?.repoRoot : undefined) ?? this.sliceRecords.ofRun(runId)?.project;
    try {
      const result = await this.landNow(runId, options);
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

  /** Slices the owner said to merge as they are, over a check that asked for changes. */
  private readonly mergeAnyway = new Set<string>();

  /**
   * Why a slice's approved work is not merged yet: a check or review of it that was asked for after its
   * reviewers approved, and that says changes are needed. Undefined when there is none (or it is no slice).
   */
  private heldBy(runId: string): string | undefined {
    const loop = this.orchestration.listLoops(runId).filter((candidate) => candidate.kind === 'review_loop').at(-1);
    if (!this.sliceRecords.ofRun(runId) || loop?.state !== 'approved' || !loop.endedAt) {
      return undefined;
    }
    const late = this.orchestration.listTasks(runId).filter((task) => (task.role === 'check' || task.role === 'review') && task.createdAt >= (loop.endedAt as number) && (task.result as { verdict?: string } | undefined)?.verdict === 'changes_needed').at(-1);
    return late ? `a check asked for after it was approved says changes are needed ("${late.title.slice(0, 80)}"). Have them made on the same run (review_loop_start with runId ${runId}), or Retry to merge it as it is` : undefined;
  }

  /**
   * A slice has just become done, or failed. Its one line is said in the chat that built it, and its
   * receipt is written: one per slice, in the same short form, replacing the one from an earlier try,
   * and committed by Relay as its own file.
   */
  /** Runs the project check on a job's files as they are, and tells the chat that asked how it went, as a message. */
  private checkAndTell(run: Run, cwd: string, caller: string, project: string | undefined, about = '', then?: () => void): void {
    void this.checks
      .run({ runId: run.id, cwd, askSessionId: caller, project })
      .then((outcome) => {
        const said =
          outcome.kind === 'ran'
            ? `The project check ${outcome.check.state} (\`${outcome.check.command}\`, exit code ${outcome.check.exitCode ?? 'none'}).${outcome.check.state === 'passed' ? '' : `\n\nThe end of its output:\n\n${outcome.tail.slice(-4000)}`}`
            : outcome.kind === 'none'
              ? 'This project has no check command.'
              : outcome.kind === 'refused'
                ? 'The user did not allow the check command to run.'
                : 'This folder is not in git, so a check result could not be tied to a state of the files.';
        this.orchestrator.notifyCoordinator(run, caller, { subject: `Project check${about}: ${outcome.kind === 'ran' ? outcome.check.state : outcome.kind}`, body: said, payload: outcome.kind === 'ran' ? { checkId: outcome.check.id, state: outcome.check.state } : { state: outcome.kind } });
      })
      .finally(then);
  }

  /**
   * An agent in a chat asks for the project's tests to be run: on a slice's work as it is now, in the slice's own
   * folder; on a milestone's combined work, in the milestone's folder; or, with neither, on the project as it is
   * in the user's own folder. Returns why not, or null once it has started: the result arrives in that chat as a
   * message. A slice's run is evidence for the slice; the other two are a short job of the chat's own.
   */
  checkFor(caller: string, project: string, target: { slice?: string; milestone?: string }): string | null {
    if (target.slice) {
      const record = this.sliceRecords.get(project, target.slice);
      const run = record?.runId ? this.orchestration.getRun(record.runId) : undefined;
      if (!record || !run) {
        return 'it has never been built, so there is no work of its own to test';
      }
      if (record.state === 'building' || record.state === 'checking' || record.state === 'reviewing') {
        return 'it is being built now, and Relay runs its tests itself as part of that';
      }
      const worktree = run.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
      if (worktree?.state !== 'ready') {
        return 'its work is no longer in a folder of its own (it was merged, or the folder was removed), so there is nothing of its own to test. Its milestone, or the project itself, can be tested.';
      }
      this.checkAndTell(run, worktree.path, caller, worktree.repoRoot, ` of ${nodePath.posix.basename(record.specPath)}`);
      return null;
    }
    let cwd = project;
    let about = ' of the project as it is';
    if (target.milestone) {
      const record = this.milestones.get(project, target.milestone);
      const worktree = record?.worktreeId ? this.worktrees?.get(record.worktreeId) : undefined;
      if (!record || worktree?.state !== 'ready') {
        return record?.state === 'done' ? 'this milestone is merged, so its work is in the project now: test the project itself (leave slice and milestone out)' : 'this milestone has no work of its own yet: none of its slices has been merged into it';
      }
      if (record.state === 'merging') {
        return 'it is being merged now, and Relay runs its tests itself as part of that';
      }
      cwd = worktree.path;
      about = ` of the milestone ${record.title || record.key}`;
    }
    if (!this.journal.getSession(caller)) {
      return 'unknown session';
    }
    // (a short job of the chat's own, so the result is on record with the code it ran on)
    const run = this.orchestration.createRun({ objective: `The tests${about}`, coordinatorSessionId: caller });
    this.checkAndTell(run, cwd, caller, project, about, () => this.orchestration.setRunState(run.id, 'completed'));
    return null;
  }

  /**
   * A Revert slice's copy, as it is made (stage 5, Part E): the commit Relay recorded when it added the slice being
   * reverted is reverted in it (`revertIn`) before its builder starts. A clash is left marked in the files for the
   * builder to settle, as any clash is. History is never rewritten: the revert is new work, added like any slice's.
   */
  private async revertIfAsked(run: Run, folder: string): Promise<void> {
    const project = run.specPath ? this.journal.getSession(run.coordinatorSessionId)?.cwd : undefined;
    const reverts = project && run.specPath ? this.slicePlanOf?.(project, run.specPath)?.reverts : undefined;
    const commit = project && reverts ? this.sliceRecords.get(project, reverts)?.mergeCommit : undefined;
    if (!commit) {
      return;
    }
    const done = await revertIn(this.gitRunner, folder, commit);
    if (done.ok) {
      this.core.log.info('slice.reverted_in_copy', { runId: run.id, commit, clash: done.clash.length });
    } else {
      this.core.log.warn('slice.revert_failed', { runId: run.id, commit, problem: done.detail });
    }
  }

  /** What a slice's merge changed is handed to knowledge upkeep (`Upkeep.afterMerged`): the files, and those it renamed. */
  private async keepKnowledge(record: SliceRecord): Promise<void> {
    const diff = await this.gitRunner.run(record.project, ['diff', '--name-status', '-M', `${record.mergeCommit}^1`, record.mergeCommit as string]);
    if (diff.code !== 0) {
      return;
    }
    const changed: string[] = [];
    const renames: { from: string; to: string }[] = [];
    for (const line of diff.stdout.split('\n').filter(Boolean)) {
      const [status, from, to] = line.split('\t');
      if (status.startsWith('R') && from && to) {
        renames.push({ from, to });
        changed.push(from, to);
      } else if (from) {
        changed.push(from);
      }
    }
    this.upkeep.afterMerged({
      project: record.project,
      changed,
      renames,
      done: (outcome) => {
        const line = upkeepLine(outcome);
        if (!line) {
          return;
        }
        // (a slice of the new core: a line of its event list, which is all its Activity is read from)
        if (this.pipeline.owns(record.id)) {
          this.pipeline.said(record.id, `kept the knowledge up to date · ${line.replace(/^Knowledge: /, '')}`);
        } else {
          this.sliceRecords.knowledgeKept(record.id, line);
        }
      },
    });
  }

  /** The Activity of a slice of the new core: read from its event list alone. Undefined for any other slice. */
  private coreActivity(project: string, specPath: string, plan?: { text: string; checks: number }): ActivityEntry[] | undefined {
    const record = this.sliceRecords.get(project, specPath);
    if (!record || !this.pipeline.owns(record.id)) {
      return undefined;
    }
    const kept = (taskId: string) => {
      const sessionId = this.orchestration.listDispatches(taskId).at(-1)?.sessionId;
      return sessionId && this.journal.getSession(sessionId) && !this.journal.isInternal(sessionId) ? sessionId : null;
    };
    const events = this.pipeline.log.of(record.id);
    // (its first line is the plan it was built from, as for any slice: `planTaken`, with what its list adds: the files
    // it may change, and who checks it)
    const begun = events.find((event): event is Extract<(typeof events)[number], { kind: 'begun' }> => event.kind === 'begun');
    const taken = plan && events.length ? planTaken(events[0].at, plan) : undefined;
    if (taken && begun) {
      const lanes = begun.data.lanes;
      const said = ['built it from its plan as it stood', [plan?.checks ? `${plan.checks} check${plan.checks === 1 ? '' : 's'}` : '', lanes.length ? `${lanes.length} file${lanes.length === 1 ? '' : 's'} it may change` : '', begun.data.reviewers.length ? `checked by ${begun.data.reviewers.join(' and ')}` : ''].filter(Boolean).join(', ')].filter(Boolean).join(': ');
      Object.assign(taken, { parts: [{ words: said }], text: said, detail: { ...(taken.detail ?? {}), ...(lanes.length ? { files: lanes.map((path) => ({ path, added: 0, removed: 0, why: null })) } : {}) } });
    }
    return [...(taken ? [taken] : []), ...activityOfLog(events, kept)];
  }

  private async sliceEnded(record: SliceRecord): Promise<void> {
    if (record.state !== 'done' && record.state !== 'failed') {
      return;
    }
    // (a Revert the owner asked to take their data back with: once it is in, the backup from before the slice it
    // reverts is put back, once)
    const restore = record.state === 'done' ? this.slicePlanOf?.(record.project, record.specPath)?.restoreData : undefined;
    if (restore && !this.projectState.get(`restored:${record.id}`)) {
      this.projectState.set(`restored:${record.id}`, { backup: restore });
      const problem = await this.product.restore(record.project, restore);
      if (problem) {
        this.core.log.warn('slice.data_not_restored', { sliceId: record.id, problem });
      } else {
        this.core.log.info('slice.data_restored', { sliceId: record.id });
      }
    }
    // Merged: the knowledge that covers what it changed is checked against the merged code and corrected, by itself
    // (decision 7). It starts now and holds nothing up; how it went is a line of the slice's Activity
    if (record.state === 'done' && record.mergeCommit) {
      void this.keepKnowledge(record).catch(() => this.core.log.warn('upkeep.failed', { sliceId: record.id }));
    }
    const run = record.runId ? this.orchestration.getRun(record.runId) : undefined;
    const name = nodePath.posix.basename(record.specPath).replace(/\.md$/i, '');
    const title = this.milestones.forSpec(record.project, record.specPath)?.titles?.[record.specPath] ?? name;
    const loop = run
      ? this.orchestration
          .listLoops(run.id)
          .filter((candidate) => candidate.kind === 'review_loop')
          .at(-1)
      : undefined;
    const check = run ? this.orchestration.listChecks(run.id).filter((candidate) => candidate.state === 'passed' || candidate.state === 'failed').at(-1) : undefined;
    const lastRound = run ? Math.max(0, ...this.orchestration.listReviews(run.id).map((review) => review.round)) : 0;
    const reviews = run ? [...new Map(this.orchestration.listReviews(run.id).filter((review) => review.round === lastRound).map((review) => [review.reviewerAgent, { reviewer: review.reviewerAgent, verdict: String(review.verdict) }])).values()] : [];
    // What the merge changed, counted from the merge itself
    const stat = record.mergeCommit ? await this.gitRunner.run(record.project, ['diff', '--shortstat', `${record.mergeCommit}^1`, record.mergeCommit]) : undefined;
    const counted = stat?.code === 0 ? /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(stat.stdout) : null;
    const facts: SliceReceiptFacts = {
      title,
      state: record.state,
      reason: record.reason,
      mergeCommit: record.mergeCommit,
      mergedInto: record.mergedInto,
      at: record.mergedAt ?? record.updatedAt,
      specPath: record.specPath,
      acceptance: this.acceptanceItems?.({ root: record.project, specPath: record.specPath })?.items.length ?? null,
      checks: ((ruled) => (ruled.length ? { met: ruled.filter((check) => check.status === 'met').length, of: ruled.length } : null))(this.sliceRecords.checks(record.project, record.specPath)),
      evidence: ((evidence) => ({ recorded: evidence.length, current: evidence.filter((entry) => entry.current).length }))(this.sliceRecords.evidence(record.project, record.specPath)),
      revision: ((revision) => (revision ? { n: revision.n, commit: revision.commit } : null))(this.sliceRecords.revisions(record.project, record.specPath).at(-1)),
      changed: counted ? { files: Number(counted[1]), added: Number(counted[2] ?? 0), removed: Number(counted[3] ?? 0) } : null,
      tests: check ? { command: check.command, passed: check.state === 'passed', passCount: check.passCount } : null,
      reviews,
      tries: loop ? { n: loop.round, of: loop.maxRounds } : null,
      // (a slice of the pipeline's: its proof and its builds are its event list's, and nothing of the old tables)
      ...(this.pipeline.owns(record.id) ? ((events) => ({ pipeline: { proof: coreProofOf(events), builds: triesOf(events).builds } }))(this.pipeline.log.of(record.id)) : {}),
    };
    const receipt = nodePath.posix.join('.relay', 'reports', `slice-${name}.md`);
    // Its chat is told first, in one line; the receipt follows
    if (run && this.journal.getSession(run.coordinatorSessionId)) {
      this.journal.upsertItem({ sessionId: run.coordinatorSessionId, itemId: `slice-result:${run.id}`, kind: 'notice', payload: { noticeKind: 'slice_result', state: record.state, title, text: sliceResultLine(facts), specPath: record.specPath, receipt } });
    }
    // An earlier job's failure of the same slice no longer stands: it is merged (marked done too), or failed again since,
    // and only the newest failure keeps its "Try it again"
    if (record.runId) {
      this.retireSliceResults(record.project, record.specPath, record.runId, record.state === 'done' ? (record.mergeCommit ? 'merged' : 'marked') : 'again');
    }
    try {
      fs.mkdirSync(nodePath.join(recordsRoot(record.project), 'reports'), { recursive: true });
      fs.writeFileSync(recordPath(record.project, receipt), sliceReceipt(facts));
    } catch {
      this.core.log.warn('slice.receipt_failed', { sliceId: record.id });
    }
    this.core.log.info('slice.ended', { sliceId: record.id, state: record.state });
  }

  /** The jobs whose failed result in their chat has been cleared (`retireSliceResults`): never read again. */
  private readonly resultsRetired = new Set<string>();

  /**
   * What an earlier job's chat said of a slice that failed there ("Failed … Try it again, or stop it?") is cleared once
   * it no longer stands (docs/how-relay-works.md, "No stale state"): the slice was built again and merged, marked done,
   * or failed again in a later job, whose own line says so. It stays, quiet, saying what became of it. Each job once.
   */
  private retireSliceResults(project: string, specPath: string, keepRunId: string, how: 'merged' | 'marked' | 'again', runs = this.orchestration.listRuns()): void {
    const commit = how === 'merged' ? this.sliceRecords.ofRun(keepRunId)?.mergeCommit : undefined;
    const later = how === 'merged' ? `built again later and merged${commit ? ` as ${commit}` : ''}` : how === 'marked' ? 'later marked done' : 'built again later';
    for (const run of runs.filter((candidate) => candidate.id !== keepRunId && !this.resultsRetired.has(candidate.id) && candidate.specPath?.replace(/\\/g, '/') === specPath && this.journal.getSession(candidate.coordinatorSessionId)?.cwd === project)) {
      const itemId = `slice-result:${run.id}`;
      const said = this.journal.getItem(run.coordinatorSessionId, itemId);
      if (said?.payload.state !== 'failed') {
        // (nothing to clear: no line, or one that did not fail; a failure written later is looked at again then)
        if (said) {
          this.resultsRetired.add(run.id);
        }
        continue;
      }
      this.journal.upsertItem({ sessionId: run.coordinatorSessionId, itemId, kind: 'notice', payload: { ...said.payload, state: 'superseded', failed: said.payload.text, text: `Failed in this job; ${later}.` } });
      this.resultsRetired.add(run.id);
      this.core.log.info('slice.result_retired', { runId: run.id, how });
    }
  }

  /** The agent that built a job's work (the builder of its last build, check and review). */
  private builderOf(runId: string): string | undefined {
    const loop = this.orchestration
      .listLoops(runId)
      .filter((candidate) => candidate.kind === 'review_loop')
      .at(-1);
    return typeof loop?.config.builder === 'string' ? loop.config.builder : this.pipeline.builderOf(runId);
  }

  /** A slice of the new core as its record and its view show it: every part read from its event list (core/sliceLog.ts). */
  private coreOf(record: SliceRecord): { state: SliceState; reason: string | null; view: NonNullable<SliceView['core']>; output: string | null; approved: boolean } | undefined {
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
  private async settleClash(input: { run: Run; worktreeId: string; agent: string; what: string; files: string[]; whileMerging?: boolean }): Promise<boolean> {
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
  private async repair(input: { run: Run; agent: string; what: string; command: string; output: string; whileMerging?: boolean }): Promise<string | null> {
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

  private readonly openProjects: () => string[];
  private relaySoon: NodeJS.Timeout | undefined;

  /** Something changed in a project's `.relay/`: it is kept committed a moment after things settle. */
  relayTouched(): void {
    clearTimeout(this.relaySoon);
    this.relaySoon = setTimeout(() => ((this.relaySoon = undefined), void this.keepRelayFolder().catch(() => undefined)), 3000);
    this.relaySoon.unref?.();
  }

  /**
   * Relay's folder is kept in one place (see `Worktrees.keepRelay` and `relayFrom`): what was changed in it in a
   * job's copy goes to the project's own once nothing is at work in that job, and each project's is then committed
   * by itself. Not while work is being merged into a project, and not while a chat is at work in its folder (what
   * it writes is half written): it is done a moment after, when things move again.
   */
  async keepRelayFolder(): Promise<void> {
    // (never in a store of another Relay home's: its projects and copies are that Relay's to commit in)
    if (!this.worktrees || this.sessions.closing || this.othersStore) {
      return;
    }
    const projects = new Set([...this.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project), ...this.openProjects()]);
    for (const worktree of this.worktrees.list()) {
      // (and never in another Relay's copy, whatever store records it)
      if (worktree.state !== 'ready' || !this.worktrees.ours(worktree)) {
        continue;
      }
      projects.add(worktree.repoRoot);
      const run = worktree.runId ? this.orchestration.getRun(worktree.runId) : undefined;
      if (run && (this.activity.busy(run.id) || this.chatBusy(run.coordinatorSessionId))) {
        continue;
      }
      await this.worktrees.relayFrom(worktree.id).catch(() => undefined);
    }
    for (const project of projects) {
      if (this.orchestrator.landing.size || this.milestones.list(project).some((milestone) => milestone.state === 'merging')) {
        continue;
      }
      if (this.journal.listSessions().some((session) => session.cwd === project && (session.state === 'working' || session.state === 'starting'))) {
        continue;
      }
      await this.worktrees.keepRelay(project).catch(() => false);
    }
  }

  /** A job's own copy of the project still holds its work (it has not been added, or thrown away). */
  holdsWork(runId: string): boolean {
    const run = this.orchestration.getRun(runId);
    return !!run?.worktreeId && this.worktrees?.get(run.worktreeId)?.state === 'ready';
  }

  /**
   * Jobs that are over, closed: in a chat marked done (one chat, or every one when none is named), with
   * nothing at work in them and no work in their own copy still to add. A job whose work was added is
   * closed when that happens (see land).
   */
  closeFinishedJobs(sessionId?: string): number {
    let closed = 0;
    for (const run of this.orchestration.listRuns().filter((candidate) => candidate.state === 'active' && (!sessionId || candidate.coordinatorSessionId === sessionId))) {
      const chat = this.journal.getSession(run.coordinatorSessionId);
      if (chat?.doneAt && !this.activity.busy(run.id) && !this.holdsWork(run.id) && this.orchestration.setRunState(run.id, 'completed').ok) {
        closed++;
      }
    }
    if (closed) {
      this.core.log.info('runs.closed_finished', { closed });
    }
    return closed;
  }

  /**
   * Work an older version left in the copy of a plain chat's job, from before everything that changes the project
   * was a slice (docs/plans/relay-app.md, B.5). Each such copy that holds work not in the project becomes a slice in
   * Side Requests, "Bring in: …", a plan for the owner to agree and build like any other: its work is committed on
   * its branch, and the branch is kept (removing the copy would delete it, so the copy stays until the slice has
   * brought it in; Library › Git then tidies it). A copy holding nothing is removed. Either way its job is closed,
   * and a copy brought in is remembered, so nothing is done twice: safe to run at every start. `addSlice` saves the
   * slice as an agent's `slice_save` does (the host's; the engine does not write plans), and says why it could not.
   */
  async bringInJobCopies(addSlice: (repoRoot: string, slice: { title: string; plan: string }) => Promise<{ specPath: string } | { problem: string }>): Promise<number> {
    if (!this.worktrees) {
      return 0;
    }
    let made = 0;
    // (only this home's copies: another Relay's, in a store copied from it, are never touched)
    for (const copy of this.worktrees.list().filter((candidate) => this.worktrees?.ours(candidate))) {
      const run = copy.runId ? this.orchestration.getRun(copy.runId) : undefined;
      if (copy.state !== 'ready' || copy.kind === 'milestone' || !run || run.specPath || this.orchestration.landedAt(run.id) !== null || this.projectState.get(`broughtIn:${copy.id}`)) {
        continue;
      }
      // (a job still at work, carried on after the restart, is left for a later start)
      if (this.activity.busy(run.id) || this.chatBusy(run.coordinatorSessionId)) {
        continue;
      }
      const close = () => run.state === 'active' && this.orchestration.setRunState(run.id, 'completed');
      const left = await this.worktrees.unmerged(copy.id);
      if (!left) {
        continue;
      }
      if (!left.commits && !left.files.length) {
        if ((await this.worktrees.remove(copy.id, { byItself: true }).catch(() => undefined))?.ok) {
          close();
          this.core.log.info('run.job_copy_removed', { runId: run.id, worktreeId: copy.id });
        }
        continue;
      }
      const asked = titleFrom(run.objective, 200);
      // (what it holds uncommitted goes on its branch, so the branch is the whole of its work)
      if (left.files.length && !(await this.worktrees.commit(copy.id, asked)).ok) {
        this.core.log.warn('run.job_copy_not_brought_in', { runId: run.id, worktreeId: copy.id, problem: 'its work could not be committed on its branch' });
        continue;
      }
      const saved = await addSlice(copy.repoRoot, {
        title: `Bring in: ${titleFrom(run.objective, 70)}`,
        plan: [
          '## Outcome',
          '',
          `The work of the earlier chat job "${asked}", kept on the branch \`${copy.branch}\`, is in the project.`,
          '',
          '## Acceptance',
          '',
          "- [ ] The project's tests pass with this change (proof: tests)",
          '',
          '## Tasks',
          '',
          `- [ ] Merge the branch \`${copy.branch}\` into this slice's copy and settle any clash; change nothing else.`,
        ].join('\n'),
      }).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : String(error) }));
      if ('problem' in saved) {
        // (tried again at the next start)
        this.core.log.warn('run.job_copy_not_brought_in', { runId: run.id, worktreeId: copy.id, problem: saved.problem });
        continue;
      }
      this.projectState.set(`broughtIn:${copy.id}`, { specPath: saved.specPath, branch: copy.branch });
      close();
      made++;
      this.core.log.info('run.job_copy_brought_in', { runId: run.id, worktreeId: copy.id, branch: copy.branch, specPath: saved.specPath });
    }
    return made;
  }

  /** The copies of earlier builds being removed now, superseded by a merged build of the same slice: each removed once. */
  private readonly superseding = new Set<string>();

  /** How many times an agent is asked to fix failing tests on work about to be merged before the owner is. */
  private static readonly FIX_TRIES = 2;

  private async landNow(runId: string, options: { setAside?: boolean }): Promise<LandResult> {
    {
      const run = this.orchestration.getRun(runId);
      const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
      if (!run || !this.worktrees || !worktree || worktree.state !== 'ready') {
        return { state: 'nothing' as const, files: [], text: '' };
      }
      // (a slice of the new core is committed under its own title, not under the words its job was started with)
      const title = this.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120);
      // Its pull request was merged on the remote: the folder is brought up to date from there, and nothing is merged here
      const put = this.pullRequests.of(runId);
      if (put?.state === 'merged') {
        return this.landFromRemote(run, worktree, title, put.mergeCommit);
      }
      // The new core's merge, for a job its pipeline owns (whatever the project's switch says now) or a project it is
      // on for: nothing below is asked of that project
      if (this.pipeline.ownsRun(runId) || this.newCore.on(worktree.repoRoot)) {
        return this.landCore(run, worktree, title);
      }
      // (switched since the job began: its work belongs to the branch it was built from, not the one checked out now)
      if (!(await this.worktrees.fromHere(worktree.id))) {
        return { state: 'blocked' as const, files: [], text: 'Your project has a different branch checked out than when this job began, so its work is not added there. Switch back to the branch it was built from, then try again.' };
      }
      // (the slice's one commit says, file by file, who changed it and why: from the record of each turn, C.3)
      const message = this.fileChanges.commitMessage(runId, title);
      const committed = await this.worktrees.commit(worktree.id, message);
      if (!committed.ok) {
        return { state: 'blocked' as const, files: [], text: `Its work could not be committed in its own copy (${committed.detail}).` };
      }
      const synced = await this.worktrees.sync(worktree.id);
      if (!synced.ok) {
        return { state: 'blocked' as const, files: [], text: synced.detail };
      }
      if (synced.value.clash.length) {
        // Work that clashes with work merged before it (a slice's, or a chat's job the owner asked to add): its
        // builder settles the clash in the job's own worktree, and it carries on from here (the tests again, then
        // merged; no second review). Work with no builder on record, or a clash that could not be settled, stops
        // with the files named and nothing merged.
        const builder = this.builderOf(runId);
        const named = `${synced.value.clash.slice(0, 3).join(', ')}${synced.value.clash.length > 3 ? ` and ${synced.value.clash.length - 3} more` : ''}`;
        if (builder) {
          this.orchestration.setLanding(runId, { state: 'adding', files: synced.value.clash, text: `settling a clash in ${named}, then the tests again` });
        }
        const settled = !!builder && (await this.settleClash({ run, worktreeId: worktree.id, agent: builder, what: title, files: synced.value.clash, whileMerging: true }));
        this.sliceRecords.clashed(runId, synced.value.clash, settled);
        if (!settled) {
          return { state: 'clash' as const, files: synced.value.clash, text: `It changes ${synced.value.clash.length === 1 ? 'a file' : 'files'} that other work added to the project has also changed.` };
        }
        this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
      }
      // The tests must have passed on exactly what is about to be added. They are run now unless they
      // already did (the job's own last test run, on files that have not changed since). Whether the
      // work was combined with newer work just now is not asked: a combination left by an earlier
      // attempt, whose tests failed, must be tested again too.
      let stamp = await this.changes.snapshot(worktree.path, { runId });
      const earlier = this.orchestration.listChecks(runId);
      if (!stamp) {
        return { state: 'blocked' as const, files: [], text: 'Relay could not take stock of the files in its copy, so it could not tell whether they were tested.' };
      }
      if (!earlier.some((check) => check.state === 'passed' && check.treeStamp === stamp)) {
        // (the command its last check ran, unless that one never started: the project's own is worked out again)
        const last = earlier.at(-1);
        const test = () => this.checks.run({ runId, cwd: worktree.path, askSessionId: run.coordinatorSessionId, project: worktree.repoRoot, command: last && last.state !== 'not_started' && !couldNotStart(last.exitCode ?? null, last.tail ?? '') ? last.command : undefined });
        let checked = await test();
        // (what was tested: a copy can gain a link the tests needed while they were worked out, and it is that that goes in)
        stamp = checked.kind === 'ran' ? checked.check.treeStamp : stamp;
        // The tests fail on the combined work: its builder (a slice's, or a chat job's) finds out why and fixes it in its own
        // worktree, and they are run again. The owner is asked only when that did not work, with what was found
        const fixer = this.builderOf(runId);
        const tried: { agent: string; said: string }[] = [];
        for (let n = 0; fixer && checked.kind === 'ran' && checked.check.state !== 'passed' && n < Runtime.FIX_TRIES; n++) {
          this.orchestration.setLanding(runId, { state: 'adding', files: [], text: 'the tests fail on the combined work: its builder is finding out why, then the tests again' });
          const said = await this.repair({ run, agent: fixer, what: title, command: checked.check.command, output: checked.tail, whileMerging: true });
          if (said === null) {
            break;
          }
          tried.push({ agent: fixer, said });
          await this.worktrees.commit(worktree.id, this.fileChanges.commitMessage(runId, title));
          stamp = (await this.changes.snapshot(worktree.path, { runId })) ?? stamp;
          this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
          checked = await test();
          stamp = checked.kind === 'ran' ? checked.check.treeStamp : stamp;
        }
        if (checked.kind === 'no_stamp') {
          return { state: 'blocked' as const, files: [], text: 'Relay could not take stock of the files in its copy, so it could not tell whether they were tested.' };
        }
        if (checked.kind === 'refused') {
          return { state: 'refused' as const, files: [], text: 'The tests were not allowed to run on the combined work, so it was not added.' };
        }
        if (checked.kind === 'ran' && checked.check.state !== 'passed') {
          return { state: 'tests_failed' as const, files: [], text: checked.tail.slice(-2000), tried };
        }
      }
      // (exactly what was tested goes in: files changed since, by anything, stop it)
      if ((await this.changes.snapshot(worktree.path, { runId })) !== stamp) {
        return { state: 'blocked' as const, files: [], text: 'Files in its copy changed while it was being tested, so it was not added. Try again to test and add it as it is now.' };
      }
      // (going into the project itself, where the product runs from: the owner's data is backed up first (B.3a). What
      // a backup that cannot be taken means is the one rule, `ProductRuns.backupBeforeMerge`, as on the new core: never
      // for a product that is not running, a few goes for one that is, never for ever, and the owner is not asked.
      // Nothing on this path tries a held merge again by itself, so the goes are made here, one after the other.
      // tiktok, 2026-11-30: two slices that waited for the owner's review when Relay was updated failed on "try
      // again once the backup works", and the slices that waited for them could never start)
      if (this.worktrees.into(worktree) === worktree.repoRoot && this.product.backsUp(worktree.repoRoot)) {
        let backed: Awaited<ReturnType<ProductRuns['backupBeforeMerge']>> = null;
        for (let tries = 0; tries < BACKUP_TRIES; tries++) {
          backed = await this.product.backupBeforeMerge(worktree.repoRoot, title, tries);
          if (!backed || !('hold' in backed)) {
            break;
          }
        }
        if (backed && 'note' in backed) {
          this.git.record({ repoRoot: worktree.repoRoot, place: 'checkout', kind: 'no_backup', outcome: 'note', text: `"${title}": ${backed.note}`, runId, worktreeId: worktree.id });
        }
      }
      const merged = await this.worktrees.merge(worktree.id, this.fileChanges.commitMessage(runId, title), { setAside: options.setAside });
      if (!merged.ok) {
        // (said as git said it: the user's own changes in the way, a merge of theirs under way, no branch checked out)
        // (said as git said it: the user's own files in the way, named; a merge of theirs under way; no branch checked out)
        const inWay = /^in the way: (.+?)\. /.exec(merged.detail);
        return {
          // (the user's own changes, overlapping the job's: Relay proposes setting them aside and combining them after)
          state: inWay ? ('in_the_way' as const) : ('blocked' as const),
          files: inWay ? inWay[1].split(', ') : [],
          text: /did not apply cleanly/.test(merged.detail) ? `Git would not add it to your project: ${merged.detail.replace(/^.*?did not apply cleanly, so nothing was merged: /, '')}` : inWay ? merged.detail.slice(inWay[0].length) : `${merged.detail.charAt(0).toUpperCase()}${merged.detail.slice(1)}`,
        };
      }
      await this.worktrees.remove(worktree.id).catch(() => undefined);
      // (anything Relay left behind that is now certainly safe to remove goes, and is recorded)
      void this.git.tidy(worktree.repoRoot).catch(() => undefined);
      // (its receipts are in Relay's folder, kept committed by itself with the rest of it)
      this.core.log.info('run.landed', { runId, merged: merged.value.merged, files: merged.value.files.length });
      return { state: merged.value.merged ? ('added' as const) : ('nothing' as const), files: merged.value.files.map((file) => file.path), text: '', carried: merged.value.carried, setAside: merged.value.setAside, commit: merged.value.commit, into: merged.value.into };
    }
  }

  /**
   * A build's copy made self-contained from the project's recipe (the new core, rule 4). An install that fails in it
   * is the recipe's fault: the copy is not handed to a builder, and the baseline is run again, which says so. Unless
   * the baseline is failing already: the only slice that builds then is the one made to put it right, and it gets
   * its copy as it is.
   */
  private async prepareCopy(repoRoot: string, copy: string, checkoutMs?: number): Promise<{ missing: string } | undefined> {
    const failed = await this.newCore.prepare(repoRoot, copy, undefined, checkoutMs);
    if (!failed || !this.newCore.passing(repoRoot)) {
      return undefined;
    }
    void this.newCore.runBaseline(repoRoot).catch(() => undefined);
    return failed;
  }

  /**
   * Merges a job's work into a project on the new core (docs/plans/relay-core.md, rule 1). The merge itself is
   * `NewCore.merge`: worked out and tested in a merge copy, then the folder moved forward in one step, with what
   * was changed in it outside Relay committed first. What is done here is who is asked when it does not go through:
   *
   * - a clash goes to the slice's builder, in ITS copy: the copy is brought up to date on main with the clash left
   *   marked, the builder settles it (`settleClash`), and the merge is worked out again;
   * - tests that fail on the merged result go to the builder with the output, in its copy brought up to date first
   *   (`repair`), `FIX_TRIES` times;
   * - never to the owner, and never anything about the folder: the owner is told afterwards what was done there.
   */
  /**
   * The top of a slice's one commit, in its copy: a Conventional Commit subject from what the slice is (`typeOf`) and
   * its title, held to the project's own rule for commit messages and reshaped once when refused (`fitMessage`).
   * Refused twice, it is committed all the same and the slice's list says so: a commit is never stopped by its
   * message, and nobody is asked. Worked out once for a job.
   */
  private async sliceSubject(run: Run, worktree: Worktree, title: string): Promise<string> {
    const key = `${run.id}\0${title}`;
    const known = this.subjects.get(key);
    if (known) {
      return known;
    }
    const plan = run.specPath ? this.slicePlanOf?.(worktree.repoRoot, run.specPath) : undefined;
    const files = [...this.fileChanges.reasons(run.id).keys()];
    const fitted = await fitMessage(this.gitRunner, worktree.path, { type: typeOf({ title, reverts: !!plan?.reverts, follows: !!plan?.follows, files }), title, files }).catch(() => ({ message: subjectOf('feat', title), refused: undefined }));
    if (fitted.refused) {
      this.pipeline.mergeNoted(run.id, `the project's own rule for commit messages refused "${fitted.message.split('\n')[0]}" and Relay's second wording of it (${fitted.refused}): it is committed with that message all the same`);
      this.core.log.info('commit.rule_refused', { runId: run.id });
    }
    this.subjects.set(key, fitted.message);
    return fitted.message;
  }
  /** The top of each job's commit, once worked out (`sliceSubject`). */
  private readonly subjects = new Map<string, string>();

  /**
   * What was merged into main since a commit (a slice's copy started there): how many commits, and which of them are
   * slices of the project, by their numbers, oldest first. With files, only the commits that changed them.
   */
  private async mergedSince(project: string, base: string, files: string[] = []): Promise<{ commits: number; slices: { tag: string; title: string; commit: string; at: number | null }[] } | undefined> {
    const main = await this.newCore.mainOf(project);
    if (!main || !base) {
      return undefined;
    }
    const listed = await this.gitRunner.run(project, ['rev-list', `${base}..${main}`, ...(files.length ? ['--', ...files] : [])]);
    if (listed.code !== 0) {
      return undefined;
    }
    const commits = listed.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    const slices = this.sliceRecords
      .list(project)
      .filter((record) => !!record.mergeCommit && commits.some((commit) => commit.startsWith(record.mergeCommit as string)))
      .sort((a, b) => (a.mergedAt ?? 0) - (b.mergedAt ?? 0))
      .map((record) => {
        const file = nodePath.posix.basename(record.specPath);
        return { tag: numberOf({ specFile: file, specPath: record.specPath }, 0), title: this.milestones.forSpec(project, record.specPath)?.titles?.[record.specPath] ?? file.replace(/\.md$/i, ''), commit: record.mergeCommit as string, at: record.mergedAt };
      });
    return { commits: commits.length, slices };
  }

  private async landCore(run: Run, worktree: Worktree, title: string): Promise<LandResult> {
    const worktrees = this.worktrees as Worktrees;
    const runId = run.id;
    const project = worktree.repoRoot;
    const head = await this.sliceSubject(run, worktree, title);
    const message = () => ((body) => (body ? `${head}\n\n${body}` : head))(this.fileChanges.commitBody(runId));
    const committed = await worktrees.commit(worktree.id, message());
    if (!committed.ok) {
      return { state: 'blocked', files: [], text: `Its work could not be committed in its own copy (${committed.detail}).` };
    }
    // A slice of the pipeline never holds the merge lock while an agent works (docs/plans/relay-core.md, rules 3 and 6):
    // the merge here is Relay's code only. A merged result that fails its tests twice, or a clash that needs its
    // builder, gives the lock back at once, and the slice goes back to Building in its own copy (`Pipeline.giveWay`)
    if (this.pipeline.ownsRun(runId)) {
      return this.landPipeline(run, worktree, message);
    }
    const builder = this.builderOf(runId);
    const tried: { agent: string; said: string }[] = [];
    // Main moved on since its copy started: which slices were merged since, said in its list as the merge begins
    const base = this.pipeline.baseOf(runId) || worktree.baseCommit;
    const since = await this.mergedSince(project, base);
    if (since?.commits) {
      this.pipeline.mergeLogged(runId, 'merge', { step: 'behind', base, commits: since.commits, slices: since.slices });
    }
    /** The copy brought up to date on main; a clash is settled by the builder. False when it could not be. */
    const upToDate = async (clash: string[]): Promise<boolean> => {
      if (!builder) {
        return false;
      }
      // (the clash is in its list as it is found, with the slices merged since that changed the same files)
      const touched = await this.mergedSince(project, base, clash);
      this.pipeline.mergeLogged(runId, 'merge', { step: 'clash', files: clash, ...(touched?.slices.length ? { with: touched.slices.map((slice) => slice.tag) } : {}) });
      const named = `${clash.slice(0, 3).join(', ')}${clash.length > 3 ? ` and ${clash.length - 3} more` : ''}`;
      this.orchestration.setLanding(runId, { state: 'adding', files: clash, text: `settling a clash in ${named}, then the tests again` });
      const settled = await this.settleClash({ run, worktreeId: worktree.id, agent: builder, what: title, files: clash, whileMerging: true });
      this.sliceRecords.clashed(runId, clash, settled);
      // (settled: said in the slice's own list. Not settled: the merge ends on the clash, and the pipeline says that)
      if (settled) {
        this.pipeline.mergeLogged(runId, 'merge', { step: 'settled', files: clash });
      }
      this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
      return settled;
    };
    const lastCheck = this.orchestration.listChecks(runId).at(-1);
    const preTested = base && lastCheck?.state === 'passed' && lastCheck.treeStamp ? { base, tree: lastCheck.treeStamp } : undefined;
    let last: { command: string; tail: string } | undefined;
    let fixes = 0;
    for (let round = 0; round < 2 + Runtime.FIX_TRIES * 2; round++) {
      const result = await this.newCore.merge({
        project,
        branch: worktree.branch,
        message: message(),
        runId,
        preTested: round === 0 ? preTested : undefined,
        test: async (copy) => {
          // (said in the slice's list as the run begins, so its line says it while the tests run)
          const command = this.newCore.testCommand(project);
          this.pipeline.mergeLogged(runId, 'merge', { step: 'testing', ...(command && command !== 'none' ? { command } : {}) });
          const checked = await this.checks.run({ runId, cwd: copy, askSessionId: run.coordinatorSessionId, project, find: false });
          // (what was run on the merged result is in the slice's own list: its Activity says it, under Merged. What failed
          // is read from the whole output, as for its builder's runs: the failing tests by name first)
          if (checked.kind === 'ran') {
            const check = checked.check;
            this.pipeline.mergeTested(runId, { command: check.command, exit: check.exitCode ?? null, stamp: check.treeStamp ?? '', passed: check.passCount, failed: check.failCount, ...(check.state === 'not_started' ? { cannotStart: true } : {}), ...(check.state === 'passed' ? {} : { tail: checked.report.slice(0, 6000), ...(checked.failures.length ? { failures: checked.failures.slice(0, 50) } : {}), ...(checked.output ? { output: checked.output } : {}) }) });
          }
          if (checked.kind === 'ran' && checked.check.state === 'not_started') {
            // (the command cannot even start in a fresh copy: the recipe's fault, not the slice's. The baseline is run again, and says so)
            void this.newCore.runBaseline(project).catch(() => undefined);
            return { ok: false, recipe: `The project's tests could not be run on the merged result: \`${checked.check.command}\` could not start in a fresh copy. The slice's work is kept; it is merged once the project's tests run again.` };
          }
          if (checked.kind === 'ran' && checked.check.state !== 'passed') {
            last = { command: checked.check.command, tail: checked.tail };
            return { ok: false, output: checked.tail, command: checked.check.command };
          }
          if (checked.kind === 'refused') {
            return { ok: false, recipe: 'The tests were not allowed to run on the merged result.' };
          }
          return { ok: true };
        },
        beforeMove: () => this.backupBeforeMove(runId, project, title),
      });
      if (result.state === 'merged' || result.state === 'nothing') {
        // (its copy holds exactly what was merged: nothing else is thrown away with it)
        const tip = await this.gitRunner.run(worktree.path, ['status', '--porcelain']);
        if (result.state === 'merged' && tip.code === 0 && !tip.stdout.trim()) {
          await worktrees.remove(worktree.id, { discard: true }).catch(() => undefined);
          await this.newCore.forget(project, worktree.branch).catch(() => undefined);
        } else {
          await worktrees.remove(worktree.id).catch(() => undefined);
        }
        this.core.log.info('run.landed', { runId, merged: result.state === 'merged', core: true });
        return result.state === 'merged' ? { state: 'added', files: result.files, text: '', commit: result.commit.slice(0, 7), into: (await this.newCore.mainOf(project)) ?? '' } : { state: 'nothing', files: [], text: '' };
      }
      if (result.state === 'blocked') {
        return { state: 'blocked', files: [], text: result.text };
      }
      if (result.state === 'clash') {
        if (!(await upToDate(result.files))) {
          return { state: 'clash', files: result.files, text: `It changes ${result.files.length === 1 ? 'a file' : 'files'} that other work added to the project has also changed.` };
        }
        continue;
      }
      // The tests fail on the merged result: the folder is untouched, and the builder is given the output in its
      // own copy, brought up to date on main first so it sees what the tests saw
      if (!builder || fixes >= Runtime.FIX_TRIES || !last) {
        return { state: 'tests_failed', files: [], text: result.output.slice(-2000), tried };
      }
      fixes++;
      const synced = await worktrees.sync(worktree.id);
      if (synced.ok && synced.value.clash.length && !(await upToDate(synced.value.clash))) {
        return { state: 'clash', files: synced.value.clash, text: `It changes ${synced.value.clash.length === 1 ? 'a file' : 'files'} that other work added to the project has also changed.` };
      }
      this.orchestration.setLanding(runId, { state: 'adding', files: [], text: 'the tests fail on the merged result: its builder is finding out why, then the tests again' });
      const said = await this.repair({ run, agent: builder, what: title, command: last.command, output: last.tail, whileMerging: true });
      if (said === null) {
        return { state: 'tests_failed', files: [], text: result.output.slice(-2000), tried };
      }
      tried.push({ agent: builder, said });
      // (who looked and what it found is in the slice's own list already, between the tests that failed and the next
      // run: its go at the failure, with its first sentence, `repair`)
      await worktrees.commit(worktree.id, message());
      this.orchestration.setLanding(runId, { state: 'adding', files: [], text: '' });
    }
    return { state: 'blocked', files: [], text: 'It could not be merged after several goes. It is tried again.' };
  }

  /**
   * Going into the project itself, where the product runs from: the owner's data is backed up first. What a backup
   * that could not be taken means is decided in one place, `ProductRuns.backupBeforeMerge`: held and tried again while
   * the product runs, a few times; never for a product that is not running; never for ever. What was not backed up is
   * said in the slice's list. A sentence stops the merge.
   */
  private async backupBeforeMove(runId: string, project: string, title: string): Promise<string | null> {
    const key = `backupTries:${runId}`;
    const tries = Number(this.projectState.get(key) ?? 0);
    const backed = await this.product.backupBeforeMerge(project, title, tries);
    if (backed && 'hold' in backed) {
      this.projectState.set(key, tries + 1);
      // (one sentence ending in a full stop; what Relay will do is the hold's own `will`, said once)
      return `${backed.hold.replace(/[.\s]*$/, '.')} So it was not merged.`;
    }
    if (tries) {
      this.projectState.set(key, undefined);
    }
    if (backed && 'id' in backed) {
      // (its id on the slice's event list: what Revert offers to put back)
      this.pipeline.backedUp(runId, backed);
    } else if (backed) {
      this.pipeline.mergeNoted(runId, backed.note);
    }
    return null;
  }

  /**
   * The merge of a slice of the pipeline, under the merge lock, as Relay's code only (docs/plans/relay-core.md, rules
   * 3 and 6): main brought in and the slice squashed onto it in the merge copy, the merged result tested, the folder
   * fast-forwarded (`NewCore.merge`). No agent is started here, so the lock is never held while one works:
   *
   * - **The merged result's tests**, run in a test slot (`Pipeline.inTestSlot`), that fail once are run once more on
   *   the same tree (the one flaky rule, `flakyNote`): it is a different tree from the slice's own passing run, and a
   *   failure there is often another heavy run on the same cores. Passing then, it is merged, with a note naming the
   *   flaky tests. Failing again, it gives way: `gaveWay: 'tests'`.
   * - **A clash** gives way too (`gaveWay: 'clash'`): its builder settles it in its own copy, with the lock given back.
   * - Either way the lock is given back at once, the next approved slice merges straight away, and the pipeline sends
   *   this one back to Building (`Pipeline.giveWay`). Passing its tests again, it joins the back of the queue.
   * - Each of the merge's own steps is in the slice's list with how long it took (`merge_step`).
   */
  private async landPipeline(run: Run, worktree: Worktree, message: () => string): Promise<LandResult> {
    const worktrees = this.worktrees as Worktrees;
    const runId = run.id;
    const project = worktree.repoRoot;
    const title = this.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120);
    const builder = this.builderOf(runId);
    // Main moved on since its copy started: which slices were merged since, said in its list as the merge begins
    const base = this.pipeline.baseOf(runId) || worktree.baseCommit;
    const since = await this.mergedSince(project, base);
    if (since?.commits) {
      this.pipeline.mergeLogged(runId, 'merge', { step: 'behind', base, commits: since.commits, slices: since.slices });
    }
    const ran = async (copy: string, rerun: boolean) => {
      // (said as the tests begin on the merged result, so its "Now:" line says it while they run)
      const command = this.newCore.testCommand(project);
      this.pipeline.mergeLogged(runId, 'merge', { step: 'testing', ...(command && command !== 'none' ? { command } : {}) });
      const checked = await this.pipeline.inTestSlot(runId, () => this.checks.run({ runId, cwd: copy, askSessionId: run.coordinatorSessionId, project, find: false }));
      // (what was run on the merged result is in the slice's own list: its Activity says it, under Merged)
      if (checked.kind === 'ran') {
        const check = checked.check;
        this.pipeline.mergeTested(runId, { command: check.command, exit: check.exitCode ?? null, stamp: check.treeStamp ?? '', passed: check.passCount, failed: check.failCount, ...(rerun ? { rerun: true } : {}), ...(check.state === 'not_started' ? { cannotStart: true } : {}), ...(check.state === 'passed' ? {} : { tail: checked.report.slice(-4000), ...(checked.failures.length ? { failures: checked.failures.slice(0, 50) } : {}), ...(checked.output ? { output: checked.output } : {}) }) });
      }
      return checked;
    };
    let stepAt = Date.now();
    const STEPS = { tidied: 'tidied', merged_in_copy: 'combined', tested: 'tested', moved: 'moved' } as const;
    const preTested = this.pipeline.preTestedOf(runId);
    const result = await this.newCore.merge({
      project,
      branch: worktree.branch,
      message: message(),
      runId,
      preTested,
      at: (step) => {
        if (step in STEPS) {
          this.pipeline.mergeStep(runId, STEPS[step as keyof typeof STEPS], Date.now() - stepAt);
          stepAt = Date.now();
        }
      },
      test: async (copy) => {
        let checked = await ran(copy, false);
        if (checked.kind === 'ran' && checked.check.state !== 'passed' && checked.check.state !== 'not_started') {
          // (failed once on the merged result: run once more on exactly the same tree before anyone is called)
          const first = checked;
          checked = await ran(copy, true);
          if (checked.kind === 'ran' && checked.check.state === 'passed') {
            this.pipeline.mergeNoted(runId, flakyNote(first.failures, true));
          }
        }
        if (checked.kind === 'ran' && checked.check.state === 'not_started') {
          // (the command cannot even start in a fresh copy: the recipe's fault, not the slice's. The baseline is run again, and says so)
          void this.newCore.runBaseline(project).catch(() => undefined);
          return { ok: false, recipe: `The project's tests could not be run on the merged result: \`${checked.check.command}\` could not start in a fresh copy. The slice's work is kept; it is merged once the project's tests run again.` };
        }
        if (checked.kind === 'ran' && checked.check.state !== 'passed') {
          return { ok: false, output: checked.tail, command: checked.check.command };
        }
        if (checked.kind === 'refused') {
          return { ok: false, recipe: 'The tests were not allowed to run on the merged result.' };
        }
        return { ok: true };
      },
      beforeMove: () => this.backupBeforeMove(runId, project, title),
    });
    if (result.state === 'merged' || result.state === 'nothing') {
      // (its copy holds exactly what was merged: nothing else is thrown away with it)
      const tip = await this.gitRunner.run(worktree.path, ['status', '--porcelain']);
      if (result.state === 'merged' && tip.code === 0 && !tip.stdout.trim()) {
        await worktrees.remove(worktree.id, { discard: true }).catch(() => undefined);
        await this.newCore.forget(project, worktree.branch).catch(() => undefined);
      } else {
        await worktrees.remove(worktree.id).catch(() => undefined);
      }
      this.core.log.info('run.landed', { runId, merged: result.state === 'merged', core: true });
      return result.state === 'merged' ? { state: 'added', files: result.files, text: '', commit: result.commit.slice(0, 7), into: (await this.newCore.mainOf(project)) ?? '' } : { state: 'nothing', files: [], text: '' };
    }
    if (result.state === 'blocked') {
      return { state: 'blocked', files: [], text: result.text };
    }
    // Its builder works on it in its own copy, with the lock given back; with no builder on record, it is said as it is
    const gaveWay = builder ? (result.state === 'clash' ? ('clash' as const) : ('tests' as const)) : undefined;
    if (result.state === 'clash') {
      // (the clash is in its list as it is found, with the slices merged since that changed the same files; its builder
      // settles it in its own copy, after it gave way)
      const touched = await this.mergedSince(project, base, result.files);
      this.pipeline.mergeLogged(runId, 'merge', { step: 'clash', files: result.files, ...(touched?.slices.length ? { with: touched.slices.map((slice) => slice.tag) } : {}) });
      return { state: 'clash', files: result.files, text: `It changes ${result.files.length === 1 ? 'a file' : 'files'} that other work added to the project has also changed.`, ...(gaveWay ? { gaveWay } : {}) };
    }
    return { state: 'tests_failed', files: [], text: result.output.slice(-2000), ...(gaveWay ? { gaveWay } : {}) };
  }

  /** Asks Lead something in a chat of Relay's own that only looks, opened for that and closed (`askAside`): adding a project asks it what its files do not settle, and what a failing check found. */
  askLead(folder: string, text: string): Promise<string | undefined> {
    return this.leadAsks(folder, text);
  }

  /**
   * Asks an agent something in a chat of Relay's own that only looks (it may read the project's files, and change
   * nothing), opened for that and closed: never listed anywhere. Its reply, or undefined when no agent could answer.
   */
  private async askAside(deps: RuntimeDeps, folder: string, text: string): Promise<string | undefined> {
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

  /**
   * Reads a runner's usage once no reply has ended for a while (30 s) and nothing is at work: while agents work, each
   * reply's end would otherwise start a reading. Until then the figures come from what the AI tool says by itself
   * (Claude Code, with every prompt), the timer, and the reading forced when a reply is cut off by a limit.
   */
  private readUsageWhenQuiet(runnerKind: string): void {
    if (this.quietStart || this.stopping) {
      return;
    }
    clearTimeout(this.usageSoon.get(runnerKind));
    const timer = setTimeout(() => {
      this.usageSoon.delete(runnerKind);
      if (this.stopping) {
        return;
      }
      if (this.working() > 0) {
        this.readUsageWhenQuiet(runnerKind);
        return;
      }
      void this.usage.refresh(runnerKind);
    }, this.usageQuietMs);
    timer.unref?.();
    this.usageSoon.set(runnerKind, timer);
  }

  /**
   * The merge step of a slice that passed its tests and its check: merged by Relay, or, in a project that opens pull
   * requests instead (decision 6), put up as one, once. A pull request that is open is watched (`PullRequests.check`),
   * not merged here.
   */
  private mergeOrPutUp(runId: string): Promise<unknown> {
    const record = this.sliceRecords.ofRun(runId);
    const put = this.pullRequests.of(runId);
    if (put?.state === 'merged') {
      return this.landPullRequest(runId);
    }
    if (put || (record && this.pullRequestMode(record.project))) {
      return put ? Promise.resolve(put) : this.pullRequests.open(runId);
    }
    return this.land(runId);
  }

  /**
   * A slice's pull request was merged on the remote: the project's folder is brought up to date and the slice is
   * recorded as merged, by the engine's own merge of the slice's branch.
   */
  /**
   * The merge step of a slice of the new core's pipeline (`Pipeline.merging`): merged by `land`; or, in a project
   * that opens pull requests instead, its work is committed in its copy and put up as one, once. What the pipeline is
   * told: `pr_open` while it is open, `pr_closed` when it was closed without being merged, the merge's own result
   * once it was merged on the remote (`landFromRemote`), and `blocked` with why when it could not be put up.
   */
  private async landOrPutUp(runId: string): Promise<LandResult | { state: 'pr_open' | 'pr_closed'; files: string[]; text: string; number: number | null; url: string | null }> {
    const record = this.sliceRecords.ofRun(runId);
    let put = this.pullRequests.of(runId);
    if (!put && record && this.pullRequestMode(record.project)) {
      const run = this.orchestration.getRun(runId);
      const worktree = run?.worktreeId ? this.worktrees?.get(run.worktreeId) : undefined;
      if (!run || !this.worktrees || !worktree || worktree.state !== 'ready') {
        return { state: 'blocked', files: [], text: 'Its copy of the project is not there to put up as a pull request.' };
      }
      const committed = await this.worktrees.commit(worktree.id, this.fileChanges.commitMessage(runId, await this.sliceSubject(run, worktree, this.pipeline.titleOf(runId) ?? run.objective.split('\n')[0].slice(0, 120))));
      if (!committed.ok) {
        return { state: 'blocked', files: [], text: `Its work could not be committed in its own copy (${committed.detail}).` };
      }
      this.orchestration.setLanding(runId, null);
      put = await this.pullRequests.open(runId);
      if (!put) {
        // (why is on the job, said by `PullRequests` as it failed)
        return { state: 'blocked', files: [], text: ((text) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`)(this.orchestration.landingOf(runId)?.text ?? 'its pull request could not be opened') };
      }
    }
    if (!put || put.state === 'merged') {
      return this.land(runId);
    }
    const named = `pull request${put.number ? ` #${put.number}` : ''}`;
    return put.state === 'open' ? { state: 'pr_open', files: [], text: `Its ${named} is open.`, number: put.number, url: put.url } : { state: 'pr_closed', files: [], text: `its ${named} was closed without being merged`, number: put.number, url: put.url };
  }

  private landPullRequest(runId: string): Promise<LandResult> {
    // (in its turn, like any merge: `landNow` sees that its pull request is merged, and goes to `landFromRemote`)
    return this.land(runId);
  }

  /**
   * The last step of pull-request mode: the commit that holds the slice's work was made on the remote, so the project
   * folder is brought up to date FROM the remote and the slice's branch is not merged a second time (`core/update.ts`).
   * On the new core the folder is put right and moved forward by the core's own folder move; otherwise a plain
   * `git pull --ff-only`, only when nothing in the folder is uncommitted. The slice is merged at the remote's commit.
   * When it cannot be done the folder is left as it is, and why is said on the slice and in a note of Relay's.
   */
  private async landFromRemote(run: Run, worktree: Worktree, title: string, mergeCommit: string | null): Promise<LandResult> {
    const project = worktree.repoRoot;
    const remote = await remoteOf(this.gitRunner, project);
    const main = this.newCore.on(project) ? await this.newCore.mainOf(project) : undefined;
    const result: UpToDate = !remote
      ? { state: 'blocked', text: 'Its pull request was merged, but this project no longer has a remote to bring the project folder up to date from.' }
      : main && this.copiesHome
        ? await moveToRemote({ git: this.gitRunner, project, main, home: this.copiesHome, remote, mergeCommit, branch: worktree.branch, note: (note) => this.git.record({ repoRoot: project, place: 'checkout', kind: note.kind, outcome: 'note', text: note.text, detail: note.detail, ref: note.ref, runId: run.id }) })
        : await pullForward({ git: this.gitRunner, project, remote, mergeCommit });
    this.core.log.info('run.landed_from_remote', { runId: run.id, state: result.state, core: !!main });
    if (result.state === 'blocked') {
      // (said once for each reason, as a note with no buttons: the slice itself carries what can be done)
      const id = `pr-not-in:${run.id}:${createHash('sha1').update(result.text).digest('hex').slice(0, 8)}`;
      if (this.projectChats.post(project, { id, text: `"${title}": ${result.text}`, actions: [] })) {
        this.projectChats.settle(project, id, { state: 'done' });
      }
      return { state: 'blocked', files: [], text: result.text };
    }
    // (its copy holds nothing that is not in the project now: its work came in from the remote)
    await this.worktrees?.remove(worktree.id, { discard: true }).catch(() => undefined);
    const into = main ?? (await this.gitRunner.run(project, ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout.trim();
    return { state: 'added', files: result.files, text: '', commit: result.commit.slice(0, 7), into };
  }

  private reachedResetAt(runnerKind: string): number | null {
    const now = this.core.clock.now();
    const reached = this.usage.list().filter((row) => row.runnerKind === runnerKind && limitStanding(row, now) === 'reached');
    const resets = reached.map((row) => row.resetsAt ?? 0);
    return reached.length && resets.every((at) => at > 0) ? Math.max(...resets) : null;
  }

  private rememberLimitReset(runnerKind: string, resetsAt: number): void {
    this.limitsSeen.set(runnerKind, resetsAt);
    this.projectState.set(`limitResetsAt:${runnerKind}`, resetsAt);
  }

  private savedLimitReset(runnerKind: string, sessionIds: readonly string[]): number | undefined {
    const inMem = this.limitsSeen.get(runnerKind);
    const inState = this.projectState.get<number>(`limitResetsAt:${runnerKind}`);
    const onSessions = sessionIds
      .map((id) => this.journal.getSession(id))
      .map((session) => (session ? limitedOf(session)?.resetsAt : undefined))
      .filter((at): at is number => typeof at === 'number' && at > 0);
    const candidates = [inMem, typeof inState === 'number' && inState > 0 ? inState : undefined, ...onSessions].filter((at): at is number => typeof at === 'number' && at > 0);
    return candidates.length ? Math.max(...candidates) : undefined;
  }

  /** The usage limits that have stopped work, as they stand now: the one rule, `stoppedByLimit`. */
  limitStops(): LimitStop[] {
    return stoppedByLimit(
      this.journal,
      this.usage.list(),
      this.core.clock.now(),
      (kind) => this.toolNameFor(kind) ?? kind,
      (session) => {
        if (session.dispatchId === null) {
          return true;
        }
        // Keep helper sessions that an unfinished pipeline slice is actively held for usage on
        if (this.pipeline.waitingForUsage(session.id)) {
          return true;
        }
        const dispatch = this.orchestration.getDispatch(session.dispatchId);
        if (!dispatch) {
          return false;
        }
        if (dispatch.state === 'succeeded' || dispatch.state === 'failed' || dispatch.state === 'stopped' || dispatch.state === 'abandoned') {
          return false;
        }
        const task = this.orchestration.getTask(dispatch.taskId);
        const run = task ? this.orchestration.getRun(task.runId) : undefined;
        if (!run || run.state !== 'active') {
          return false;
        }
        // Exclude superseded helper dispatches when a newer dispatch exists for the same task
        const latest = this.orchestration.listDispatches(dispatch.taskId).at(-1);
        return latest?.id === dispatch.id;
      },
    );
  }

  /**
   * Carries on the chats a usage limit stopped (all of them, or those of one AI tool): each is started again where it
   * needs to be and told to carry on from where it stopped, in the same chat, so it remembers everything. Asked for
   * by the owner ("Carry on now"), and done by Relay itself once a limit that was reached has started again
   * (`carryOnWhenLimitsReset`). How many were carried on.
   */
  async carryOnAfterLimit(runnerKind?: string): Promise<number> {
    let carried = 0;
    for (const stop of this.limitStops().filter((candidate) => !runnerKind || candidate.runnerKind === runnerKind)) {
      for (const sessionId of stop.sessions) {
        // (the chat of a step of the new core's pipeline: the pipeline gives the step again in it, and nothing else is said to it)
        if (this.pipeline.carryOn(sessionId)) {
          carried += 1;
          continue;
        }
        // (a chat whose reply the limit failed is started again first, with its memory, as its Carry on does)
        const state = this.journal.getSession(sessionId)?.state;
        if ((state === 'failed' || state === 'interrupted') && !this.sessions.isLive(sessionId) && !(await this.sessions.resume(sessionId)).ok) {
          this.core.log.warn('usage.carry_on_refused', { sessionId });
          continue;
        }
        const sent = this.sessions.sendWhenLive(sessionId, { source: 'system', from: 'Relay', text: 'Your last reply was cut short because the AI tool had no allowance left. It has allowance again now. Carry on from where you stopped; do not start again.' });
        if (sent.ok) {
          carried += 1;
        } else {
          this.core.log.warn('usage.carry_on_refused', { sessionId });
        }
      }
      this.limitsSeen.delete(stop.runnerKind);
      this.projectState.set(`limitResetsAt:${stop.runnerKind}`, undefined);
    }
    if (carried) {
      this.core.log.info('usage.carried_on', { chats: carried });
    }
    return carried;
  }

  /**
   * Work a usage limit stopped starts again by itself when the limit does: looked at every minute. A limit Relay saw
   * reached, with the time it starts again, is carried on once that time has passed. One whose time the AI tool does
   * not say is the owner's to carry on, from its card.
   */
  async carryOnWhenLimitsReset(): Promise<void> {
    if (this.stopping || this.startsNothing) {
      return;
    }
    const now = this.core.clock.now();
    for (const stop of this.limitStops()) {
      if (stop.resetsAt && stop.resetsAt > now) {
        this.rememberLimitReset(stop.runnerKind, stop.resetsAt);
      } else if ((this.savedLimitReset(stop.runnerKind, stop.sessions) ?? Infinity) <= now) {
        await this.carryOnAfterLimit(stop.runnerKind);
      }
    }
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
  private get startsNothing(): boolean {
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
    if (this.quietStart) {
      return;
    }
    await Promise.all(this.runnerKinds().map((kind) => this.usage.refresh(kind, { background: true })));
  }

  /**
   * Closes idle chats to free their AI tools' memory: which, by the one rule in `sessions/idle.ts`. Never a chat in
   * the middle of work: one in charge of a job that is still open (its helpers report to it), or a helper still on
   * its task. A helper whose job is over is closed. Called every minute by the app's engine.
   */
  async trimIdle(policy: { keep?: number; maxIdleMs?: number } = {}): Promise<string[]> {
    const active = this.orchestration.listRuns().filter((run) => run.state === 'active');
    const inCharge = new Set(active.map((run) => run.coordinatorSessionId));
    const onTask = new Set<string>();
    for (const run of active) {
      for (const dispatch of this.orchestration.listRunDispatches(run.id)) {
        if (dispatch.sessionId && !isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
          onTask.add(dispatch.sessionId);
        }
      }
    }
    return this.sessions.trimIdle({
      ...policy,
      ...this.trimRules(inCharge, onTask),
    });
  }

  /** What the trim spares, keeps out of the count and takes as finished: one place, for the trim and for `warmChats`. */
  private trimRules(inCharge: ReadonlySet<string>, onTask: ReadonlySet<string>) {
    return {
      spare: (session: Session) => inCharge.has(session.id) || onTask.has(session.id),
      // (the project's own chat is not one of the five: it is closed only for sitting idle, and a message starts it again)
      kept: (session: Session) => this.projectChats.is(session.id),
      // (a helper whose step has ended is finished: a reviewer that gave its verdict is not kept warm while the job
      // goes on. Asked again, as a round 2 asks its reviewers, it is started again from its chat)
      finished: (session: Session) => !!session.parentSessionId && !onTask.has(session.id),
    };
  }

  /**
   * The chats this engine keeps warm after its own trim, for the app's one limit (`warmToClose` in src/app/warmChats.ts):
   * idle, open, not spared, not the project's own chat.
   */
  warmChats(): { id: string; lastActivity: number }[] {
    const active = this.orchestration.listRuns().filter((run) => run.state === 'active');
    const inCharge = new Set(active.map((run) => run.coordinatorSessionId));
    const onTask = new Set(active.flatMap((run) => this.orchestration.listRunDispatches(run.id).filter((dispatch) => dispatch.sessionId && !isTerminal(DISPATCH_TRANSITIONS, dispatch.state)).map((dispatch) => dispatch.sessionId as string)));
    return this.sessions
      .idleChats(this.trimRules(inCharge, onTask))
      .filter((chat) => !chat.kept && !chat.finished)
      .map((chat) => ({ id: chat.id, lastActivity: chat.lastActivity }));
  }

  /** Closes chats the app's one warm-chat limit asked this engine to close, each only if it is still idle. */
  closeWarm(ids: readonly string[]): Promise<string[]> {
    return this.sessions.closeIdle(ids);
  }

  /**
   * Removes the copies of the project that finished jobs left behind (the Health page's `leftover_copy`; about 380 MB of
   * copies from versions before 2.0 on the owner's machine): a copy that is ready, whose job ended over an hour ago, and
   * that no slice's record and no milestone stands for. A copy a record stands for (a slice stopped with its work kept,
   * one held with its work to merge) is never touched. Once, a while after start. Returns the copies removed.
   */
  async removeLeftoverCopies(): Promise<string[]> {
    if (!this.worktrees) {
      return [];
    }
    const now = this.now();
    const owned = new Set([...this.core.all<{ runId: string | null }>('SELECT run_id AS runId FROM slices').map((row) => row.runId), ...this.core.all<{ worktreeId: string | null }>('SELECT worktree_id AS worktreeId FROM milestones').map((row) => row.worktreeId)].filter((id): id is string => !!id));
    const removed: string[] = [];
    for (const copy of this.worktrees.list().filter((candidate) => candidate.state === 'ready' && this.worktrees?.ours(candidate))) {
      const run = copy.runId ? this.orchestration.getRun(copy.runId) : undefined;
      if (!run || run.state === 'active' || now - run.updatedAt < 60 * 60_000 || owned.has(run.id) || owned.has(copy.id) || this.activity.busy(run.id)) {
        continue;
      }
      const gone = await this.worktrees.remove(copy.id, { discard: true, byItself: true }).catch(() => undefined);
      if (gone?.ok) {
        removed.push(copy.id);
      }
    }
    if (removed.length) {
      this.core.log.info('worktrees.leftovers_removed', { count: removed.length });
    }
    return removed;
  }

  /**
   * Big payloads out of the chat rows (docs/plans/performance.md, "Owner's morning", item 6), once the engine has
   * started: the rows written before are moved, a batch at a time with the engine free between (`movePayloads`); the
   * files no row names any more are removed (`sweepBlobs`); and the room is given back once, at a quiet moment
   * (`reclaimSpace`: nothing written for `storeQuietMs` and no chat at work). Each start; a move cut short carries on.
   */
  async tidyPayloads(): Promise<{ moved: number; swept: number; reclaimed: 'incremental' | 'vacuumed' | 'none' | 'stopped' }> {
    this.orchestration.pruneExitedProcesses(this.core.clock.now() - 7 * 24 * 60 * 60_000);
    const blobs = this.journal.blobs;
    if (!blobs) {
      return { moved: 0, swept: 0, reclaimed: 'none' };
    }
    const stopped = () => this.stopping;
    const move = await movePayloads({ core: this.core, blobs, stopped });
    if (!move.done) {
      return { moved: move.moved, swept: 0, reclaimed: 'stopped' };
    }
    // (files are dated by the disk: real time, not the engine's clock)
    const swept = await sweepBlobs({ core: this.core, blobs, stopped, now: Date.now() });
    if (move.moved || swept) {
      this.core.log.info('store.payloads_moved', { rows: move.moved, files: move.files, swept });
    }
    // (a quiet moment: nothing written for a while, and no chat at work; looked for until there is one)
    let written = Date.now();
    const unwatch = this.core.onChange(() => (written = Date.now()));
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(10, Math.min(this.storeQuietMs, 5_000))).unref?.());
        if (this.stopping) {
          return { moved: move.moved, swept, reclaimed: 'stopped' };
        }
        if (Date.now() - written >= this.storeQuietMs && this.journal.countWorking() === 0) {
          break;
        }
      }
    } finally {
      unwatch();
    }
    const started = Date.now();
    const reclaimed = reclaimSpace(this.core);
    if (reclaimed !== 'none') {
      this.core.log.info('store.space_reclaimed', { how: reclaimed, ms: Date.now() - started });
    }
    return { moved: move.moved, swept, reclaimed };
  }

  /** Clears what usage readings left behind before they stopped leaving anything (see `pruneLeftovers`). Once, at start. */
  pruneLeftovers(): Promise<{ rows: number; records: number }> {
    return pruneLeftovers({ core: this.core, recordsHome: this.recordsHome, isLive: (id) => this.sessions.isLive(id), stopped: () => this.stopping, log: this.core.log });
  }

  /** Whether a chat, or any agent it handed work to, is still working. */
  chatBusy(sessionId: string): boolean {
    const row = this.core.get<{ busy: number }>(
      `WITH RECURSIVE tree(id, depth) AS (
         SELECT id, 0 FROM sessions WHERE id = ? AND internal = 0
         UNION ALL
         SELECT s.id, t.depth + 1 FROM sessions s JOIN tree t ON s.parent_session_id = t.id WHERE t.depth < 12 AND s.internal = 0
       )
       SELECT 1 AS busy FROM sessions WHERE id IN (SELECT id FROM tree) AND state IN ('working', 'starting') LIMIT 1`,
      sessionId,
    );
    return !!row;
  }

  /** Who each kind of AI tool says is signed in, when it has said. */
  accounts(): Record<string, { label: string | null; email: string | null; plan: string | null }> {
    return Object.fromEntries(this.signedIn);
  }

  /** What each AI tool said it offers, the last time Relay asked it (see `runners.probe`), here or in another project. */
  offered(): { name: string; options: unknown[] }[] {
    const own = this.journal
      .listInternalSessions()
      .filter((session) => Array.isArray(session.runner?.options))
      .map((session) => ({ name: session.agentName, options: session.runner?.options as unknown[], at: session.updatedAt }));
    const newest = new Map<string, { options: unknown[]; at: number }>();
    for (const entry of [...own, ...[...this.offeredElsewhere].map(([name, value]) => ({ name, ...value }))]) {
      if ((newest.get(entry.name)?.at ?? -Infinity) <= entry.at) {
        newest.set(entry.name, { options: entry.options, at: entry.at });
      }
    }
    return [...newest].map(([name, value]) => ({ name, options: value.options }));
  }

  /** When the newest reading of what the AI tools offer was made, here or in another project: -Infinity when none was. */
  offeredAt(): number {
    const own = this.journal.listInternalSessions().filter((session) => Array.isArray(session.runner?.options));
    return Math.max(-Infinity, ...own.map((session) => session.updatedAt), ...[...this.offeredElsewhere.values()].map((value) => value.at));
  }

  /** A reading another project made (see `SharedReading`): kept as this project's own, and not shared again. */
  takeReading(reading: SharedReading): void {
    if (reading.kind === 'usage') {
      // (a reading from a project still on an older Relay says nothing of being full: taken as a limit said by itself)
      this.usage.note(reading.runnerKind, reading.limits, { full: reading.full === true, shared: true });
    } else if (reading.kind === 'offered') {
      this.offeredElsewhere.set(reading.name, { options: reading.options, at: reading.at });
      this.core.emit({ table: 'sessions', op: 'update', id: `offered:${reading.name}` });
    } else {
      this.signedIn.set(reading.runnerKind, reading.account);
      this.core.emit({ table: 'sessions', op: 'update', id: `account:${reading.runnerKind}` });
    }
  }

  /** An agent changed files it may not, and Relay put them back or moved them: a Health warning, not a line in the chat. */
  private guarded(sessionId: string): void {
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

  /**
   * THE one end path for a slice's cards (docs/how-relay-works.md, "No stale state"): every card open on the slice's
   * chats is closed, whatever its kind or origin (Relay's own `coreHold` question too), with any card repeating one.
   */
  endSliceQuestions(specPath: string, why: string): number {
    const own = this.sliceQuestions.allOpenOf(specPath);
    const again = own.flatMap((asked) => this.sliceQuestions.twins(asked.sessionId, asked.item)).filter((twin) => !twin.item.payload.linkedTo);
    const withdrawn = this.sessions.withdraw([...own, ...again], why);
    // (and its helpers that stopped with a problem or were cut off: their job ended, so they are left as they are)
    for (const sessionId of this.sliceQuestions.sessionsOf(specPath)) {
      const session = this.journal.getSession(sessionId);
      if (session && (session.parentSessionId || session.dispatchId)) {
        this.settleChat(sessionId, DISMISS.helperEnded);
      }
    }
    return withdrawn;
  }

  /**
   * A chat that stopped with a problem or was cut off is left as it is: no longer asked about in "Needs you"
   * (`settledChat`), with one quiet line in it saying why. Anything that moves it on after this (a resume, a new
   * failure) makes it count again. False when it is not such a chat, or already left so.
   */
  settleChat(sessionId: string, line: string): boolean {
    const session = this.journal.getSession(sessionId);
    if (!session || (session.state !== 'failed' && session.state !== 'interrupted') || settledChat(session)) {
      return false;
    }
    this.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), settledAt: Math.max(this.core.clock.now(), session.updatedAt) } }, true);
    this.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'settled', text: line } });
    this.core.log.info('session.settled', { sessionId });
    return true;
  }

  /**
   * A card in "Needs you" dismissed (`DISMISS`). A question or a decision is the owner's alone: cancelled, and its
   * agent told "The owner dismissed this question.". A chat that stopped with a problem or was cut off is left as it is
   * (`settleChat`), by the owner or by Lead (`needs_dismiss`).
   */
  dismissNeed(input: { sessionId: string; questionId?: string; gateId?: string }, by: 'owner' | 'lead'): Outcome<{ dismissed: true }> {
    if ((input.questionId || input.gateId) && by !== 'owner') {
      return refuse('conflict', DISMISS.ownersOnly);
    }
    if (input.gateId) {
      const resolved = this.orchestrator.gateResolve('user', { gateId: input.gateId, resolution: DISMISS.answer });
      return resolved.ok ? ok({ dismissed: true }) : resolved;
    }
    if (input.questionId) {
      const dismissed = this.sessions.dismiss(input.sessionId, input.questionId);
      return dismissed.ok ? ok({ dismissed: true }) : dismissed;
    }
    return this.settleChat(input.sessionId, DISMISS.dismissed) ? ok({ dismissed: true }) : refuse('illegal_transition', 'that chat has no problem to dismiss: it is not stopped with a problem or cut off, or it was already left as it is');
  }

  /** Why a slice has ended (stopped, merged, put back to Planned, deleted), from its record; undefined while it goes on. */
  private sliceEndedWhy(specPath: string): string | undefined {
    const records = this.core.all<{ state: string; runId: string | null }>('SELECT state, run_id AS runId FROM slices WHERE spec_path = ?', specPath);
    const record = records[0];
    if (!record) {
      // (deleted: unless a job of it is still at work)
      return this.orchestration.listRuns().some((run) => run.state === 'active' && run.specPath?.replace(/\\/g, '/') === specPath) ? undefined : 'the slice was deleted';
    }
    if (records.length !== 1) {
      return undefined;
    }
    return !record.runId ? 'the slice was put back to Planned' : record.state === 'stopped' ? 'the slice was stopped' : record.state === 'done' ? 'the slice was merged' : undefined;
  }

  /**
   * A helper (a chat with a parent or a dispatch) that stopped with a problem or was cut off, whose job has ended,
   * is left as it is (`helperJobEnded`, or its slice ended). Looked at as such a chat or its job changes, and for
   * every chat at start.
   */
  private settleIfJobEnded(sessionId: string): void {
    const session = this.journal.getSession(sessionId);
    if (!session || (!session.parentSessionId && !session.dispatchId) || (session.state !== 'failed' && session.state !== 'interrupted') || settledChat(session)) {
      return;
    }
    const specPath = this.sliceQuestions.sliceOfSession(sessionId);
    if (helperJobEnded(session, (id) => this.journal.getSession(id), this.orchestration) || (specPath && this.sliceEndedWhy(specPath))) {
      this.settleChat(sessionId, DISMISS.helperEnded);
    }
  }

  /**
   * At the engine's start: the questions still open of slices that are stopped, merged or back to Planned (left by a
   * version from before they were withdrawn with their slice) are withdrawn now, as a stop does.
   */
  private withdrawStaleQuestions(): void {
    const seen = new Set<string>();
    for (const item of this.journal.allOpenQuestions()) {
      const specPath = this.sliceQuestions.sliceOfSession(item.sessionId);
      if (!specPath || seen.has(specPath)) {
        continue;
      }
      seen.add(specPath);
      // (a slice deleted with its card open: nothing is left to answer it for, unless a job of it is still at work)
      const why = this.sliceEndedWhy(specPath);
      if (why) {
        this.endSliceQuestions(specPath, why);
      }
    }
    // (and helpers that stopped with a problem or were cut off, whose job ended while Relay was closed or before this rule)
    for (const session of this.journal.listSessions()) {
      if ((session.parentSessionId || session.dispatchId) && (session.state === 'failed' || session.state === 'interrupted')) {
        this.settleIfJobEnded(session.id);
      }
    }
  }

  /**
   * At the engine's start: a check's consent card or a workflow's card that nothing waits on any more (its waiter
   * lived in memory, and Relay was closed) would do nothing when answered. It is withdrawn, with why.
   */
  private withdrawOrphanCards(): void {
    const orphans = this.journal.allOpenQuestions().filter((item) => {
      const consent = item.payload.consent as { key?: unknown; check?: unknown } | undefined;
      if (consent?.check === true) {
        return typeof consent.key !== 'string' || !this.checks.waitsOn(consent.key);
      }
      return item.payload.workflow === true && !this.workflows.waitsOn(item.itemId);
    });
    if (orphans.length) {
      this.sessions.withdraw(orphans.map((item) => ({ sessionId: item.sessionId, item })), 'Relay was closed while it waited for this answer');
    }
  }

  async start(): Promise<ReconcileReport> {
    await this.toolServer.start();
    // Usage limits that are no longer current are dropped: a store from before that rule kept a refusal for ever
    this.usage.prune();
    // Nothing half-done survives a restart (docs/how-relay-works.md, "No stale state"): a release left releasing is
    // failed, a refresh left under way is cut short, and a failure no one is reading any more is not "being read"
    this.releases.recover();
    this.product.recover(Object.keys(this.projectState.all()).filter((key) => key.startsWith('refreshed:')).map((key) => key.slice('refreshed:'.length)));
    // Chats from before chats had titles are named after what was first asked in them, once
    for (const session of this.journal.listSessions()) {
      if (typeof session.runner?.autoTitle !== 'string') {
        // (what the user first asked; for a chat Relay started itself, or a helper's, what it was first told)
        const messages = this.journal.listItems(session.id).filter((item) => item.kind === 'user_message');
        const asked = messages.find((item) => !item.payload.source) ?? messages[0];
        const title = typeof asked?.payload.text === 'string' ? titleFrom(asked.payload.text) : '';
        if (title) {
          this.journal.setRunnerInfo(session.id, { runner: { ...(session.runner ?? {}), autoTitle: title } }, true);
        }
      }
      // (and who began each chat from before that was kept: the owner, when its first message was theirs)
      const marked = this.journal.getSession(session.id) ?? session;
      if (typeof marked.runner?.byOwner !== 'boolean') {
        const first = this.journal.listItems(session.id).find((item) => item.kind === 'user_message');
        if (first) {
          this.journal.setRunnerInfo(session.id, { runner: { ...(marked.runner ?? {}), byOwner: !first.payload.source } }, true);
        }
      }
      // (and chats from before they were named by their first summary are named by it, once)
      const fresh = this.journal.getSession(session.id) ?? session;
      // (looked at once: a chat with no summary yet is named when its first one is written, by the session manager)
      if (!fresh.parentSessionId && typeof fresh.runner?.namedBySummary !== 'boolean') {
        const summary = this.journal.listItems(session.id).find((item) => item.kind === 'summary');
        const named = typeof summary?.payload.text === 'string' ? titleFromSummary(summary.payload.text) : undefined;
        this.journal.setRunnerInfo(session.id, { runner: { ...(fresh.runner ?? {}), ...(named ? { autoTitle: named } : {}), namedBySummary: !!named } }, true);
      }
    }
    const report = await this.processes.reconcile((sessionId) => !!this.journal.getSession(sessionId));
    // What a restart carries on starts agents and runners by itself. A quiet start (RELAY_NO_PROBE=1, a throwaway
    // copy for a screenshot) holds all of it, as it was, until the owner's first message (`liftQuiet`): its store may
    // be a copy of the owner's, whose chats name the owner's real agent conversations (2026-11-30: a quiet copy sent
    // "you were cut off" into them, and started a build). Held, not ended: nothing is marked cut off that was not
    // A store copied from another Relay home (its chats, its copies and its processes are that Relay's) is held the same
    // way, for the whole run: nothing is carried on, built, merged or released by itself here (2026-12-01)
    this.othersStore = !this.ownStore();
    if (this.othersStore) {
      this.core.log.warn('runtime.store_of_another_home', { home: this.relayHome });
      this.health.note({ kind: 'other_home_store', severity: 'warning', what: 'This project\'s store was made by another Relay (another RELAY_HOME): Relay carries on and starts nothing by itself here, and never ends, continues or removes what that Relay started.', count: 1, ids: [] }, this.now());
    }
    this.held = this.quietStart || this.othersStore;
    if (this.held) {
      this.core.log.info('runtime.held_quiet', {});
    } else {
      await this.carryOnAfterRestart();
    }
    // (jobs left open from before jobs were closed when over)
    this.closeFinishedJobs();
    // Slices are brought in step with what was carried on or cut off, and approved work that was never
    // merged (the window closed first) is merged now
    this.sliceRecords.start();
    // (questions left open by slices that are stopped, merged or back to Planned: withdrawn, as a stop does now)
    this.withdrawStaleQuestions();
    this.withdrawOrphanCards();
    // The new core's slices: each one not merged is looked at, and its next step done (again, when it was cut short)
    if (!this.held) {
      this.pipeline.start();
    }
    // A helper that fails or is cut off after its job ended, or whose job ends after it failed, is left as it is at once
    this.core.onChange((event) => {
      if (event.table === 'sessions' && event.sessionId) {
        this.settleIfJobEnded(event.sessionId);
      } else if (event.table === 'runs' && event.op === 'update' && this.orchestration.getRun(event.id)?.state !== 'active') {
        for (const dispatch of this.orchestration.listRunDispatches(event.id)) {
          if (dispatch.sessionId) {
            this.settleIfJobEnded(dispatch.sessionId);
          }
        }
      }
    });
    // Relay's own files written by a job are added the moment that job comes to rest
    this.core.onChange((event) => {
      if (event.table === 'sessions' || event.table === 'turns' || event.table === 'dispatches' || event.table === 'runs' || event.table === 'slices' || event.table === 'milestones') {
        this.relaySoon ??= setTimeout(() => ((this.relaySoon = undefined), void this.keepRelayFolder().catch(() => undefined)), 3000);
        this.relaySoon.unref?.();
      }
    });
    void this.keepRelayFolder().catch(() => undefined);
    this.milestones.start();
    // (the new core: a baseline that is due is run, now and every hour)
    if (!this.held) {
      this.newCore.start();
    }
    // (prune old exited process rows so the table stays bounded across long-lived stores)
    this.orchestration.pruneExitedProcesses(this.core.clock.now() - 7 * 24 * 60 * 60_000);
    // (every project with a run record or run recipe is looked at again: it may have been started or stopped while Relay was closed)
    const knownProjects = [
      ...new Set([
        ...this.openProjects(),
        ...this.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project),
        ...this.planRows.projects(),
      ]),
    ];
    void this.product.lookAgainAll(knownProjects).catch(() => undefined);
    // The full test run is timed while the project is idle, now and then (D.6): never in a slice's way
    const time = () => {
      if (this.startsNothing) {
        return;
      }
      for (const { project } of this.core.all<{ project: string }>('SELECT DISTINCT project FROM slices')) {
        void this.fullRuns.consider(project).catch(() => undefined);
      }
    };
    this.fullRunTimer = setInterval(time, 10 * 60_000);
    this.fullRunTimer.unref?.();
    // A milestone whose last slice is merged has its release prepared: looked at when a slice or plan moves, and now
    const releases = (this.releaseAll = () => {
      if (this.held) {
        return;
      }
      const projects = new Set<string>([
        ...this.core.all<{ project: string }>('SELECT DISTINCT project FROM slices').map((row) => row.project),
        ...this.planRows.projects(),
      ]);
      for (const project of projects) {
        void this.releases.sync(project).catch(() => undefined);
      }
    });
    this.core.onChange((event) => {
      if ((event.table === 'slices' || event.table === 'plan') && !this.stopping) {
        clearTimeout(this.releaseSoon);
        this.releaseSoon = setTimeout(releases, 400);
        this.releaseSoon.unref?.();
      }
    });
    releases();
    // Pull requests Relay opened are looked at every few minutes while it runs
    if (!this.held) {
      this.pullRequests.start();
    }
    // Work a usage limit stopped is carried on when the limit starts again
    this.limitTimer = setInterval(() => void this.carryOnWhenLimitsReset().catch(() => undefined), 60_000);
    this.limitTimer.unref?.();
    return report;
  }

  /**
   * The copy of the project a chat works in (`<relay home>/worktrees/<project>/<copy>`), when it works in one and no
   * other live chat works there: a browser left to launchd inside it is then this chat's (`ProcessRegistry.closeSession`).
   */
  private copyOnlyOf(sessionId: string): string | undefined {
    const cwd = this.journal.getSession(sessionId)?.cwd;
    if (!cwd || !this.copiesHome || !inside(cwd, this.copiesHome)) {
      return undefined;
    }
    const [project, copy] = nodePath.relative(nodePath.resolve(this.copiesHome), nodePath.resolve(cwd)).split(nodePath.sep);
    if (!project || !copy) {
      return undefined;
    }
    const folder = nodePath.join(this.copiesHome, project, copy);
    const shared = this.journal.listSessions().some((other) => other.id !== sessionId && this.sessions.isLive(other.id) && !!other.cwd && inside(other.cwd, folder));
    return shared ? undefined : folder;
  }

  /**
   * Whether this store is this Relay home's. Marked with the home that first opened it from this version on
   * (`relay.home`); a store from before is this home's unless every copy it records was made outside this home's copies
   * (a store copied from another home, as a throwaway Relay was given on 2026-12-01). Marked when it is this home's.
   */
  private ownStore(): boolean {
    if (this.storeOwned !== undefined) {
      return this.storeOwned;
    }
    const marked = this.projectState.get<string>('relay.home');
    if (typeof marked === 'string') {
      this.storeOwned = marked === this.relayHome;
      return this.storeOwned;
    }
    const copies = this.core.all<{ path: string }>('SELECT path FROM worktrees').map((row) => row.path);
    const home = this.copiesHome;
    this.storeOwned = !home || !copies.length || copies.some((copy) => inside(copy, home));
    if (this.storeOwned) {
      this.projectState.set('relay.home', this.relayHome);
    }
    return this.storeOwned;
  }

  /** Whether a chat is this Relay home's: marked so as its runner started, else as its store is (`ownStore`). */
  private ownsChat(session: Session): boolean {
    const home = session.runner?.home;
    return typeof home === 'string' ? home === this.relayHome : this.ownStore();
  }

  /** Whether a folder is inside a copy this store records that was made outside this home's copies: another Relay's. */
  private inOthersCopy(folder: string): boolean {
    const home = this.copiesHome;
    return !!home && this.core.all<{ path: string }>('SELECT path FROM worktrees').some((row) => !inside(row.path, home) && inside(folder, row.path));
  }

  /** Whether a folder is inside this project's copies: the folders its copies were made in, removed ones too. */
  private inOwnCopy(folder: string): boolean {
    const homes = new Set(this.core.all<{ path: string }>('SELECT path FROM worktrees').map((row) => nodePath.dirname(row.path)));
    return [...homes].some((home) => !!this.copiesHome && inside(home, this.copiesHome) && inside(folder, home));
  }

  /**
   * What was under way when Relay last stopped is carried on, or ended where it cannot be (engine start). A build,
   * check and review that was under way is picked up from its saved progress (it starts waiting on its tasks again
   * before their chats are continued); one that cannot be is ended.
   */
  private async carryOnAfterRestart(): Promise<void> {
    this.rewatchConsults();
    const running = this.orchestration.lastRecovery.loops;
    const cut = running.filter((loopId) => !(this.carryOn && this.reviewLoop.resume(loopId)));
    for (const loopId of cut) {
      this.orchestration.endLoop(loopId, 'interrupted', { reason: 'host_restart' });
    }
    // A workflow that was under way is carried on from its stage: it waits again on what it had started, before those chats are continued
    this.workflows.resume(this.carryOn);
    if (this.carryOn) {
      await this.continueAfterRestart(cut);
      this.orchestrator.restartUnconfirmed(cut);
    }
    // Work that could not be continued has no runner any more
    this.orchestrator.recover(cut);
    this.orchestration.lastRecovery = { loops: [] };
  }

  /**
   * The owner wrote in a quiet start (RELAY_NO_PROBE=1): what the start held back is done now, once, as a start
   * does it. Work cut off by the last stop is carried on (or ended where it cannot be), approved work is merged,
   * the new core's slices move on, a due baseline runs, releases and pull requests are looked at. Until then a
   * throwaway copy started for a screenshot showed the copied store as it is and started no agent by itself; nothing
   * was ended or written in its place, so the work can still be carried on.
   */
  private async liftQuiet(): Promise<void> {
    // (a store of another Relay home's stays held: what it would carry on is that Relay's)
    if (!this.held || this.stopping || this.othersStore) {
      return;
    }
    this.held = false;
    this.core.log.info('runtime.held_released', {});
    await this.carryOnAfterRestart();
    this.closeFinishedJobs();
    this.sliceRecords.sync();
    this.pipeline.start();
    this.newCore.start();
    this.releaseAll();
    this.pullRequests.start();
  }

  /**
   * Carries on after a restart that cut work off (the owner's decision of 2026-11-19): each chat that
   * was working is continued with its memory and told to pick up where it left off; chats that were
   * idle may be started again by mail. A build, check and review is picked up from its saved progress
   * with the same builder and reviewers; only one that cannot be picked up is handed back to its
   * coordinator to start again, and its workers are then not continued.
   */
  private async continueAfterRestart(cutLoops: string[]): Promise<void> {
    const { interrupted, closed } = this.journal.lastRecovery;
    // (the agents that could not be picked up again: the slices they were building have failed, cut off)
    const lost: string[] = [];
    this.sessions.markRetired(closed);
    const cutLoopRuns = new Set(cutLoops.map((loopId) => this.orchestration.getLoop(loopId)?.runId));
    await Promise.all(
      interrupted.map(async (sessionId) => {
        const session = this.journal.getSession(sessionId);
        if (!session || this.journal.isInternal(sessionId)) {
          return;
        }
        const dispatch = this.orchestrator.currentDispatch(sessionId);
        const task = dispatch && this.orchestration.getTask(dispatch.taskId);
        if (task && cutLoopRuns.has(task.runId)) {
          return;
        }
        // Its agent never got its task (it was cut off while starting), or the chat never got anything at all:
        // there is nothing to carry on. A task it never got is given to it afresh (see restartUnconfirmed).
        if (dispatch?.state === 'start_unknown' || this.journal.listTurns(sessionId).length === 0) {
          return;
        }
        // Its last reply had finished, and it was waiting on the owner (a runtime-owned question card that outlives
        // the turn): nothing was cut off. Stale ACP runner question cards (`origin !== 'runtime'`) cannot be answered
        // while the runner is not live, so only runtime-owned open questions hold back automatic restart recovery.
        if (this.journal.openQuestions(sessionId).some((q) => q.payload.origin === 'runtime')) {
          return;
        }
        const last = this.journal.listTurns(sessionId).filter((turn) => turn.state !== 'queued').at(-1);
        if (last && last.state !== 'interrupted' && !this.journal.listTurns(sessionId).some((turn) => turn.state === 'queued')) {
          return;
        }
        // Its agent was still being started for a message of the owner's when Relay went away (a new chat's first
        // message, or one to a chat that had been closed): no reply was cut off, so it is not told one was. It is
        // started, and the message that waited is sent
        if ((!last || last.state !== 'interrupted') && !dispatch && !session.parentSessionId) {
          const resumed = await this.sessions.resume(sessionId, { preserveAutoContinues: true });
          if (!resumed.ok) {
            this.core.log.warn('runtime.continue_failed', { sessionId });
            return;
          }
          this.sessions.continueQueue(sessionId);
          this.core.log.info('runtime.continued', { sessionId, dispatchId: null });
          return;
        }
        // A helper that is no longer on any task (it was given up, or handed to a fresh chat) has nothing
        // of its own to carry on: telling it to would have it redo work someone else now has
        if (session.parentSessionId && !dispatch) {
          return;
        }
        // Crash-loop cap: at most 3 automatic continuations within 5 minutes. Beyond that, set the chat aside
        // in Needs you rather than retrying a crashing session for ever.
        const now = this.core.clock.now();
        const prior = Array.isArray(session.runner?.autoContinues) ? (session.runner.autoContinues as unknown[]).filter((t): t is number => typeof t === 'number' && now - t < 5 * 60_000) : [];
        if (prior.length >= 3) {
          this.journal.upsertItem({
            sessionId,
            kind: 'notice',
            payload: {
              noticeKind: 'crash_loop',
              text: 'This chat was cut off 3 times in 5 minutes, so Relay paused it instead of retrying again. Send a message or click Resume when you want it to carry on.',
            },
          });
          this.core.log.warn('runtime.continue_capped', { sessionId, recent: prior.length });
          lost.push(sessionId);
          return;
        }
        this.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoContinues: [...prior, now] } });
        // Inspect the interrupted turn's tool calls so the resumed agent knows which step was cut off (e.g. a
        // migration or docker compose up) and verifies whether it already took effect before repeating it.
        // JournalStore.recover() transitions interrupted pending/running/in_progress tool calls to `state: 'stopped'`.
        const lastItems = last ? this.journal.listItems(sessionId).filter((item) => item.turnId === last.id) : [];
        const hadOutput = lastItems.some((item) => item.kind !== 'user_message' && item.kind !== 'notice');
        const toolCalls = lastItems.filter((item) => item.kind === 'tool_call');
        const inFlight = toolCalls.filter(
          (item) =>
            item.payload.state === 'stopped' ||
            item.payload.state === 'running' ||
            item.payload.state === 'pending' ||
            item.payload.state === 'in_progress',
        );
        const notedCalls = inFlight.slice(-5).map((item) => {
          const rawTool =
            typeof item.payload.tool === 'string' && item.payload.tool.trim()
              ? item.payload.tool.trim()
              : typeof item.payload.name === 'string' && item.payload.name.trim()
                ? item.payload.name.trim()
                : '';
          const detail =
            typeof item.payload.title === 'string' && item.payload.title.trim()
              ? item.payload.title.trim().slice(0, 120)
              : typeof item.payload.command === 'string' && item.payload.command.trim()
                ? item.payload.command.trim().slice(0, 120)
                : '';
          if (rawTool && detail && detail !== rawTool) {
            return `${rawTool} (${detail})`;
          }
          return rawTool || detail || 'tool';
        });
        const cutOffDetail = notedCalls.length
          ? `Steps that were in flight when Relay stopped: ${notedCalls.join('; ')}. Verify whether they already took effect before repeating them (for example, do not run a migration or docker compose up a second time if it already ran).`
          : !hadOutput
            ? 'Your previous turn stopped before any reply or tool call ran, so it is safe to proceed cleanly from the last message.'
            : '';
        const resumed = await this.sessions.resume(sessionId, { preserveAutoContinues: true });
        if (!resumed.ok) {
          this.core.log.warn('runtime.continue_failed', { sessionId });
          lost.push(sessionId);
          return;
        }
        this.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'continued_after_restart' } });
        // Its conversation could not be picked up (its tool started it afresh): it remembers nothing, so it is given
        // its task again, as it was first given (`workerPreamble`), with what to check before it changes anything.
        // Told only "carry on", it had to piece its task together from the inbox and git (2026-11-30)
        const run = dispatch && task && this.sessions.startedFresh(sessionId) ? this.orchestration.getRun(task.runId) : undefined;
        const ends = task ? this.orchestrator.coreStep(task.id)?.ends : undefined;
        this.sessions.send(sessionId, {
          source: 'system',
          from: 'Relay',
          text: run && dispatch && task
            ? [
                '[restart] You were cut off',
                '',
                'Relay was restarted while you were working, and your earlier conversation could not be picked up again, so you do not remember it. Here is the task you were given. What you had already done is still in the files (they are as you left them): check it first (git status, git diff), then carry on from there. Do not start again from the beginning.',
                ...(cutOffDetail ? ['', cutOffDetail] : []),
                '',
                workerPreamble({ run, task, dispatch, coordinator: this.journal.getSession(run.coordinatorSessionId)?.agentName ?? 'Lead', followUp: false, ends }),
              ].join('\n')
            : [
                '[restart] You were cut off',
                ...(dispatch && task ? [`run: ${task.runId}`, `task: ${task.id}`, `dispatch: ${dispatch.id}`] : []),
                '',
                'Relay was restarted while you were working, so your last reply was cut off part-way. Check what you had already done (the files are as you left them), then carry on from there. Do not start again from the beginning.',
                ...(cutOffDetail ? ['', cutOffDetail] : []),
                // (a step of the new core's pipeline ends as it was told at first: with its reply, or its one verdict)
                ...(dispatch && task ? [ends === 'turn' ? 'When you are done, simply end your reply: there is nothing you have to report.' : ends === 'verdict' ? 'End with ONE call of the `verdict` tool, then end your reply.' : `When you are done, report with report_done (task "${task.id}", dispatch "${dispatch.id}"), exactly once.`] : []),
              ].join('\n'),
        });
        this.sessions.continueQueue(sessionId);
        this.core.log.info('runtime.continued', { sessionId, dispatchId: dispatch?.id ?? null });
      }),
    );
    // A chat that was resting while its helpers worked was closed by the restart. Its helpers carry
    // on, so it is started again now, to be there when they report: a chat in charge of running
    // work must not read as closed. (If it cannot be started, their report still starts it later.)
    const cut = new Set(cutLoops);
    const inCharge = new Set(
      this.orchestration
        .listRuns()
        .filter((run) => run.state === 'active')
        // (a slice of the new core is followed by its pipeline, not by its chat: nobody reports to that chat, so it is
        // not started for it. Starting it held the whole start back by 20 seconds after a crash, 2026-11-29)
        .filter((run) => !this.pipeline.ownsRun(run.id))
        .filter((run) => this.activity.busy(run.id, cut))
        .map((run) => run.coordinatorSessionId),
    );
    await Promise.all(
      closed
        .filter((sessionId) => inCharge.has(sessionId) && !this.sessions.isLive(sessionId) && !this.journal.isInternal(sessionId))
        .map(async (sessionId) => {
          const resumed = await this.sessions.resume(sessionId);
          this.core.log[resumed.ok ? 'info' : 'warn'](resumed.ok ? 'runtime.woken_for_helpers' : 'runtime.wake_failed', { sessionId });
          if (!resumed.ok) {
            lost.push(sessionId);
          }
        }),
    );
    await this.cutOffSlices(lost);
  }

  /**
   * A slice whose build had an agent that could not be picked up again after a restart has failed, cut off: its job is
   * stopped where it stands (its work stays in its copy) and its record says so, so it is never left stuck as "being
   * built". Its next build carries on in that copy; the first is started by Relay itself (PlanService).
   */
  private async cutOffSlices(lost: string[]): Promise<void> {
    const runs = new Set<string>();
    for (const sessionId of lost) {
      const dispatch = this.orchestrator.currentDispatch(sessionId);
      const runId = (dispatch && this.orchestration.getTask(dispatch.taskId)?.runId) ?? this.orchestration.listRuns().find((run) => run.coordinatorSessionId === sessionId && run.state === 'active')?.id;
      if (runId) {
        runs.add(runId);
      }
    }
    for (const runId of runs) {
      const run = this.orchestration.getRun(runId);
      const record = run?.specPath ? this.sliceRecords.forRun(runId) : undefined;
      if (!run || run.state !== 'active' || !record) {
        continue;
      }
      // (a slice of the new core is not cut off: its pipeline gives the step to an agent again)
      if (this.pipeline.ownsRun(runId)) {
        continue;
      }
      this.sliceRecords.cutOff(record.project, record.specPath, runId);
      await this.orchestrator.stopRun(runId);
      this.core.log.warn('slice.cut_off', { runId, specPath: record.specPath });
    }
  }

  /** Where the agent tools are served, and the secret for it. For the MCP server processes only. */
  get toolEndpoint(): { url: string; token: string } {
    return { url: this.toolServer.url, token: this.toolServer.token };
  }

  /** Closes every live session and its processes, then the store. */
  async shutdown(): Promise<void> {
    await this.freeze();
    this.close();
  }

  /**
   * Everything under way is left exactly as it stands, as on quitting (the next start carries it on), with the store
   * still open: what quitting does, and what a project being removed from Relay does before its copies go.
   */
  async freeze(): Promise<void> {
    this.stopping = true;
    this.refresh.stop();
    this.usageSoon.forEach((timer) => clearTimeout(timer));
    this.usageSoon.clear();
    this.upkeep.stop();
    this.sliceRecords.stop();
    this.pipeline.stop();
    this.newCore.stop();
    clearTimeout(this.relaySoon);
    clearInterval(this.fullRunTimer);
    clearInterval(this.limitTimer);
    clearTimeout(this.releaseSoon);
    this.pullRequests.stop();
    this.milestones.stop();
    this.toolServer.stop();
    // Work under way is not ended, it is left exactly as it stands: the loops and workflows stop
    // driving, the runners are ended without a word written, and the next start carries everything
    // on as it does after a crash. Nothing here may read as "the user stopped it" or "it failed".
    this.reviewLoop.stopDriving();
    this.workflows.cancelWaiting();
    this.checks.cancelWaiting();
    this.commands.abortAll?.();
    await this.sessions.freezeAll();
    // (what the procedures were in the middle of gets a moment to notice and step back)
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  get schemaVersion(): number {
    return this.core.schemaVersion;
  }

  close(): void {
    this.stopping = true;
    this.processes.stop();
    this.refresh.stop();
    this.usageSoon.forEach((timer) => clearTimeout(timer));
    this.usageSoon.clear();
    this.upkeep.stop();
    this.sliceRecords.stop();
    this.pipeline.stop();
    this.newCore.stop();
    clearTimeout(this.relaySoon);
    clearInterval(this.fullRunTimer);
    clearInterval(this.limitTimer);
    clearTimeout(this.releaseSoon);
    this.pullRequests.stop();
    this.milestones.stop();
    this.toolServer.stop();
    this.core.close();
  }
}

/** What an agent is asked when the project's own rule refuses a commit message of Relay's. */
function rewordAsk(message: string, refusal: string): string {
  return [
    "Relay is about to commit in this project, and the project's own rule for commit messages (its commit-msg hook) refuses the message it would use. Write a message that follows the rule and says the same thing.",
    'You may read the files that define the rule (the hook, and any script it runs). Change nothing.',
    `The message:\n${message}`,
    `What the rule said:\n${refusal}`,
    'Reply with the commit message only, as one line, and nothing else: no quotes, no explanation.',
  ].join('\n\n');
}

/** What an agent is asked when the command Relay had for a project's tests could not start on this computer. */
function findCheckAsk(command: string, output: string, linked: string[]): string {
  return [
    `Relay runs this project's tests before it adds a job's work to it. The command it had, \`${command}\`, could not even start on this computer:`,
    `\`\`\`\n${output.trim().slice(-1500)}\n\`\`\``,
    "Find the command this project's developers run to test their changes on this computer: read its Makefile, package scripts, README, AGENTS.md or contributing notes, and its CI settings. Prefer one that tests what changed over one that tests everything, and one that only needs what this computer has (look at what is installed in the project folder, and use the project's own way of running tools it does not install, such as a container). Change nothing.",
    `Relay runs it from the top of a separate copy of the project (a git worktree made from its last commit), where files git ignores are missing. The environment variable RELAY_PROJECT is set to this folder, so the command can use a tool the project keeps here, git-ignored, through it (for example \`make test PYTHON=$RELAY_PROJECT/.venv/bin/python\`). Prefer that. Relay can also link an ignored folder into the copy (it links ${linked.length ? linked.map((entry) => `\`${entry}\``).join(', ') : 'nothing'} now), but a link can break tests that ask git about the paths inside it: name one only when the command cannot work without the folder inside the copy.`,
    'Reply with exactly two lines and nothing else:',
    'check-command: <the command>',
    'link: <ignored folders it must have inside the copy, comma separated, or none>',
    "If nothing runs this project's tests on this computer, reply with: check-command: none",
  ].join('\n\n');
}

/** The command (and the folders to link for it) in an agent's reply to `findCheckAsk`; undefined when it found none. */
export function checkFoundIn(reply: string): { command: string; link: string[] } | undefined {
  const value = (key: string) => [...reply.matchAll(new RegExp(`^\\W*${key}\\s*:\\s*(.+)$`, 'gim'))].at(-1)?.[1].trim().replace(/^[`"']+|[`"']+$/g, '').trim();
  const command = value('check-command');
  // (none, or the reply's copy of the question's own placeholder)
  if (!command || /^none\.?$/i.test(command) || /^<.*>$/.test(command)) {
    return undefined;
  }
  const link = (value('link') ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^[`"']+|[`"']+$/g, '').replace(/\/+$/, ''))
    .filter((entry) => entry && !/^none\.?$/i.test(entry) && !/^<.*>$/.test(entry));
  return { command, link };
}

/** The one line of a commit message in an agent's reply: its last line that is not empty, without quotes or code marks. */
export function commitLineOf(reply: string): string | undefined {
  const lines = reply
    .split('\n')
    .map((line) => line.trim().replace(/^```\w*$/, '').replace(/^[`"']+|[`"']+$/g, '').trim())
    .filter(Boolean);
  return lines.at(-1);
}

/** Canonicalized path for comparing project folders across symlinks (e.g. /var vs /private/var on macOS). */
function realPath(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return nodePath.resolve(folder);
  }
}
