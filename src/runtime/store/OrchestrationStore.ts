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
  ReviewVerdict,
  Run,
  RunState,
  Task,
  TaskRole,
  TaskState,
} from '../../shared/contracts/orchestration';
import { ok, refuse, type Outcome, type StoreCore } from './StoreCore';
import {
  CHECK_TRANSITIONS,
  DISPATCH_TRANSITIONS,
  GATE_TRANSITIONS,
  LOOP_TRANSITIONS,
  PROCESS_TRANSITIONS,
  RUN_TRANSITIONS,
  TASK_TRANSITIONS,
  isTerminal,
} from './transitions';

const RUN_COLUMNS = `id, objective, coordinator_session_id AS coordinatorSessionId, spec_path AS specPath,
  worktree_id AS worktreeId, state, created_at AS createdAt, updated_at AS updatedAt, ended_at AS endedAt`;
const TASK_COLUMNS = `id, run_id AS runId, title, spec, role, depends_on_json AS dependsOnJson, state,
  result_json AS resultJson, created_at AS createdAt, updated_at AS updatedAt`;
const DISPATCH_COLUMNS = `id, task_id AS taskId, attempt, agent_name AS agentName, session_id AS sessionId,
  worktree_id AS worktreeId, state, outcome, last_error AS lastError, created_at AS createdAt,
  updated_at AS updatedAt, ended_at AS endedAt`;
const MESSAGE_COLUMNS = `sequence, id, run_id AS runId, sender AS "from", recipient AS "to", type, subject, body,
  payload_json AS payloadJson, thread_id AS threadId, read, created_at AS createdAt, delivered_at AS deliveredAt`;
const GATE_COLUMNS = `id, task_id AS taskId, question, options_json AS optionsJson, state, resolution,
  resolved_by AS resolvedBy, created_at AS createdAt, resolved_at AS resolvedAt`;
const CHECK_COLUMNS = `id, run_id AS runId, command, tree_stamp AS treeStamp, state, exit_code AS exitCode,
  pass_count AS passCount, fail_count AS failCount, started_at AS startedAt, ended_at AS endedAt, tail`;
const REVIEW_COLUMNS = `id, run_id AS runId, dispatch_id AS dispatchId, reviewer_agent AS reviewerAgent, shard, round,
  verdict, tree_stamp AS treeStamp, reason, said, created_at AS createdAt`;
const FINDING_COLUMNS = `id, run_id AS runId, loop_id AS loopId, reviewer_agent AS reviewerAgent, shard, round, text, severity, file, line, state, answer,
  answer_why AS answerWhy, ruling, tree_stamp AS treeStamp, created_at AS createdAt, settled_at AS settledAt`;
const LOOP_COLUMNS = `id, run_id AS runId, caller_session_id AS callerSessionId, kind, title, state, round, max_rounds AS maxRounds,
  config_json AS configJson, ended_reason AS endedReason, receipt_path AS receiptPath, created_at AS createdAt, ended_at AS endedAt`;
const PROCESS_COLUMNS = `id, pid, started_at AS startedAt, command_hash AS commandHash, session_id AS sessionId, state,
  recorded_at AS recordedAt, closed_at AS closedAt, home`;

type Json = Record<string, unknown>;
/** How adding a job's work to the project went (see `Runtime.land`). */
export type RunLanding = { state: 'waiting' | 'adding' | 'clash' | 'tests_failed' | 'refused' | 'blocked' | 'in_the_way'; files: string[]; text: string; /** What an agent tried before the owner was asked, when its tests failed on the combined work. */ tried?: { agent: string; said: string }[] };
type TaskRow = Omit<Task, 'dependsOn' | 'result'> & { dependsOnJson: string; resultJson: string | null };
type MessageRow = Omit<Message, 'payload' | 'read'> & { payloadJson: string | null; read: number };
type GateRow = Omit<Gate, 'options'> & { optionsJson: string };

function toTask(row: TaskRow): Task {
  const { dependsOnJson, resultJson, ...rest } = row;
  return { ...rest, dependsOn: JSON.parse(dependsOnJson) as string[], result: resultJson === null ? null : (JSON.parse(resultJson) as Json) };
}
function toMessage(row: MessageRow): Message {
  const { payloadJson, read, ...rest } = row;
  return { ...rest, payload: payloadJson === null ? null : (JSON.parse(payloadJson) as Json), read: read !== 0 };
}
function toGate(row: GateRow): Gate {
  const { optionsJson, ...rest } = row;
  return { ...rest, options: JSON.parse(optionsJson) as string[] };
}

export interface OrchestrationRecoveryCounts {
  dispatchesUnknown: number;
  checksInterrupted: number;
}

/** Runs, tasks, dispatches, mail, gates and the evidence a receipt is built from (brief, section 7.2). */
export class OrchestrationStore {
  /** The loops the last `recover` found running, which no longer have anything driving them. */
  lastRecovery: { loops: string[] } = { loops: [] };

  constructor(private readonly core: StoreCore) {}

  // Runs

  createRun(input: { id?: string; objective: string; coordinatorSessionId: string; specPath?: string | null; worktreeId?: string | null }): Run {
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      const now = this.core.clock.now();
      this.core.run(
        `INSERT INTO runs (id, objective, coordinator_session_id, spec_path, worktree_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`,
        id,
        input.objective,
        input.coordinatorSessionId,
        input.specPath ?? null,
        input.worktreeId ?? null,
        now,
        now,
      );
      this.core.emit({ table: 'runs', op: 'insert', id, runId: id });
      return this.getRun(id) as Run;
    });
  }

  getRun(id: string): Run | undefined {
    return this.core.get<Run>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`, id);
  }

  listRuns(): Run[] {
    return this.core.all<Run>(`SELECT ${RUN_COLUMNS} FROM runs ORDER BY created_at, rowid`);
  }

  /** Records the worktree made for a run. */
  setRunWorktree(id: string, worktreeId: string): void {
    this.core.transaction(() => {
      if (this.core.run('UPDATE runs SET worktree_id = ?, updated_at = ? WHERE id = ?', worktreeId, this.core.clock.now(), id).changes) {
        this.core.emit({ table: 'runs', op: 'update', id, runId: id });
      }
    });
  }

  setRunState(id: string, to: RunState): Outcome<Run> {
    const now = this.core.clock.now();
    return this.core.move({
      table: 'runs',
      id,
      to,
      map: RUN_TRANSITIONS,
      read: (key) => this.getRun(key),
      set: isTerminal(RUN_TRANSITIONS, to) ? { updated_at: now, ended_at: now } : { updated_at: now },
      event: (run) => ({ id: run.id, runId: run.id }),
    });
  }

  /** How adding the job's work to the project went, when it was tried and has not simply succeeded; null when it has not been tried, or it is in. */
  landingOf(runId: string): RunLanding | null {
    const row = this.core.get<{ landingJson: string | null }>('SELECT landing_json AS landingJson FROM runs WHERE id = ?', runId);
    return row?.landingJson ? (JSON.parse(row.landingJson) as RunLanding) : null;
  }

  /**
   * Opens again a job that was closed as completed before its work was added (a slice's job its agent closed while
   * the slice waited for the owner's review), so the changes the owner asks for can go back to it. Only that: a job
   * whose work is in, or that failed or was stopped, stays as it is. False when nothing changed.
   */
  reopenRun(runId: string): boolean {
    const changed = this.core.run(`UPDATE runs SET state = 'active', ended_at = NULL, updated_at = ? WHERE id = ? AND state = 'completed' AND landed_at IS NULL`, this.core.clock.now(), runId);
    if (changed.changes > 0) {
      this.core.emit({ table: 'runs', op: 'update', id: runId, runId });
    }
    return changed.changes > 0;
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
    this.core.transaction(() => {
      this.core.run('UPDATE runs SET landing_json = NULL, landed_at = ? WHERE id = ?', this.core.clock.now(), runId);
      if (this.getRun(runId)?.state === 'active') {
        this.setRunState(runId, 'completed');
      }
    });
    this.core.emit({ table: 'runs', op: 'update', id: runId, runId });
  }

  // Tasks

  createTask(input: { id?: string; runId: string; title: string; spec: string; role: TaskRole; dependsOn?: string[] }): Task {
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      const now = this.core.clock.now();
      this.core.run(
        `INSERT INTO tasks (id, run_id, title, spec, role, depends_on_json, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        id,
        input.runId,
        input.title,
        input.spec,
        input.role,
        JSON.stringify(input.dependsOn ?? []),
        now,
        now,
      );
      this.core.emit({ table: 'tasks', op: 'insert', id, runId: input.runId });
      return this.getTask(id) as Task;
    });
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
    return this.core.move({
      table: 'tasks',
      id,
      to,
      map: TASK_TRANSITIONS,
      read: (key) => this.getTask(key),
      set: {
        updated_at: this.core.clock.now(),
        ...(detail.result === undefined ? {} : { result_json: JSON.stringify(detail.result) }),
      },
      event: (task) => ({ id: task.id, runId: task.runId }),
    });
  }

  // Dispatches

  /**
   * Records one attempt at a task. Refused while an earlier attempt at the same task has not reached
   * a terminal state: a task has at most one active dispatch.
   */
  createDispatch(input: { id?: string; taskId: string; agentName: string; sessionId?: string | null; worktreeId?: string | null }): Outcome<Dispatch> {
    return this.core.transaction(() => {
      const task = this.getTask(input.taskId);
      if (!task) {
        return refuse('not_found', `tasks ${input.taskId} does not exist`);
      }
      const earlier = this.listDispatches(input.taskId);
      const active = earlier.find((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state));
      if (active) {
        this.core.log.warn('store.dispatch_refused', { taskId: input.taskId, activeDispatchId: active.id, state: active.state });
        return refuse('conflict', `task ${input.taskId} already has an active dispatch (${active.id}, ${active.state})`);
      }
      const id = input.id ?? this.core.ids.next();
      const now = this.core.clock.now();
      this.core.run(
        `INSERT INTO dispatches (id, task_id, attempt, agent_name, session_id, worktree_id, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
        id,
        input.taskId,
        earlier.length + 1,
        input.agentName,
        input.sessionId ?? null,
        input.worktreeId ?? null,
        now,
        now,
      );
      this.core.emit({ table: 'dispatches', op: 'insert', id, runId: task.runId });
      return ok(this.getDispatch(id) as Dispatch);
    });
  }

  getDispatch(id: string): Dispatch | undefined {
    return this.core.get<Dispatch>(`SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE id = ?`, id);
  }

  listDispatches(taskId: string): Dispatch[] {
    return this.core.all<Dispatch>(`SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE task_id = ? ORDER BY attempt`, taskId);
  }

  listRunDispatches(runId: string): Dispatch[] {
    return this.core.all<Dispatch>(
      `SELECT ${DISPATCH_COLUMNS} FROM dispatches WHERE task_id IN (SELECT id FROM tasks WHERE run_id = ?) ORDER BY created_at, rowid`,
      runId,
    );
  }

  setDispatchState(id: string, to: DispatchState, detail: { outcome?: DispatchOutcome; lastError?: string; sessionId?: string } = {}): Outcome<Dispatch> {
    const now = this.core.clock.now();
    return this.core.move({
      table: 'dispatches',
      id,
      to,
      map: DISPATCH_TRANSITIONS,
      read: (key) => this.getDispatch(key),
      // What the worker reported must agree with the state it is recorded under
      guard: () =>
        detail.outcome !== undefined && (to === 'succeeded' || to === 'failed') && detail.outcome !== to
          ? `a dispatch reported as ${detail.outcome} cannot be recorded as ${to}`
          : undefined,
      set: {
        updated_at: now,
        ...(isTerminal(DISPATCH_TRANSITIONS, to) ? { ended_at: now } : {}),
        ...(detail.outcome === undefined ? {} : { outcome: detail.outcome }),
        ...(detail.lastError === undefined ? {} : { last_error: detail.lastError }),
        ...(detail.sessionId === undefined ? {} : { session_id: detail.sessionId }),
      },
      event: (dispatch) => ({ id: dispatch.id, runId: this.getTask(dispatch.taskId)?.runId }),
    });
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
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      this.core.run(
        `INSERT INTO messages (id, run_id, sender, recipient, type, subject, body, payload_json, thread_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.runId,
        input.from,
        input.to,
        input.type,
        input.subject,
        input.body,
        input.payload ? JSON.stringify(input.payload) : null,
        input.threadId ?? null,
        this.core.clock.now(),
      );
      this.core.emit({ table: 'messages', op: 'insert', id, runId: input.runId });
      return this.getMessage(id) as Message;
    });
  }

  getMessage(id: string): Message | undefined {
    const row = this.core.get<MessageRow>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ?`, id);
    return row && toMessage(row);
  }

  /** A recipient's mail in order of arrival. */
  inbox(to: string, filter: { unreadOnly?: boolean; afterSequence?: number } = {}): Message[] {
    return this.core
      .all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE recipient = ? AND sequence > ? ${filter.unreadOnly ? 'AND read = 0' : ''} ORDER BY sequence`,
        to,
        filter.afterSequence ?? 0,
      )
      .map(toMessage);
  }

  /** Marks a message as handed to its recipient's session. Once: a second delivery is refused. */
  markMessageDelivered(id: string): Outcome<Message> {
    return this.flagMessage(id, 'delivered_at IS NULL', 'delivered_at = ?', [this.core.clock.now()], 'was already delivered');
  }

  /** Marks a message as read. Once: a second read is refused. */
  markMessageRead(id: string): Outcome<Message> {
    return this.flagMessage(id, 'read = 0', 'read = 1', [], 'was already read');
  }

  private flagMessage(id: string, where: string, set: string, params: number[], already: string): Outcome<Message> {
    return this.core.transaction(() => {
      const before = this.getMessage(id);
      if (!before) {
        return refuse('not_found', `messages ${id} does not exist`);
      }
      const changed = this.core.run(`UPDATE messages SET ${set} WHERE id = ? AND ${where}`, ...params, id);
      if (changed.changes === 0) {
        this.core.log.warn('store.transition_refused', { table: 'messages', id, reason: 'illegal_transition' });
        return refuse('illegal_transition', `message ${id} ${already}`);
      }
      this.core.emit({ table: 'messages', op: 'update', id, runId: before.runId });
      return ok(this.getMessage(id) as Message);
    });
  }

  // Gates

  createGate(input: { id?: string; taskId: string; question: string; options: string[] }): Outcome<Gate> {
    return this.core.transaction(() => {
      const task = this.getTask(input.taskId);
      if (!task) {
        return refuse('not_found', `tasks ${input.taskId} does not exist`);
      }
      const id = input.id ?? this.core.ids.next();
      this.core.run(
        `INSERT INTO gates (id, task_id, question, options_json, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)`,
        id,
        input.taskId,
        input.question,
        JSON.stringify(input.options),
        this.core.clock.now(),
      );
      this.core.emit({ table: 'gates', op: 'insert', id, runId: task.runId });
      return ok(this.getGate(id) as Gate);
    });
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
    return this.core.move({
      table: 'gates',
      id,
      to: 'resolved',
      map: GATE_TRANSITIONS,
      read: (key) => this.getGate(key),
      set: { resolution: answer.resolution, resolved_by: answer.resolvedBy, resolved_at: this.core.clock.now() },
      event: (gate) => ({ id: gate.id, runId: this.getTask(gate.taskId)?.runId }),
    });
  }

  // Checks

  startCheck(input: { id?: string; runId: string; command: string; treeStamp: string }): Check {
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      this.core.run(
        `INSERT INTO checks (id, run_id, command, tree_stamp, state, started_at) VALUES (?, ?, ?, ?, 'running', ?)`,
        id,
        input.runId,
        input.command,
        input.treeStamp,
        this.core.clock.now(),
      );
      this.core.emit({ table: 'checks', op: 'insert', id, runId: input.runId });
      return this.getCheck(id) as Check;
    });
  }

  getCheck(id: string): Check | undefined {
    return this.core.get<Check>(`SELECT ${CHECK_COLUMNS} FROM checks WHERE id = ?`, id);
  }

  listChecks(runId: string): Check[] {
    return this.core.all<Check>(`SELECT ${CHECK_COLUMNS} FROM checks WHERE run_id = ? ORDER BY started_at, rowid`, runId);
  }

  finishCheck(id: string, to: Exclude<CheckState, 'running'>, detail: { exitCode?: number; passCount?: number; failCount?: number; /** The end of its output, kept when it did not pass. */ tail?: string } = {}): Outcome<Check> {
    return this.core.move({
      table: 'checks',
      id,
      to,
      map: CHECK_TRANSITIONS,
      read: (key) => this.getCheck(key),
      set: {
        ended_at: this.core.clock.now(),
        exit_code: detail.exitCode ?? null,
        pass_count: detail.passCount ?? null,
        fail_count: detail.failCount ?? null,
        tail: detail.tail ? detail.tail.slice(-4000) : null,
      },
      event: (check) => ({ id: check.id, runId: check.runId }),
    });
  }

  // Reviews (a verdict is a fact about one tree stamp; it is recorded once and never changed)

  recordReview(input: {
    id?: string;
    runId: string;
    dispatchId?: string | null;
    reviewerAgent: string;
    shard?: string;
    round: number;
    verdict: ReviewVerdict;
    treeStamp: string;
    reason?: string | null;
    /** What the reviewer reported with its verdict. */
    said?: string | null;
  }): Review {
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      this.core.run(
        `INSERT INTO reviews (id, run_id, dispatch_id, reviewer_agent, shard, round, verdict, tree_stamp, reason, said, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.runId,
        input.dispatchId ?? null,
        input.reviewerAgent,
        input.shard ?? '',
        input.round,
        input.verdict,
        input.treeStamp,
        input.reason ?? null,
        input.said ? input.said.slice(0, 8000) : null,
        this.core.clock.now(),
      );
      this.core.emit({ table: 'reviews', op: 'insert', id, runId: input.runId });
      return this.core.get<Review>(`SELECT ${REVIEW_COLUMNS} FROM reviews WHERE id = ?`, id) as Review;
    });
  }

  /** A point a reviewer raised in a check (D.5). */
  recordFinding(input: { runId: string; loopId: string; reviewerAgent: string; shard: string; round: number; text: string; severity: 'must' | 'small'; file?: string | null; line?: number | null; treeStamp?: string | null }): ReviewFinding {
    return this.core.transaction(() => {
      this.core.run(
        'INSERT INTO review_findings (run_id, loop_id, reviewer_agent, shard, round, text, severity, file, line, tree_stamp, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        input.runId, input.loopId, input.reviewerAgent, input.shard, input.round, input.text.slice(0, 4000), input.severity, input.file ?? null, input.line ?? null, input.treeStamp ?? null, this.core.clock.now(),
      );
      const row = this.core.get<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE id = (SELECT max(id) FROM review_findings)`) as ReviewFinding;
      this.core.emit({ table: 'review_findings', op: 'insert', id: String(row.id), runId: input.runId });
      return row;
    });
  }

  /** What one build-and-review's checks found, oldest first (or a whole job's, by its run). */
  listFindings(by: { loopId: string } | { runId: string }): ReviewFinding[] {
    return 'loopId' in by
      ? this.core.all<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE loop_id = ? ORDER BY id`, by.loopId)
      : this.core.all<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE run_id = ? ORDER BY id`, by.runId);
  }

  /** The Coder's answer to a finding, or how it was settled. A finding that is fixed or dropped is settled for good. */
  setFinding(id: number, change: { state?: ReviewFinding['state']; answer?: 'fixed' | 'disputed'; answerWhy?: string | null; ruling?: string | null }): void {
    const row = this.core.get<ReviewFinding>(`SELECT ${FINDING_COLUMNS} FROM review_findings WHERE id = ?`, id);
    if (!row || row.state === 'fixed' || row.state === 'dropped') {
      return;
    }
    const state = change.state ?? row.state;
    this.core.run(
      'UPDATE review_findings SET state = ?, answer = ?, answer_why = ?, ruling = ?, settled_at = ? WHERE id = ?',
      state, change.answer ?? row.answer, change.answerWhy !== undefined ? change.answerWhy : row.answerWhy, change.ruling !== undefined ? change.ruling : row.ruling, state === 'fixed' || state === 'dropped' ? this.core.clock.now() : null, id,
    );
    this.core.emit({ table: 'review_findings', op: 'update', id: String(id), runId: row.runId });
  }

  listReviews(runId: string): Review[] {
    return this.core.all<Review>(`SELECT ${REVIEW_COLUMNS} FROM reviews WHERE run_id = ? ORDER BY created_at, rowid`, runId);
  }

  // Loops

  createLoop(input: { runId: string; callerSessionId: string; kind: Loop['kind']; title: string; maxRounds: number; config: Json }): Loop {
    return this.core.transaction(() => {
      const id = this.core.ids.next();
      this.core.run(
        `INSERT INTO loops (id, run_id, caller_session_id, kind, title, state, round, max_rounds, config_json, created_at) VALUES (?, ?, ?, ?, ?, 'running', 1, ?, ?, ?)`,
        id,
        input.runId,
        input.callerSessionId,
        input.kind,
        input.title,
        input.maxRounds,
        JSON.stringify(input.config),
        this.core.clock.now(),
      );
      this.core.emit({ table: 'loops', op: 'insert', id, runId: input.runId });
      return this.getLoop(id) as Loop;
    });
  }

  getLoop(id: string): Loop | undefined {
    const row = this.core.get<Omit<Loop, 'config'> & { configJson: string }>(`SELECT ${LOOP_COLUMNS} FROM loops WHERE id = ?`, id);
    if (!row) {
      return undefined;
    }
    const { configJson, ...rest } = row;
    return { ...rest, config: JSON.parse(configJson) as Json };
  }

  listLoops(runId?: string): Loop[] {
    return this.core
      .all<Omit<Loop, 'config'> & { configJson: string }>(`SELECT ${LOOP_COLUMNS} FROM loops WHERE (?1 IS NULL OR run_id = ?1) ORDER BY created_at, rowid`, runId ?? null)
      .map(({ configJson, ...rest }) => ({ ...rest, config: JSON.parse(configJson) as Json }));
  }

  setLoopRound(id: string, round: number): void {
    this.core.transaction(() => {
      this.core.run('UPDATE loops SET round = ? WHERE id = ?', round, id);
      this.core.emit({ table: 'loops', op: 'update', id, runId: this.getLoop(id)?.runId });
    });
  }

  /** Updates one field of a loop's recorded configuration (the reviewers it ended up needing, whether a check applies). */
  setLoopConfigFlag(id: string, key: string, value: unknown): void {
    const loop = this.getLoop(id);
    if (loop) {
      this.core.run('UPDATE loops SET config_json = ? WHERE id = ?', JSON.stringify({ ...loop.config, [key]: value }), id);
    }
  }

  /** A loop ends once. */
  endLoop(id: string, to: Exclude<LoopState, 'running'>, detail: { reason?: string; receiptPath?: string } = {}): Outcome<Loop> {
    return this.core.move({
      table: 'loops',
      id,
      to,
      map: LOOP_TRANSITIONS,
      read: (key) => this.getLoop(key),
      set: { ended_at: this.core.clock.now(), ended_reason: detail.reason ?? null, receipt_path: detail.receiptPath ?? null },
      event: (loop) => ({ id: loop.id, runId: loop.runId }),
    });
  }

  // Processes

  /**
   * Records a child process before it is used, with the Relay home that started it (`home`). The same pid and start
   * time cannot be recorded twice.
   */
  recordProcess(input: { id?: string; pid: number; startedAt: number; commandHash: string; sessionId?: string | null; home?: string | null }): Outcome<ProcessRecord> {
    return this.core.transaction(() => {
      const twin = this.core.get<{ id: string }>('SELECT id FROM processes WHERE pid = ? AND started_at = ?', input.pid, input.startedAt);
      if (twin) {
        return refuse('conflict', `process ${input.pid} started at ${input.startedAt} is already recorded (${twin.id})`);
      }
      const id = input.id ?? this.core.ids.next();
      this.core.run(
        `INSERT INTO processes (id, pid, started_at, command_hash, session_id, state, recorded_at, home) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)`,
        id,
        input.pid,
        input.startedAt,
        input.commandHash,
        input.sessionId ?? null,
        this.core.clock.now(),
        input.home ?? null,
      );
      this.core.emit({ table: 'processes', op: 'insert', id, sessionId: input.sessionId ?? undefined });
      return ok(this.getProcess(id) as ProcessRecord);
    });
  }

  getProcess(id: string): ProcessRecord | undefined {
    return this.core.get<ProcessRecord>(`SELECT ${PROCESS_COLUMNS} FROM processes WHERE id = ?`, id);
  }

  listProcesses(filter: { sessionId?: string; state?: ProcessState } = {}): ProcessRecord[] {
    return this.core.all<ProcessRecord>(
      `SELECT ${PROCESS_COLUMNS} FROM processes WHERE (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR state = ?2) ORDER BY recorded_at, rowid`,
      filter.sessionId ?? null,
      filter.state ?? null,
    );
  }

  setProcessState(id: string, to: ProcessState): Outcome<ProcessRecord> {
    return this.core.move({
      table: 'processes',
      id,
      to,
      map: PROCESS_TRANSITIONS,
      read: (key) => this.getProcess(key),
      set: to === 'exited' ? { closed_at: this.core.clock.now() } : {},
      event: (process) => ({ id: process.id, sessionId: process.sessionId ?? undefined }),
    });
  }

  /** Removes exited process rows recorded or closed before `beforeMs`. */
  pruneExitedProcesses(beforeMs: number): number {
    return this.core.run(`DELETE FROM processes WHERE state = 'exited' AND COALESCE(closed_at, recorded_at) < ?`, beforeMs).changes;
  }

  // Suggestions for the project's knowledge

  createProposal(input: { kind: 'note' | 'topic'; agent: string; sessionId: string | null; topic?: string; title?: string; text: string; why?: string }): Proposal {
    const id = this.core.ids.next();
    this.core.run(
      `INSERT INTO proposals (id, kind, agent, session_id, payload_json, state, created_at) VALUES (?, ?, ?, ?, ?, 'waiting', ?)`,
      id,
      input.kind,
      input.agent,
      input.sessionId,
      JSON.stringify({ topic: input.topic ?? null, title: input.title ?? null, text: input.text, why: input.why ?? null }),
      this.core.clock.now(),
    );
    this.core.emit({ table: 'proposals', op: 'insert', id });
    return this.listProposals().find((proposal) => proposal.id === id) as Proposal;
  }

  /** The suggestions still waiting for the user, oldest first. */
  listProposals(): Proposal[] {
    return this.core
      .all<{ id: string; kind: 'note' | 'topic'; agent: string; sessionId: string | null; payloadJson: string; createdAt: number }>(`SELECT id, kind, agent, session_id AS sessionId, payload_json AS payloadJson, created_at AS createdAt FROM proposals WHERE state = 'waiting' ORDER BY created_at, rowid`)
      .map(({ payloadJson, ...row }) => ({ ...row, ...(JSON.parse(payloadJson) as { topic: string | null; title: string | null; text: string; why: string | null }) }));
  }

  /** Settles a waiting suggestion once; false when it was not waiting. */
  resolveProposal(id: string, state: 'accepted' | 'rejected'): boolean {
    const changed = this.core.run(`UPDATE proposals SET state = ?, resolved_at = ? WHERE id = ? AND state = 'waiting'`, state, this.core.clock.now(), id);
    if (changed.changes > 0) {
      this.core.emit({ table: 'proposals', op: 'update', id });
    }
    return changed.changes > 0;
  }

  // Knowledge deliveries

  /**
   * Records that a session was given a pack at a given hash. Returns `false` when that session
   * already has that pack at that hash, in which case the pack must not be sent again.
   */
  recordKnowledgeDelivery(input: { sessionId: string; packName: string; packHash: string; characters?: number }): boolean {
    return this.core.transaction(() => {
      const changed = this.core.run(
        `INSERT OR IGNORE INTO knowledge_deliveries (session_id, pack_name, pack_hash, delivered_at, characters) VALUES (?, ?, ?, ?, ?)`,
        input.sessionId,
        input.packName,
        input.packHash,
        this.core.clock.now(),
        input.characters ?? 0,
      );
      if (changed.changes === 0) {
        // Asked for again and not sent again: counted, so what was saved can be shown
        this.core.run('UPDATE knowledge_deliveries SET skipped = skipped + 1 WHERE session_id = ? AND pack_name = ? AND pack_hash = ?', input.sessionId, input.packName, input.packHash);
        return false;
      }
      this.core.emit({ table: 'knowledge_deliveries', op: 'insert', id: `${input.sessionId}:${input.packName}`, sessionId: input.sessionId });
      return true;
    });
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
    return this.core.all<KnowledgeDelivery>(
      `SELECT session_id AS sessionId, pack_name AS packName, pack_hash AS packHash, delivered_at AS deliveredAt
       FROM knowledge_deliveries WHERE session_id = ? ORDER BY delivered_at, rowid`,
      sessionId,
    );
  }

  // Recovery

  /**
   * Run once when the store opens after a restart. A dispatch caught while starting or stopping is
   * not known to have done either, so it becomes `start_unknown` or `stop_unknown`; a check that was
   * running becomes `interrupted`. Nothing is marked succeeded, stopped or passed.
   */
  recover(): OrchestrationRecoveryCounts {
    return this.core.transaction(() => {
      const dispatches = this.core.all<{ id: string; state: DispatchState }>(`SELECT id, state FROM dispatches WHERE state IN ('starting', 'stopping')`);
      for (const dispatch of dispatches) {
        this.setDispatchState(dispatch.id, dispatch.state === 'starting' ? 'start_unknown' : 'stop_unknown');
      }
      // (an adding cut off by the close is not under way any more: it is tried again)
      this.core.run(`UPDATE runs SET landing_json = NULL WHERE landing_json LIKE '%"state":"adding"%' OR landing_json LIKE '%"state":"waiting"%'`);
      const checks = this.core.all<{ id: string }>(`SELECT id FROM checks WHERE state = 'running'`);
      for (const check of checks) {
        this.finishCheck(check.id, 'interrupted');
      }
      // Loops that were running: whoever starts the runtime picks them up or ends them (see Runtime.start)
      this.lastRecovery = { loops: this.core.all<{ id: string }>(`SELECT id FROM loops WHERE state = 'running'`).map((loop) => loop.id) };
      return { dispatchesUnknown: dispatches.length, checksInterrupted: checks.length };
    });
  }
}
