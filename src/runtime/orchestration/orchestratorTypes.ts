import type { TaskKnowledge } from './knowledge';
import type { Session } from '../../shared/contracts/journal';
import type { Dispatch, DispatchOutcome, Message, MessageType, Run, Task } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { VerdictFinding } from '../../shared/findingKinds';
import type { Tier } from '../review/risk';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import type { SessionManager, SessionRoute } from '../sessions/SessionManager';
import type { SliceQuestions } from '../slices/SliceQuestions';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import type { Outcome, RuntimeLog } from '../store/StoreCore';
import type { WorktreeChoice } from '../worktrees/RunFolders';

export interface OrchestratorLimits {
  /** How deep workers may start workers: 1 lets a coordinator's workers start none. */
  maxDepth: number;
  /** Workers running at once in one run. */
  maxParallel: number;
}

export interface OrchestratorDeps {
  journal: JournalStore;
  store: OrchestrationStore;
  sessions: SessionManager;
  processes: ProcessRegistry;
  log: RuntimeLog;
  agents(): AgentInfo[];
  /** The folder a worker runs in: the coordinator's own, or a new worktree for the run (phase 5). */
  folderFor?(input: { run: Run; task: Task; coordinator: Session; worktree: WorktreeChoice }): Promise<{ cwd: string; worktreeId: string | null }>;
  /** Jobs' own copies of the project, to say where a job's work is. */
  worktrees?: { get(id: string): { path: string; state: string } | undefined };
  limits?: Partial<OrchestratorLimits>;
  /** The knowledge that fits a task, found by the host's resolver from the task's words and the files it names. */
  knowledgeForTask?(input: { session: Session; taskText: string; role: string; folder: string }): Promise<TaskKnowledge[]>;
  /** Which slice a question is about, and the question a slice's job has open (`SliceQuestions`). */
  questions?: Pick<SliceQuestions, 'repeats'>;
  /** A slice's title, by its plan's path, for telling which slice a question names. */
  titleOf?(specPath: string): string | undefined;
}

export type Reply = Outcome<Record<string, unknown>>;

/** How a task a runtime procedure is waiting on came to rest. */
export type TaskEvent =
  | { kind: 'reported'; outcome: DispatchOutcome; summary: string; files: string[]; verdict?: Verdict; dispatchId: string; sessionId: string }
  | { kind: 'ended'; reason: string };

/** A reviewer's verdict: approved, approved with small fixes the builder makes without another check, or changes needed. */
export type Verdict = 'approved' | 'approved_with_fixes' | 'changes_needed';

/** What a report adds for a check (D.3, D.5): the tests that prove the checks, the points raised, the builder's answers and the reviewer's rulings. Kept on the task's result. */
export interface ReportedProof {
  covers?: { item: number; test: string; reused: boolean }[];
  findings?: VerdictFinding[];
  answers?: { finding: number; answer: 'fixed' | 'disputed'; why?: string }[];
  rulings?: { finding: number; state: 'fixed' | 'dropped' | 'open'; why?: string }[];
  /** For a slice's build: what it does now, in one sentence for the owner (stage 5, the done card's "Does now"). */
  doesNow?: string;
  /** For a check that does not approve: what is still wrong, in one plain sentence for the owner (the `verdict` tool's `plain`). */
  plain?: string;
}

/**
 * A step of the new core's pipeline given to an agent (docs/plans/relay-core.md, rule 3: agents only produce content).
 * `ends` says how Relay knows it is over: 'turn', the agent's reply ending is the signal and nothing has to be reported
 * (a builder); 'verdict', it ends with one call of the `verdict` tool, and a reply that ends without one is simply a
 * reply with no verdict (a reviewer). `step` is the pipeline's own name for the step, kept with the task so that a
 * step begun before a crash is found again and never given twice.
 */
export interface CoreStep {
  ends: 'turn' | 'verdict';
  step: string;
}

/** Mail of these types starts a turn in a session whose turn has ended. `status` only waits to be read. */
export const WAKES: ReadonlySet<MessageType> = new Set(['dispatch', 'worker_done', 'question', 'answer', 'escalation', 'decision_gate']);

/** The members of `Orchestrator` the functions moved out of it reach (orchestratorRecover, orchestratorRuns, orchestratorWorkers, orchestratorMail, orchestratorQuestions, orchestratorTurns). */
export interface OrchestratorHost {
  readonly nudged: Set<string>;
  currentDispatch(sessionId: string): Dispatch | undefined;
  reportDone(caller: string, input: { taskId: string; dispatchId: string; outcome: DispatchOutcome; summary: string; files?: string[]; changes?: { file: string; why: string }[]; verdict?: Verdict } & ReportedProof): Reply;
  readonly deps: OrchestratorDeps;
  later(work: Promise<unknown>): void;
  launch(run: Run, task: Task, dispatch: Dispatch, worktree: WorktreeChoice, reuse: Session | undefined, firstTime?: boolean): Promise<void>;
  activeDispatches(runId: string): Dispatch[];
  send(input: { runId: string; from: string; to: string; type: MessageType; subject: string; body: string; payload?: Record<string, unknown> | null; threadId?: string | null }): Message;
  notify(taskId: string, event: TaskEvent): boolean;
  isWaiting(sessionId: string, dispatch: Dispatch): boolean;
  readonly limits: OrchestratorLimits;
  readonly observers: Map<string, (event: TaskEvent) => void>;
  readonly landing: Set<string>;
  readonly rivals: Map<string, { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] }>;
  observe(taskId: string): Promise<TaskEvent>;
  coreStep(taskId: string): CoreStep | undefined;
  deliver(message: Message): Promise<void>;
  stopDispatch(dispatchId: string, how: { closeSession: boolean; taskTo: 'ready' | 'failed' }): Promise<void>;
  readyTasks(runId: string): void;
  activeRunOf(caller: string, runId: string): Outcome<Run>;
  depthOf(session: Session): number;
  workerStart(caller: string, input: { taskId: string; agent: string; worktree?: WorktreeChoice; sessionId?: string; byRelay?: boolean; whileMerging?: boolean }): Reply;
  mayGive(caller: string, agent: string): Outcome<true>;
  inItsCopy(run: Run): string;
  dispatchOf(sessionId: string): { dispatch: Dispatch; task: Task; run: Run } | undefined;
  resolveRecipient(caller: string, to: string): { sessionId: string; runId: string; payload: Record<string, unknown> } | undefined;
  nameOf(address: string): string;
}
