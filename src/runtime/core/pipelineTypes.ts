import type { Session } from '../../shared/contracts/journal';
import type { Run } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { SliceRecord } from '../../shared/contracts/slices';
import type { Worktree } from '../../shared/contracts/worktrees';
import type { Changes } from '../changes/Changes';
import type { Checks } from '../checks/Checks';
import type { GitRunner } from '../git/Git';
import type { Orchestrator } from '../orchestration/Orchestrator';
import type { RiskRules, Tier } from '../review/risk';
import type { SessionManager, SessionRoute } from '../sessions/SessionManager';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';
import type { Worktrees } from '../worktrees/Worktrees';
import type { NewCore } from './NewCore';
import type { LogData, LogEvent, LogKind, SliceLog } from './sliceLog';
import type { TestSlots } from './testSlots';

export interface PipelineInput {
  runId: string;
  title: string;
  /** The whole build task. */
  spec: string;
  builder: string;
  reviewers: { agent: string }[];
  lanes?: string[];
  specPath: string;
}

export interface PipelineDeps {
  core: StoreCore;
  store: OrchestrationStore;
  journal: JournalStore;
  orchestrator: Orchestrator;
  sessions: SessionManager;
  checks: Checks;
  changes: Changes;
  git: GitRunner;
  worktrees: Worktrees | undefined;
  newCore: NewCore;
  log: RuntimeLog;
  agents(): AgentInfo[];
  /** The slice's record (what today's screens read), by its id and by its job. */
  slice(sliceId: string): SliceRecord | undefined;
  /** Makes sure the job's slice has its record, and returns it. */
  attach(run: Run): SliceRecord | undefined;
  /** Brings the records' `state` column in step with the event list (see `shownAs`). */
  sync(): void;
  /**
   * The merge of stage 1 (`Runtime.land`, which is `landCore` for these projects). In a project that opens pull
   * requests instead of merging (decision 6) its work is put up as one, once: `pr_open` while that is open,
   * `pr_closed` when it was closed without being merged; merged on the remote, the folder is brought up to date from
   * there and it is `added` like any merge.
   */
  land(runId: string): Promise<{ state: string; files: string[]; text: string; tried?: { agent: string; said: string }[]; number?: number | null; url?: string | null; /** It let go of the merge lock: its merged result failed twice, or a clash needs its builder. It goes back to its own copy (`giveWay`). */ gaveWay?: 'tests' | 'clash' }>;
  /** The app-wide test slots (`TestSlots`): every run of the project's tests Relay makes takes one. Without it, runs are not held back. */
  testSlots?: TestSlots;
  /** A job's slice as a line names it ("M2 11"), for what another run waiting on its tests says. */
  nameOf?(runId: string): string | undefined;
  /** What Relay did in the project folder by itself for a job's merge, since a time: outside changes committed, the folder put right. One sentence each. */
  folderNotes?(runId: string, since: number): string[];
  /** Whether a chat is still stopped by a usage limit with nothing else to run on (the one rule, `stoppedByLimit`). */
  usageOut?(sessionId: string): boolean;
  /** What it does now, kept on its record for the done card. */
  saidDoesNow(sliceId: string, text: string): void;
  /** It was put back to Planned: its record no longer stands for a build (it reads as Planned until it is built again). */
  putBack?(sliceId: string): void;
  tiered(runId: string, tier: Tier): void;
  /** What the slice's plan says of it. */
  planOf?(cwd: string, specPath: string): { title?: string; outcome?: string } | undefined;
  riskRules?(project: string): RiskRules;
  requiredReviewersFor?(files: string[], folder: string): { agent: string; reason: string }[];
  /** Where a new chat for an agent runs (the existing routing): asked with `step: 'fix'` for the small fixes after an approval, which only the Fast tier answers. */
  routeFor?(agentName: string, need: { step?: 'build' | 'fix' }): SessionRoute | undefined;
  /** What an agent runs on next when it is out of allowance (the existing routing). */
  fallbackFor?(session: Session, tried?: { runner: string; model?: string }[]): (SessionRoute & { from?: { runner: string; model?: string } }) | undefined;
  /** How often every unfinished slice is looked at again as a safety net, how long an agent may sit idle on its step, how long before something blocked is tried again. */
  timing?: { tickMs?: number; staleMs?: number; retryMs?: number; /** How long an agent's question to Lead may go unanswered, with Lead's chat at rest, before Relay answers in its place. */ answerMs?: number; /** How long an agent may be in the middle of a reply with nothing written in its chat before Relay stops the reply and gives the step again. */ silentMs?: number };
}

/** A crash, as a test injects one: thrown at a named point of a step, as if Relay had died there. */
export class Crash extends Error {}

/** Everything `once` needs of a slice, read fresh each time. */
export interface At {
  sliceId: string;
  events: LogEvent[];
  record: SliceRecord;
  run: Run;
  begun: LogEvent<'begun'>;
  project: string;
  copy: Worktree | undefined;
}

/** What the pipeline's step modules reach of a `Pipeline` (it grows as step groups leave the class). */
export interface PipelineHost {
  readonly deps: PipelineDeps;
  readonly log: SliceLog;
  readonly stopped: boolean;
  readonly idleSince: Map<string, number>;
  readonly askedSince: Map<string, number>;
  readonly quietSince: Map<string, { mark: string; since: number }>;
  readonly replanTurns: Map<string, string>;
  readonly triedAt: Map<string, number>;
  readonly triedRoutes: Map<string, { runner: string; model?: string }[]>;
  advance(sliceId: string): Promise<void>;
  clearTriedFor(sliceId: string): void;
  clearSliceLimits(events: readonly LogEvent[]): void;
  ownsRun(runId: string): boolean;
  titleOf(runId: string): string | undefined;
  add<K extends LogKind>(at: Pick<At, 'sliceId' | 'run'>, kind: K, data: LogData[K]): LogEvent<K>;
  at(point: string, sliceId: string): void;
  poke(sliceId: string, inMs?: number): void;
  inTestSlot<T>(runId: string, work: () => Promise<T>): Promise<T>;
  watch(at: At, open: LogEvent<'agent_started'>): Promise<boolean>;
  askReplan(at: At, why: string): Promise<boolean>;
  askOwner(at: At, text: string, tried: string[], go?: { again?: 'replan'; label?: string; why?: string; declined?: true }): boolean | Promise<boolean>;
  exempt(at: At): boolean;
  holdForBaseline(at: At, text: string): boolean;
  holdForUsage(at: At, agent: string, sessionId: string | undefined): boolean | Promise<boolean>;
  holdToRetry(at: At, text: string): boolean;
  pickFallback(scopeKey: string, session: Session, commit: boolean): SessionRoute | undefined;
}
