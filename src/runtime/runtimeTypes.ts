// The runtime's shared types, kept apart from Runtime.ts. Types only: nothing here imports Runtime.ts at run time.
import type { Proposal } from '../shared/contracts/runtimeApi';
import { type UpkeepHost } from './knowledge/Upkeep';
import type { TaskKnowledge } from './orchestration/knowledge';
import { type AgentInfo, type RuntimeParams, type RuntimeRequestName, type RuntimeResult } from '../shared/contracts/runtimeApi';
import { type RecoveryCounts } from './store/JournalStore';
import { type OrchestrationRecoveryCounts } from './store/OrchestrationStore';
import { type Clock, type IdSource, type Outcome, type RuntimeLog } from './store/StoreCore';
import { type ProcessInspector, type ProcessSpawner } from './processes/ProcessSpawner';
import type { McpServerSpec, RunnerLaunch } from './runners/RunnerAdapter';
import { type AgentSettings, type NextRoute, type SessionRoute } from './sessions/SessionManager';
import { type RiskRules, type Tier } from './review/risk';
import { type CommandRunner } from './commands/CommandRunner';
import type { TestSlots } from './core/testSlots';
import { type RoadmapMilestone } from './slices/Milestones';
import type { UsageLimit } from '../shared/contracts/usage';
import { type OrchestratorLimits } from './orchestration/Orchestrator';
import { type KnowledgePack } from './orchestration/tools';
import { type GitRunner } from './git/Git';
import type { Session } from '../shared/contracts/journal';
import { type Exec } from './release/PullRequests';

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
  nextRouteFor?(session: Session, tried?: { runner: string; model?: string }[], canUse?: (runner: string, runnerKind: string) => boolean): NextRoute | undefined;
  /** Where a chat runs when the owner picks another AI tool for it in its picker. */
  routeTo?(session: Session, runner: string, model: string | undefined): SessionRoute | undefined;
  /** Where a new chat for an agent should run, when not simply on its own AI tool and model (fallbacks, a rival model family). */
  routeFor?(agentName: string, need: { differFromSession?: string; secondOpinion?: boolean; /** The size of the check it is part of, for a reviewer (D.7: its effort follows it). */ tier?: Tier; /** The review round (1 = initial check, 2+ = re-check of prior findings). */ round?: number; /** A builder's turn: `fix` is the small fixes after an approval (the Fast tier, when the tiers are set). */ step?: 'build' | 'fix'; /** Whether the chat can use an AI tool: one it cannot is never picked, and the pick says why it was skipped. */ canUse?: (runner: string, runnerKind: string) => boolean }): SessionRoute | undefined;
  mcpServersFor?(session: Session): McpServerSpec[];
  clientInfo?: { name: string; version: string };
  /** The knowledge packs that concern a session's agent (brief, section 12). */
  knowledgeFor?(session: Session): KnowledgePack[];
  /** A slice's acceptance items and the ruling on a verifier's claims about them. */
  acceptance?: {
    /** The spec's acceptance items, with the fingerprint of the spec they belong to; undefined when the spec has none. */
    items(input: { root: string; specPath: string }): { spec: string; items: { n: number; text: string; /** Its id, which stays the same while its words are edited. */ id?: string; /** The kind of proof it asks for, in words ("tests"), when it names one. */ proof?: string }[] } | undefined;
    /** The tasks of the spec's plan, in order, when it lists any. */
    tasks?(input: { root: string; specPath: string }): string[];
  };
  /** Writes an accepted suggestion to the knowledge files. Returns what went wrong, or null. */
  applyProposal?(proposal: Proposal): Promise<string | null>;
  /** The projects open in the window (their main folders), whose `.relay/` Relay keeps committed. */
  projects?(): string[];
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

export type Answer<T> = T | undefined | Outcome<T> | Outcome<unknown>;
export type Handlers = { [K in RuntimeRequestName]: (params: RuntimeParams<K>) => Answer<RuntimeResult<K>> | Promise<Answer<RuntimeResult<K>>> };

/** Said when something asks to rename, finish or delete the project's own chat. */
export const KEPT_CHAT = 'This is the project\'s own chat with the agent in charge. It is kept: it cannot be renamed, marked done or deleted.';

export const isOutcome = (value: unknown): value is Outcome<unknown> => typeof value === 'object' && value !== null && typeof (value as { ok?: unknown }).ok === 'boolean';

/** How adding a job's work went. `carried`: the user's own changes that were put back on top of it; `setAside`: ones kept in git's stash to be brought back. */
export type LandResult = { state: 'added' | 'nothing' | 'clash' | 'tests_failed' | 'refused' | 'blocked' | 'in_the_way'; files: string[]; text: string; /** A slice of the pipeline let go of the merge lock: its merged result failed twice, or a clash needs its builder. It goes back to its own copy, and nothing is recorded against its merge (`Pipeline.giveWay`). */ gaveWay?: 'tests' | 'clash'; carried?: string[]; setAside?: { stash: string; label: string; files: string[] }; /** The merge it made, and the branch it went into. */ commit?: string; into?: string; /** What an agent tried when its tests failed on the combined work, before the owner was asked. */ tried?: { agent: string; said: string }[] };
