import type { Proposal } from '../../shared/contracts/runtimeApi';
import type {
  Check,
  CheckState,
  Dispatch,
  DispatchOutcome,
  DispatchState,
  Gate,
  Loop,
  LoopState,
  KnowledgeDelivery,
  Message,
  MessageType,
  ProcessRecord,
  ProcessState,
  Review,
  ReviewFinding,
  Run,
  RunState,
  Task,
  TaskRole,
  TaskState,
} from '../../shared/contracts/orchestration';
import type { Outcome, StoreCore } from './StoreCore';
import {
  CHECK_COLUMNS,
  DISPATCH_COLUMNS,
  GATE_COLUMNS,
  LOOP_COLUMNS,
  MESSAGE_COLUMNS,
  PROCESS_COLUMNS,
  REVIEW_COLUMNS,
  RUN_COLUMNS,
  TASK_COLUMNS,
  toGate,
  toMessage,
  toTask,
  type GateRow,
  type Json,
  type MessageRow,
  type TaskRow,
} from './orchestrationRows';
import * as runs from './orchestrationRuns';
import * as mail from './orchestrationMail';
import * as checks from './orchestrationChecks';
import * as processes from './orchestrationProcesses';
import type { OrchestrationRecoveryCounts } from './orchestrationProcesses';

export type { OrchestrationStoreHost } from './orchestrationRows';

/** How adding a job's work to the project went (see `Runtime.land`). */
export type RunLanding = { state: 'waiting' | 'adding' | 'clash' | 'tests_failed' | 'refused' | 'blocked' | 'in_the_way'; files: string[]; text: string; /** What an agent tried before the owner was asked, when its tests failed on the combined work. */ tried?: { agent: string; said: string }[] };

export type { OrchestrationRecoveryCounts } from './orchestrationProcesses';

/** Runs, tasks, dispatches, mail, gates and the evidence a receipt is built from (brief, section 7.2). */
export class OrchestrationStore {
  /** The loops the last `recover` found running, which no longer have anything driving them. */
  lastRecovery: { loops: string[] } = { loops: [] };

  constructor(readonly core: StoreCore) {}

  // Runs

  createRun(input: { id?: string; objective: string; coordinatorSessionId: string; specPath?: string | null; worktreeId?: string | null }): Run {
    return runs.createRun(this, input);
  }

  getRun(id: string): Run | undefined {
    return this.core.get<Run>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`, id);
  }

  listRuns(): Run[] {
    return this.core.all<Run>(`SELECT ${RUN_COLUMNS} FROM runs ORDER BY created_at, rowid`);
  }

  /** Records the worktree made for a run. */
  setRunWorktree(id: string, worktreeId: string): void {
    runs.setRunWorktree(this, id, worktreeId);
  }

  setRunState(id: string, to: RunState): Outcome<Run> {
    return runs.setRunState(this, id, to);
  }

  /** How adding the job's work to the project went, when it was tried and has not simply succeeded; null when it has not been tried, or it is in. */
  landingOf(runId: string): RunLanding | null {
    const row = this.core.get<{ landingJson: string | null }>('SELECT landing_json AS landingJson FROM runs WHERE id = ?', runId);
    return row?.landingJson ? (JSON.parse(row.landingJson) as RunLanding) : null;
  }

  /** When the job's work was added to the project; null when it has not been. */
  landedAt(runId: string): number | null {
    return this.core.get<{ landedAt: number | null }>('SELECT landed_at AS landedAt FROM runs WHERE id = ?', runId)?.landedAt ?? null;
  }

  setLanding(runId: string, landing: RunLanding | null): void {
    this.core.run('UPDATE runs SET landing_json = ?, updated_at = ? WHERE id = ?', landing ? JSON.stringify(landing) : null, this.core.clock.now(), runId);
    this.core.emit({ table: 'runs', op: 'update', id: runId, runId });
  }

  /** The job's work is in the project: recorded, and the job is completed. */
  markLanded(runId: string): void {
    runs.markLanded(this, runId);
  }

  // Tasks

  createTask(input: { id?: string; runId: string; title: string; spec: string; role: TaskRole; dependsOn?: string[] }): Task {
    return runs.createTask(this, input);
  }

  getTask(id: string): Task | undefined {
    const row = this.core.get<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
    return row && toTask(row);
  }

  /** How a task's agent is to be started, saved so a restart starts it the same way. */
  setTaskOptions(taskId: string, options: Json): void {
    this.core.run('UPDATE tasks SET options_json = ? WHERE id = ?', JSON.stringify(options), taskId);
  }

  taskOptions(taskId: string): Json | undefined {
    const row = this.core.get<{ optionsJson: string | null }>('SELECT options_json AS optionsJson FROM tasks WHERE id = ?', taskId);
    return row?.optionsJson ? (JSON.parse(row.optionsJson) as Json) : undefined;
  }

  listTasks(runId: string): Task[] {
    return this.core.all<TaskRow>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE run_id = ? ORDER BY created_at, rowid`, runId).map(toTask);
  }

  setTaskState(id: string, to: TaskState, detail: { result?: Json } = {}): Outcome<Task> {
    return runs.setTaskState(this, id, to, detail);
  }

  // Dispatches

  /**
   * Records one attempt at a task. Refused while an earlier attempt at the same task has not reached
   * a terminal state: a task has at most one active dispatch.
   */
  createDispatch(input: { id?: string; taskId: string; agentName: string; sessionId?: string | null; worktreeId?: string | null }): Outcome<Dispatch> {
    return runs.createDispatch(this, input);
  }

  getDispatch(id: string): Dispatch | undefined {
    return this.core.get<Dispatch>(`SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE id = ?`, id);
  }

  listDispatches(taskId: string): Dispatch[] {
    return this.core.all<Dispatch>(`SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE task_id = ? ORDER BY attempt`, taskId);
  }

  listRunDispatches(runId: string): Dispatch[] {
    return runs.listRunDispatches(this, runId);
  }

  runsWithDispatches(runIds: readonly string[]): Map<string, { coordinatorSessionId: string; dispatches: Dispatch[] }> {
    return runs.runsWithDispatches(this, runIds);
  }

  setDispatchState(id: string, to: DispatchState, detail: { outcome?: DispatchOutcome; lastError?: string; sessionId?: string } = {}): Outcome<Dispatch> {
    return runs.setDispatchState(this, id, to, detail);
  }

  // Messages

  sendMessage(input: {
    id?: string;
    runId: string;
    from: string;
    to: string;
    type: MessageType;
    subject: string;
    body: string;
    payload?: Json | null;
    threadId?: string | null;
  }): Message {
    return mail.sendMessage(this, input);
  }

  getMessage(id: string): Message | undefined {
    const row = this.core.get<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id);
    return row && toMessage(row);
  }

  /** A recipient's mail in order of arrival. */
  inbox(to: string, filter: { unreadOnly?: boolean; afterSequence?: number } = {}): Message[] {
    return mail.inbox(this, to, filter);
  }

  /** Marks a message as handed to its recipient's session. Once: a second delivery is refused. */
  markMessageDelivered(id: string): Outcome<Message> {
    return mail.flagMessage(this, id, 'delivered_at IS NULL', 'delivered_at = ?', [this.core.clock.now()], 'was already delivered');
  }

  /** Marks a message as read. Once: a second read is refused. */
  markMessageRead(id: string): Outcome<Message> {
    return mail.flagMessage(this, id, 'read = 0', 'read = 1', [], 'was already read');
  }

  // Gates

  createGate(input: { id?: string; taskId: string; question: string; options: string[] }): Outcome<Gate> {
    return mail.createGate(this, input);
  }

  getGate(id: string): Gate | undefined {
    const row = this.core.get<GateRow>(`SELECT ${GATE_COLUMNS} FROM gates WHERE id = ?`, id);
    return row && toGate(row);
  }

  listRunGates(runId: string): Gate[] {
    return this.core
      .all<GateRow>(`SELECT ${GATE_COLUMNS} FROM gates WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?) ORDER BY created_at, rowid`, runId)
      .map(toGate);
  }

  /** A gate is answered once; the first answer stands. */
  resolveGate(id: string, answer: { resolution: string; resolvedBy: string }): Outcome<Gate> {
    return mail.resolveGate(this, id, answer);
  }

  // Checks

  startCheck(input: { id?: string; runId: string; command: string; treeStamp: string }): Check {
    return checks.startCheck(this, input);
  }

  getCheck(id: string): Check | undefined {
    return this.core.get<Check>(`SELECT ${CHECK_COLUMNS} FROM checks WHERE id = ?`, id);
  }

  listChecks(runId: string): Check[] {
    return this.core.all<Check>(`SELECT ${CHECK_COLUMNS} FROM checks WHERE run_id = ? ORDER BY started_at, rowid`, runId);
  }

  finishCheck(id: string, to: Exclude<CheckState, 'running'>, detail: { exitCode?: number; passCount?: number; failCount?: number; /** The end of its output, kept when it did not pass. */ tail?: string } = {}): Outcome<Check> {
    return checks.finishCheck(this, id, to, detail);
  }

  // Reviews (a verdict is a fact about one tree stamp; it is recorded once and never changed)

  recordReview(input: Parameters<typeof checks.recordReview>[1]): Review {
    return checks.recordReview(this, input);
  }

  /** What one build-and-review's checks found, oldest first (or a whole job's, by its run). */
  listFindings(by: { loopId: string } | { runId: string }): ReviewFinding[] {
    return checks.listFindings(this, by);
  }

  listReviews(runId: string): Review[] {
    return this.core.all<Review>(`SELECT ${REVIEW_COLUMNS} FROM reviews WHERE run_id = ? ORDER BY created_at, rowid`, runId);
  }

  // Loops

  createLoop(input: { runId: string; callerSessionId: string; kind: Loop['kind']; title: string; maxRounds: number; config: Json }): Loop {
    return checks.createLoop(this, input);
  }

  getLoop(id: string): Loop | undefined {
    return checks.getLoop(this, id);
  }

  listLoops(runId?: string): Loop[] {
    return this.core
      .all<Omit<Loop, 'config'> & { configJson: string }>(`SELECT ${LOOP_COLUMNS} FROM loops ${runId === undefined ? '' : 'WHERE run_id = ?'} ORDER BY created_at, rowid`, ...(runId === undefined ? [] : [runId]))
      .map(({ configJson, ...rest }) => ({ ...rest, config: JSON.parse(configJson) as Json }));
  }

  /** A loop ends once. */
  endLoop(id: string, to: Exclude<LoopState, 'running'>, detail: { reason?: string; receiptPath?: string } = {}): Outcome<Loop> {
    return checks.endLoop(this, id, to, detail);
  }

  // Processes

  /** Records a child process before it is used (see `orchestrationProcesses.recordProcess`). */
  recordProcess(input: { id?: string; pid: number; startedAt: number; commandHash: string; sessionId?: string | null; home?: string | null }): Outcome<ProcessRecord> {
    return processes.recordProcess(this, input);
  }

  getProcess(id: string): ProcessRecord | undefined {
    return this.core.get<ProcessRecord>(`SELECT ${PROCESS_COLUMNS} FROM processes WHERE id = ?`, id);
  }

  listProcesses(filter: { sessionId?: string; state?: ProcessState } = {}): ProcessRecord[] {
    return processes.listProcesses(this, filter);
  }

  setProcessState(id: string, to: ProcessState): Outcome<ProcessRecord> {
    return processes.setProcessState(this, id, to);
  }

  /** Removes exited process rows recorded or closed before `beforeMs`. */
  pruneExitedProcesses(beforeMs: number): number {
    return this.core.run(`DELETE FROM processes WHERE state = 'exited' AND COALESCE(closed_at, recorded_at) < ?`, beforeMs).changes;
  }

  // Suggestions for the project's knowledge

  createProposal(input: { kind: 'note' | 'topic'; agent: string; sessionId: string | null; topic?: string; title?: string; text: string; why?: string }): Proposal {
    return processes.createProposal(this, input);
  }

  /** The suggestions still waiting for the user, oldest first. */
  listProposals(): Proposal[] {
    return processes.listProposals(this);
  }

  /** Settles a waiting suggestion once; false when it was not waiting. */
  resolveProposal(id: string, state: 'accepted' | 'rejected'): boolean {
    return processes.resolveProposal(this, id, state);
  }

  // Knowledge deliveries

  /** Records that a session was given a pack at a hash; `false` when it already had it (see `orchestrationProcesses`). */
  recordKnowledgeDelivery(input: { sessionId: string; packName: string; packHash: string; characters?: number }): boolean {
    return processes.recordKnowledgeDelivery(this, input);
  }

  /** How much use each pack has had across every chat: times given, times not re-sent, characters, and when last. */
  knowledgeUse(): { packName: string; given: number; saved: number; characters: number; last: number | null }[] {
    return this.core.all('SELECT pack_name AS packName, COUNT(*) AS given, SUM(skipped) AS saved, SUM(characters) AS characters, MAX(delivered_at) AS last FROM knowledge_deliveries GROUP BY pack_name');
  }

  /** How many characters of pack text a session has been given so far, pushed or fetched. */
  knowledgeCharacters(sessionId: string): number {
    return this.core.get<{ total: number | null }>('SELECT SUM(characters) AS total FROM knowledge_deliveries WHERE session_id = ?', sessionId)?.total ?? 0;
  }

  listKnowledgeDeliveries(sessionId: string): KnowledgeDelivery[] {
    return processes.listKnowledgeDeliveries(this, sessionId);
  }

  // Recovery

  /** Run once when the store opens after a restart (see `orchestrationProcesses.recover`). */
  recover(): OrchestrationRecoveryCounts {
    return processes.recover(this);
  }
}
