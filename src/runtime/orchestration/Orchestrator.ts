import * as fs from 'node:fs';
import { isOpen } from '../activity';
import { contentsKey, packKnowledge, type TaskKnowledge } from './knowledge';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Dispatch, DispatchOutcome, Gate, Message, MessageType, Run, Task, TaskRole } from '../../shared/contracts/orchestration';
import type { AgentInfo } from '../../shared/contracts/runtimeApi';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import { cutOffByUsage } from '../sessions/limits';
import type { OwnAnswer, SessionManager, SessionRoute, TurnEnded } from '../sessions/SessionManager';
import type { SliceQuestions } from '../slices/SliceQuestions';
import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { ok, refuse, type Outcome, type RuntimeLog } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, RUN_TRANSITIONS, TASK_TRANSITIONS, isTerminal } from '../store/transitions';
import type { Tier } from '../review/risk';
import type { WorktreeChoice } from '../worktrees/RunFolders';
import { workerPreamble } from './workerPreamble';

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

type Reply = Outcome<Record<string, unknown>>;

/** How a task a runtime procedure is waiting on came to rest. */
export type TaskEvent =
  | { kind: 'reported'; outcome: DispatchOutcome; summary: string; files: string[]; verdict?: Verdict; dispatchId: string; sessionId: string }
  | { kind: 'ended'; reason: string };

/** A reviewer's verdict: approved, approved with small fixes the builder makes without another check, or changes needed. */
export type Verdict = 'approved' | 'approved_with_fixes' | 'changes_needed';

/** What a report adds for a check (D.3, D.5): the tests that prove the checks, the points raised, the builder's answers and the reviewer's rulings. Kept on the task's result. */
export interface ReportedProof {
  covers?: { item: number; test: string; reused: boolean }[];
  findings?: { text: string; severity?: 'must' | 'small'; file?: string; line?: number }[];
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
const WAKES: ReadonlySet<MessageType> = new Set(['dispatch', 'worker_done', 'question', 'answer', 'escalation', 'decision_gate']);

/**
 * Non-blocking orchestration (brief, section 9). A coordinator creates a run and tasks, starts
 * workers, and ends its turn. Everything between agents travels as mail; mail for a session whose
 * turn has ended starts a new turn there. No call here waits for another agent's work.
 */
export class Orchestrator {
  private readonly limits: OrchestratorLimits;
  /**
   * Tasks a runtime procedure (the review loop) is waiting on. What happens to such a task is handed
   * to the procedure, which decides what the coordinator hears; the coordinator is not woken per step.
   */
  /** Workers told once that they ended a turn without reporting (see turnEnded): the second time, their step has failed. */
  private readonly nudged = new Set<string>();
  private readonly observers = new Map<string, (event: TaskEvent) => void>();
  /** For a reviewer about to start: the chat that built what it reviews, so it can be put on a different model family. */
  /** Jobs whose work is being added to the project now: no new work starts in their copy until it is done. */
  readonly landing = new Set<string>();
  private readonly rivals = new Map<string, { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] }>();
  /** Background work started by a call that has already returned (starting a worker's runner, delivering mail). */
  private readonly background = new Set<Promise<unknown>>();

  constructor(private readonly deps: OrchestratorDeps) {
    this.limits = { maxDepth: deps.limits?.maxDepth ?? 2, maxParallel: deps.limits?.maxParallel ?? 4 };
    deps.sessions.onTurnEnded((ended) => this.later(this.turnEnded(ended)));
    deps.sessions.onOpened((session) => this.later(this.deliverPending(session.id)));
    deps.sessions.onRuntimeAnswer((sessionId, question, answer) => this.userAnswered(sessionId, question, 'optionId' in answer ? answer.optionId : 'text' in answer ? answer.text : undefined));
    deps.sessions.onOwnAnswers((sessionId, answers) => this.ownAnswered(sessionId, answers));
  }

  /** Resolves when nothing started in the background is still under way. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.background.size) {
      await Promise.all([...this.background]);
    }
  }

  private later(work: Promise<unknown>): void {
    const tracked = work
      .catch(() => this.deps.log.warn('orchestration.background_failed', {}))
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** For a runtime procedure: resolves when the task's worker reports, or when its dispatch ends some other way. */
  observe(taskId: string): Promise<TaskEvent> {
    return new Promise((resolve) => this.observers.set(taskId, resolve));
  }

  private notify(taskId: string, event: TaskEvent): boolean {
    const observer = this.observers.get(taskId);
    if (!observer) {
      return false;
    }
    this.observers.delete(taskId);
    observer(event);
    return true;
  }

  /** For a runtime procedure: one task given to one agent, on the run's behalf. Returns the event that ends it. */
  startTask(run: Run, input: { title: string; spec: string; role: TaskRole; agent: string; sessionId?: string; worktree?: WorktreeChoice; differFromSession?: string; secondOpinion?: boolean; /** The size of the check a review is part of: its effort follows it (D.7). */ tier?: Tier; /** The review round (1 = initial check, 2+ = re-check of prior findings). */ round?: number; route?: SessionRoute; /** The agent may look and answer, not change files, whatever it is usually allowed. */ lookOnly?: boolean; /** The agent may change files, even one that usually only looks (knowledge upkeep writes the topic's files). */ mayChange?: boolean; /** Folders outside its working folder it may work in too (a knowledge topic kept in Relay's records). */ folders?: string[]; /** Part of merging the job's work itself (settling a clash), so not held back while that is under way. */ whileMerging?: boolean; /** A step of the new core's pipeline (`CoreStep`): how its end is known, and the name it is found again by. */ core?: CoreStep }): Outcome<{ taskId: string; dispatchId: string; ended: Promise<TaskEvent> }> {
    const caller = run.coordinatorSessionId;
    const created = this.taskCreate(caller, { runId: run.id, title: input.title, spec: input.spec, role: input.role });
    if (!created.ok) {
      return created;
    }
    const taskId = created.value.taskId as string;
    // A task that must only look is never given to a chat that may change files: a new chat is opened for it
    const reuse = input.sessionId && input.lookOnly && !this.deps.journal.getSession(input.sessionId)?.runner?.lookOnly ? undefined : input.sessionId;
    const ended = this.observe(taskId);
    if (input.differFromSession || input.tier || input.round || input.route || input.lookOnly || input.mayChange || input.folders?.length || input.core) {
      const options = { differFromSession: input.differFromSession, secondOpinion: input.secondOpinion, tier: input.tier, round: input.round, route: input.route, lookOnly: input.lookOnly, mayChange: input.mayChange, folders: input.folders, core: input.core };
      this.rivals.set(taskId, options);
      // (kept with the task too: one restarted after the window closed is started the same way)
      this.deps.store.setTaskOptions(taskId, JSON.parse(JSON.stringify(options)) as Record<string, unknown>);
    }
    const started = this.workerStart(caller, { taskId, agent: input.agent, sessionId: reuse, worktree: input.worktree, byRelay: true, whileMerging: input.whileMerging });
    if (!started.ok) {
      this.observers.delete(taskId);
      this.rivals.delete(taskId);
      this.deps.store.setTaskState(taskId, 'failed', { result: { reason: 'not_started' } });
      return started;
    }
    return ok({ taskId, dispatchId: started.value.dispatchId as string, ended });
  }

  /**
   * A task that only looks and answers (research, a diagnosis, a design question): whoever does it may not change
   * files, and works in its coordinator's own folder. In a chat that is not building a slice, every task is one: a
   * change to the project is a slice (stage 2, docs/plans/relay-app.md B.1).
   */
  lookOnlyTask(taskId: string): void {
    const options = { ...((this.deps.store.taskOptions(taskId) as Record<string, unknown> | undefined) ?? {}), lookOnly: true };
    this.rivals.set(taskId, options);
    this.deps.store.setTaskOptions(taskId, options);
  }

  /** For a runtime procedure: its one message to the coordinator, when it ends. */
  notifyCoordinator(run: Run, coordinatorSessionId: string, mail: { subject: string; body: string; payload: Record<string, unknown> }): void {
    const copy = this.inItsCopy(run);
    this.send({ runId: run.id, from: 'relay', to: coordinatorSessionId, type: 'worker_done', ...mail, body: copy ? `${mail.body}\n${copy}` : mail.body });
  }

  /**
   * For the coordinator, when a job's work is in its own copy of the project: where it is, and that it
   * reaches the project only by being added (Relay does it, or the user from Home), never by copying.
   * Copying it as well puts the same files in the project twice.
   */
  inItsCopy(run: Run): string {
    const copy = run.worktreeId ? this.deps.worktrees?.get(run.worktreeId) : undefined;
    return copy?.state === 'ready'
      ? `The work is in the job's own copy of the project (${copy.path}). It reaches the project only when it is added, and Relay does that: a checked build of a slice is merged by itself, and anything written under .relay/ (a plan, knowledge) goes to the project's own .relay/ by itself, which Relay keeps committed. Do not tell the user to add either. Only other code, built outside the roadmap, waits for the user: once this job is at rest it is listed under Needs you on Relay's Home, to add or throw away. Do not copy files from the copy into the project yourself.`
      : '';
  }

  /**
   * Run once at start-up, after the store's own recovery: a dispatch that was under way has no
   * runner any more. It is `abandoned`, its task failed with the reason, and its coordinator is
   * written to; the mail is delivered when the coordinator's session is resumed.
   */
  /**
   * After a restart, carrying on: a go at a task that was being started when the window closed (its
   * agent never got the task) is started afresh, with the same agent, and its chat if it had one.
   * The task stays the same, so whatever waits on it (a build, check and review) hears its report.
   */
  restartUnconfirmed(cutLoops: string[] = []): number {
    const { store, journal, sessions } = this.deps;
    let restarted = 0;
    // (a build that could not be picked up is handed back to its coordinator: its workers are not started again)
    const cutRuns = new Set(cutLoops.map((loopId) => store.getLoop(loopId)?.runId));
    // A go cut off before its agent got the task: still starting, or marked ready a moment before the task was sent
    const neverGot = (dispatch: Dispatch) => dispatch.state === 'start_unknown' || (dispatch.state === 'ready' && !!dispatch.sessionId && !journal.listTurns(dispatch.sessionId).some((turn) => turn.source === 'dispatch' && turn.createdAt >= dispatch.createdAt));
    for (const run of store.listRuns().filter((candidate) => candidate.state === 'active' && !cutRuns.has(candidate.id))) {
      for (const dispatch of this.activeDispatches(run.id).filter(neverGot)) {
        if (dispatch.sessionId && sessions.isLive(dispatch.sessionId)) {
          continue;
        }
        const task = store.getTask(dispatch.taskId) as Task;
        store.setDispatchState(dispatch.id, 'abandoned', { lastError: 'host_restart' });
        const again = store.createDispatch({ taskId: task.id, agentName: dispatch.agentName, sessionId: dispatch.sessionId });
        if (!again.ok) {
          continue;
        }
        const session = dispatch.sessionId ? journal.getSession(dispatch.sessionId) : undefined;
        // (in the job's own copy when it has one, or for a build; else where it was going to work)
        this.later(this.launch(run, task, again.value, run.worktreeId || task.role === 'build' ? 'run' : 'current', session, true));
        restarted++;
      }
    }
    if (restarted) {
      this.deps.log.info('orchestration.restarted_unconfirmed', { restarted });
    }
    return restarted;
  }

  recover(cutLoops: string[] = []): number {
    const { store } = this.deps;
    let abandoned = 0;
    const cutLoopRuns = new Set(cutLoops.map((loopId) => store.getLoop(loopId)?.runId));
    // A build, check and review that was under way has nothing driving it any more: its coordinator is told, once
    for (const loopId of cutLoops) {
      const loop = store.getLoop(loopId);
      const run = loop && store.getRun(loop.runId);
      if (loop && run) {
        this.send({ runId: run.id, from: 'relay', to: loop.callerSessionId, type: 'escalation', subject: `Cut off by a restart: ${loop.title}`, body: `Relay was restarted while this was being built, checked and reviewed (try ${loop.round} of ${loop.maxRounds}). The files changed so far are kept in the job's folder. Start it again with review_loop_start, giving run ${run.id}, and say in the task that work may already be partly done.`, payload: { loopId, reason: 'interrupted' } });
      }
    }
    for (const run of store.listRuns().filter((candidate) => candidate.state === 'active')) {
      // A worker that was being stopped when the window closed, or whose runner's exit could not be seen: after a
      // restart its runner is surely gone. It is stopped, so it no longer holds the job open or a worker's place
      for (const dispatch of this.activeDispatches(run.id).filter((candidate) => candidate.state === 'stop_unknown')) {
        store.setDispatchState(dispatch.id, 'stopped');
        const task = store.getTask(dispatch.taskId);
        if (task && (task.state === 'dispatched' || task.state === 'blocked')) {
          store.setTaskState(task.id, 'failed', { result: { reason: 'stopped', dispatchId: dispatch.id } });
        }
      }
      for (const dispatch of this.activeDispatches(run.id).filter((candidate) => candidate.state === 'ready' || candidate.state === 'start_unknown')) {
        if (dispatch.sessionId && this.deps.sessions.isLive(dispatch.sessionId)) {
          continue;
        }
        // Not cut off at all: its agent had asked something and ended its turn to wait for the answer. Nothing of
        // it was running when the window closed, so it goes on waiting; the answer starts its chat again
        if (dispatch.state === 'ready' && dispatch.sessionId && !cutLoopRuns.has(run.id) && this.deps.journal.listTurns(dispatch.sessionId).at(-1)?.state === 'ended' && this.isWaiting(dispatch.sessionId, dispatch)) {
          continue;
        }
        const task = store.getTask(dispatch.taskId) as Task;
        store.setDispatchState(dispatch.id, 'abandoned', { lastError: 'host_restart' });
        // (a procedure that was picked up again and is waiting on this task hears that it will not finish)
        const watched = this.notify(task.id, { kind: 'ended', reason: 'interrupted' });
        if (task.state === 'dispatched' || task.state === 'blocked') {
          store.setTaskState(task.id, 'failed', { result: { reason: 'interrupted', dispatchId: dispatch.id } });
        }
        abandoned++;
        // (a worker of a build, check and review: its coordinator hears about the whole of it, once)
        if (watched || cutLoopRuns.has(run.id)) {
          continue;
        }
        this.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} was interrupted: ${task.title}`, body: 'The window closed while this worker was on the task. What it had done is in its folder; it did not report. The task is recorded as failed; start it again if it is still wanted.', payload: { taskId: task.id, dispatchId: dispatch.id, reason: 'interrupted' } });
      }
    }
    if (abandoned) {
      this.deps.log.info('orchestration.recovered', { abandoned });
    }
    return abandoned;
  }

  // Runs and tasks

  runCreate(caller: string, input: { objective: string; specPath?: string }): Reply {
    const session = this.deps.journal.getSession(caller);
    if (!session) {
      return refuse('not_found', `session ${caller} does not exist`);
    }
    if (this.depthOf(session) >= this.limits.maxDepth) {
      return refuse('conflict', `workers may not start runs of their own at this depth (limit ${this.limits.maxDepth}); do the work yourself or report back`);
    }
    // (one job per slice: a slice already being built in another job is not started a second time, whatever form its path is given in)
    if (input.specPath) {
      const key = sliceKey(input.specPath);
      // (another job of it that is really at work: its chat working, or a build of it running. A job of a failed
      // build that was left open is no bar to starting it again)
      const atWork = (run: { id: string; coordinatorSessionId: string }) => ['working', 'starting'].includes(this.deps.journal.getSession(run.coordinatorSessionId)?.state ?? '') || this.deps.store.listLoops(run.id).some((loop) => loop.state === 'running');
      const other = this.deps.store.listRuns().find((run) => run.state === 'active' && run.specPath && sliceKey(run.specPath) === key && run.coordinatorSessionId !== caller && atWork(run));
      if (other) {
        return refuse('conflict', `that slice is already being built in another job (${other.id}); it is not started a second time`);
      }
    }
    const run = this.deps.store.createRun({ objective: input.objective, coordinatorSessionId: caller, specPath: input.specPath, worktreeId: session.worktreeId });
    this.deps.log.info('run.created', { runId: run.id, coordinator: caller });
    return ok({ runId: run.id, state: run.state, next: 'Create tasks with task_create, then start workers with worker_start.' });
  }

  taskCreate(caller: string, input: { runId: string; title: string; spec: string; role?: TaskRole; dependsOn?: string[] }): Reply {
    const run = this.activeRunOf(caller, input.runId);
    if (!run.ok) {
      return run;
    }
    const known = new Set(this.deps.store.listTasks(input.runId).map((task) => task.id));
    const unknown = (input.dependsOn ?? []).filter((id) => !known.has(id));
    if (unknown.length) {
      return refuse('conflict', `unknown tasks in dependsOn: ${unknown.join(', ')}`);
    }
    const task = this.deps.store.createTask({ runId: input.runId, title: input.title, spec: input.spec, role: input.role ?? 'other', dependsOn: input.dependsOn });
    this.readyTasks(input.runId);
    const state = this.deps.store.getTask(task.id)?.state;
    return ok({ taskId: task.id, state, next: state === 'ready' ? 'Start it with worker_start.' : 'It becomes ready when the tasks it depends on are completed.' });
  }

  /** Marks the run finished. Refused while a task is unfinished or a worker is still on one. */
  runFinish(caller: string, input: { runId: string; outcome: 'completed' | 'failed'; summary?: string }): Reply {
    const run = this.activeRunOf(caller, input.runId);
    if (!run.ok) {
      return run;
    }
    // A slice's job is Relay's to close, once the slice's work is merged: until then the owner may still ask for
    // changes, which go back to the same job. Closing it here would leave that with nowhere to go
    if (run.value.specPath && this.deps.store.landedAt(input.runId) === null) {
      this.deps.log.info('run.finish_kept_open', { runId: input.runId });
      return ok({ runId: input.runId, state: run.value.state, next: "This is a slice's job: Relay closes it by itself once the slice's work is merged, so the user can still ask for changes on it. There is nothing to close; tell the user where the slice stands." });
    }
    const tasks = this.deps.store.listTasks(input.runId);
    const open = tasks.filter((task) => !isTerminal(TASK_TRANSITIONS, task.state) && task.state !== 'failed');
    const active = this.activeDispatches(input.runId);
    if (active.length || (input.outcome === 'completed' && open.length)) {
      return refuse(
        'conflict',
        `the run is not finished: ${active.length} worker${active.length === 1 ? ' is' : 's are'} still working, ${open.length} task${open.length === 1 ? ' is' : 's are'} not completed. Wait for their reports, or stop them first.`,
      );
    }
    if (input.outcome === 'completed' && tasks.some((task) => task.state === 'failed')) {
      return refuse('conflict', 'a task of this run failed; a run with a failed task cannot be recorded as completed. Retry the task or finish the run as failed.');
    }
    this.deps.store.setRunState(input.runId, input.outcome);
    this.deps.log.info('run.finished', { runId: input.runId, outcome: input.outcome });
    return ok({ runId: input.runId, state: input.outcome });
  }

  // Workers

  /**
   * Starts one attempt at a task and returns at once. The worker's runner is started in the
   * background; its report, or the failure to start, arrives as mail.
   */
  /**
   * Whether the agent in a chat may give work to another agent: its file's `handoffs` says who.
   * An agent with no file may ask anyone.
   */
  /** Whether the team has an agent of this name. */
  hasAgent(agent: string): boolean {
    return this.deps.agents().some((candidate) => candidate.name === agent);
  }

  mayGive(caller: string, agent: string): Outcome<true> {
    const from = this.deps.agents().find((candidate) => candidate.name === this.deps.journal.getSession(caller)?.agentName);
    if (!from?.handoffs || from.handoffs.includes(agent)) {
      return ok(true);
    }
    return refuse('conflict', `${from.name} may not give work to ${agent}. ${from.handoffs.length ? `It may give work to: ${from.handoffs.join(', ')}.` : 'It gives work to nobody: do the work yourself, or tell the user who should do it.'}`);
  }

  /** How many tries a build, check and review started from this chat gets: its agent's `max-rounds`, or 3. */
  triesFor(caller: string): number {
    return this.deps.agents().find((candidate) => candidate.name === this.deps.journal.getSession(caller)?.agentName)?.maxRounds ?? 3;
  }

  workerStart(caller: string, input: { taskId: string; agent: string; worktree?: WorktreeChoice; sessionId?: string; byRelay?: boolean; whileMerging?: boolean }): Reply {
    const { store, journal } = this.deps;
    const task = store.getTask(input.taskId);
    const run = task && this.activeRunOf(caller, task.runId);
    if (!task || !run) {
      return refuse('not_found', `task ${input.taskId} does not exist`);
    }
    if (!run.ok) {
      return run;
    }
    if (task.state !== 'ready') {
      return refuse('conflict', `task ${task.id} is ${task.state}; only a ready task can be started`);
    }
    if (this.landing.has(task.runId) && !input.whileMerging) {
      return refuse('conflict', 'this job\'s work is being added to the project right now; give the task again in a minute, when that is done');
    }
    if (!this.deps.agents().some((agent) => agent.name === input.agent)) {
      return refuse('conflict', `there is no agent named ${input.agent}. Agents: ${this.deps.agents().map((agent) => agent.name).join(', ')}`);
    }
    // (work Relay itself hands out, such as a reviewer a rule requires, is not the caller's choice)
    const allowed = input.byRelay ? ok(true as const) : this.mayGive(caller, input.agent);
    if (!allowed.ok) {
      return allowed;
    }
    const running = this.activeDispatches(task.runId).length;
    if (running >= this.limits.maxParallel) {
      return refuse('conflict', `${running} workers are already running in this run (limit ${this.limits.maxParallel}); wait for one to report`);
    }
    // A follow-up goes to the same session, which already has the earlier conversation
    const asked = input.sessionId ? journal.getSession(input.sessionId) : undefined;
    if (input.sessionId && (!asked || asked.parentSessionId !== caller || asked.agentName !== input.agent)) {
      return refuse('conflict', `session ${input.sessionId} is not one of your ${input.agent} workers`);
    }
    // (a chat whose folder is gone, such as a job's copy removed when its work was added, is not reused: a new one is opened)
    const reuse = asked && (!asked.cwd || fs.existsSync(asked.cwd)) ? asked : undefined;
    const created = store.createDispatch({ taskId: task.id, agentName: input.agent, sessionId: reuse?.id });
    if (!created.ok) {
      return created;
    }
    store.setTaskState(task.id, 'dispatched');
    this.deps.log.info('dispatch.created', { runId: task.runId, taskId: task.id, dispatchId: created.value.id, attempt: created.value.attempt, agent: input.agent });
    // (a helper that only looks works in its coordinator's own folder: it changes nothing, so it needs no copy)
    const looks = (store.taskOptions(task.id) as { lookOnly?: boolean } | undefined)?.lookOnly === true;
    this.later(this.launch(run.value, task, created.value, input.worktree ?? (looks ? 'current' : 'run'), reuse));
    return ok({
      dispatchId: created.value.id,
      taskId: task.id,
      state: 'starting',
      next: 'The worker runs on its own. End your turn when you have nothing else to do; its report will arrive as a message.',
    });
  }

  private async launch(run: Run, task: Task, dispatch: Dispatch, worktree: WorktreeChoice, reuse: Session | undefined, firstTime = false): Promise<void> {
    const { store, journal, sessions } = this.deps;
    const coordinator = journal.getSession(run.coordinatorSessionId) as Session;
    let session = reuse;
    /** Why its folder was refused, when it was (one writer at a time in a job's copy). */
    let refused: string | undefined;
    let openDetail: string | undefined;
    try {
      if (session) {
        // (a chat being reused keeps its own settings: what was meant for opening a new one is dropped)
        this.rivals.delete(task.id);
      }
      if (session && !sessions.isLive(session.id)) {
        const resumed = await sessions.resume(session.id);
        if (!resumed.ok) {
          openDetail = resumed.detail;
        }
        session = resumed.ok ? resumed.value : undefined;
      } else if (!session) {
        const folder = (await this.deps.folderFor?.({ run, task, coordinator, worktree })) ?? { cwd: coordinator.cwd ?? process.cwd(), worktreeId: coordinator.worktreeId };
        const agent = this.deps.agents().find((candidate) => candidate.name === dispatch.agentName);
        const opened = await sessions.open({
          agentName: dispatch.agentName,
          runnerKind: agent?.runnerKind ?? 'generic',
          cwd: folder.cwd,
          worktreeId: folder.worktreeId,
          parentSessionId: coordinator.id,
          dispatchId: dispatch.id,
          ...(this.rivals.get(task.id) ?? (this.deps.store.taskOptions(task.id) as { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] } | undefined) ?? {}),
          // (the pipeline's own name for the step is the task's, not the chat's)
          ...{ core: undefined },
        });
        this.rivals.delete(task.id);
        if (!opened.ok) {
          openDetail = opened.detail;
        }
        session = opened.ok ? opened.value : undefined;
      }
    } catch (error) {
      session = undefined;
      refused = error instanceof Error && /^\S+ is already changing files in this job's copy/.test(error.message) ? error.message : undefined;
    }
    // (stopped while its runner was starting)
    if (store.getDispatch(dispatch.id)?.state !== 'starting') {
      if (session && !reuse) {
        await sessions.close(session.id);
      }
      return;
    }
    if (!session) {
      // (Relay is closing: the start was cut off, it did not fail. It is left "starting", and started again at the next start.)
      if (sessions.closing) {
        return;
      }
      const reason = refused ? 'copy_in_use' : 'runner_start_failed';
      const detail = refused ?? openDetail;
      store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
      store.setTaskState(task.id, 'failed', { result: { reason, ...(detail ? { summary: detail } : {}) } });
      if (this.notify(task.id, { kind: 'ended', reason })) {
        return;
      }
      this.send({ runId: run.id, from: 'relay', to: coordinator.id, type: 'escalation', subject: `${dispatch.agentName} could not be started`, body: refused ? `Task "${task.title}" was not started: ${refused}` : `The runner for ${dispatch.agentName} did not start, so task "${task.title}" was not worked on. Start it again with worker_start (another agent may work), or finish the run as failed.`, payload: { taskId: task.id, dispatchId: dispatch.id, reason } });
      return;
    }
    store.setDispatchState(dispatch.id, 'ready', { sessionId: session.id });
    // Shown in the coordinator's chat, under the turn that started it
    journal.upsertItem({
      sessionId: coordinator.id,
      itemId: `worker:${dispatch.id}`,
      kind: 'notice',
      payload: { noticeKind: 'worker', dispatchId: dispatch.id, taskId: task.id, runId: run.id, workerSessionId: session.id, agent: dispatch.agentName, title: task.title },
    });
    const message = store.sendMessage({
      runId: run.id,
      from: coordinator.id,
      to: session.id,
      type: 'dispatch',
      subject: task.title,
      body: workerPreamble({ run, task, dispatch: store.getDispatch(dispatch.id) as Dispatch, coordinator: coordinator.agentName, followUp: !!reuse && !firstTime, ends: this.coreStep(task.id)?.ends }),
      payload: { taskId: task.id, dispatchId: dispatch.id },
    });
    await this.deliver(message);
  }

  /** The worker's one report for its dispatch. */
  reportDone(caller: string, input: { taskId: string; dispatchId: string; outcome: DispatchOutcome; summary: string; files?: string[]; /** Each file's reason, one short line: kept with the record of what it changed (FileChanges). */ changes?: { file: string; why: string }[]; verdict?: Verdict } & ReportedProof): Reply {
    const { store } = this.deps;
    const dispatch = store.getDispatch(input.dispatchId);
    if (!dispatch || dispatch.taskId !== input.taskId) {
      return refuse('not_found', `dispatch ${input.dispatchId} of task ${input.taskId} does not exist`);
    }
    if (dispatch.sessionId !== caller) {
      this.deps.log.warn('dispatch.report_refused', { dispatchId: dispatch.id, caller, reason: 'not_the_worker' });
      return refuse('conflict', 'only the worker a dispatch was given to can report for it');
    }
    if (dispatch.outcome !== null || dispatch.state !== 'ready') {
      return refuse('conflict', `this dispatch has already ended (${dispatch.state}); a dispatch is reported once`);
    }
    const task = store.getTask(dispatch.taskId) as Task;
    const run = store.getRun(task.runId) as Run;
    if (task.role === 'review' && input.outcome === 'succeeded' && !input.verdict) {
      return refuse('conflict', 'this is a review task: report it with a verdict, "approved", "approved_with_fixes" or "changes_needed"');
    }
    store.setDispatchState(dispatch.id, input.outcome, { outcome: input.outcome });
    // Only the active dispatch may finish its task, and a reported failure is never a completion
    // (a file named with a reason counts as named among its files too)
    const files = [...new Set([...(input.files ?? []), ...(input.changes ?? []).map((change) => change.file)])];
    const result = { summary: input.summary, files, dispatchId: dispatch.id, ...(input.changes?.length ? { changes: input.changes } : {}), ...(input.verdict ? { verdict: input.verdict } : {}), ...(input.covers?.length ? { covers: input.covers } : {}), ...(input.findings?.length ? { findings: input.findings } : {}), ...(input.plain?.trim() ? { plain: input.plain.trim() } : {}), ...(input.answers?.length ? { answers: input.answers } : {}), ...(input.rulings?.length ? { rulings: input.rulings } : {}), ...(input.doesNow?.trim() ? { doesNow: input.doesNow.trim() } : {}) };
    if (task.state === 'dispatched' || task.state === 'blocked') {
      if (task.state === 'blocked') {
        store.setTaskState(task.id, 'dispatched');
      }
      store.setTaskState(task.id, input.outcome === 'succeeded' ? 'completed' : 'failed', { result });
    }
    this.readyTasks(run.id);
    this.deps.log.info('dispatch.reported', { runId: run.id, taskId: task.id, dispatchId: dispatch.id, outcome: input.outcome, files: (input.files ?? []).length });
    // (a step of the new core's pipeline is Relay's own to follow: its record changing is the signal. The chat in charge
    // is never woken for it, whether or not this run of Relay is the one that gave the step, so a builder that reports
    // after a restart costs no reply of Lead's and leaves it nothing to act on)
    if (this.notify(task.id, { kind: 'reported', outcome: input.outcome, summary: input.summary, files: input.files ?? [], verdict: input.verdict, dispatchId: dispatch.id, sessionId: caller }) || this.coreStep(task.id)) {
      return ok({ dispatchId: dispatch.id, state: input.outcome, next: 'Reported. End your turn now.' });
    }
    const ready = this.deps.store.listTasks(run.id).filter((candidate) => candidate.state === 'ready');
    this.send({
      runId: run.id,
      from: caller,
      to: run.coordinatorSessionId,
      type: 'worker_done',
      subject: `${dispatch.agentName} ${input.outcome === 'succeeded' ? 'finished' : 'could not finish'}: ${task.title}`,
      body: [input.summary, input.files?.length ? `Files changed:\n${input.files.map((file) => `- ${file}`).join('\n')}` : '', ready.length ? `Now ready to start: ${ready.map((candidate) => `${candidate.title} (${candidate.id})`).join(', ')}` : '', this.inItsCopy(run)].filter(Boolean).join('\n\n'),
      payload: { taskId: task.id, dispatchId: dispatch.id, outcome: input.outcome, files: input.files ?? [] },
    });
    return ok({ dispatchId: dispatch.id, state: input.outcome, next: 'Reported. End your turn now.' });
  }

  /** Stops a worker. Returns at once; what it started is stopped with it. */
  workerStop(caller: string, input: { dispatchId: string }): Reply {
    const dispatch = this.deps.store.getDispatch(input.dispatchId);
    const task = dispatch && this.deps.store.getTask(dispatch.taskId);
    if (!dispatch || !task) {
      return refuse('not_found', `dispatch ${input.dispatchId} does not exist`);
    }
    const run = this.activeRunOf(caller, task.runId);
    if (!run.ok) {
      return run;
    }
    if (isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
      return refuse('conflict', `dispatch ${dispatch.id} has already ended (${dispatch.state})`);
    }
    this.later(this.stopDispatch(dispatch.id, { closeSession: true, taskTo: 'ready' }));
    return ok({ dispatchId: dispatch.id, state: 'stopping', next: 'The task is ready to be started again once the worker has stopped.' });
  }

  /** What a worker said and did, after the fact, cut to the last `limit` entries. */
  workerRead(caller: string, input: { dispatchId: string; limit?: number }): Reply {
    const dispatch = this.deps.store.getDispatch(input.dispatchId);
    const session = dispatch?.sessionId ? this.deps.journal.getSession(dispatch.sessionId) : undefined;
    if (!dispatch || !session || session.parentSessionId !== caller) {
      return refuse('not_found', `dispatch ${input.dispatchId} is not one of your workers`);
    }
    const entries = this.deps.journal
      .listItems(session.id)
      .filter((item) => !item.hidden && (item.kind === 'assistant_message' || item.kind === 'summary' || item.kind === 'tool_call' || item.kind === 'notice'))
      .slice(-(input.limit ?? 20))
      .map((item) => (item.kind === 'tool_call' ? `[tool] ${String(item.payload.title ?? '')} (${String(item.payload.state ?? '')})` : item.kind === 'notice' ? `[${String(item.payload.noticeKind)}]` : String(item.payload.text ?? '')));
    return ok({ dispatchId: dispatch.id, state: dispatch.state, sessionState: session.state, transcript: entries });
  }

  // Mail

  /** A worker's question to its coordinator. Returns at once; the answer arrives as mail. */
  ask(caller: string, input: { question: string }): Reply {
    const found = this.dispatchOf(caller);
    if (!found) {
      return refuse('conflict', 'you are not working on a dispatch; use ask_user to ask the user');
    }
    const message = this.send({ runId: found.run.id, from: caller, to: found.run.coordinatorSessionId, type: 'question', subject: `Question about: ${found.task.title}`, body: input.question, payload: { taskId: found.task.id, dispatchId: found.dispatch.id } });
    return ok({ messageId: message.id, next: 'Asked. End your turn; the answer will arrive as a new message.' });
  }

  /** A short progress note to the coordinator. It does not start a turn there. */
  /** The job a worker's current task belongs to, when it is working on one. */
  runOfWorker(caller: string): string | undefined {
    return this.dispatchOf(caller)?.run.id;
  }

  status(caller: string, input: { text: string }): Reply {
    const found = this.dispatchOf(caller);
    if (!found) {
      return refuse('conflict', 'you are not working on a dispatch');
    }
    this.send({ runId: found.run.id, from: caller, to: found.run.coordinatorSessionId, type: 'status', subject: `Status: ${found.task.title}`, body: input.text, payload: { taskId: found.task.id, dispatchId: found.dispatch.id } });
    return ok({ next: 'Noted. Carry on.' });
  }

  /** A message to a worker of yours (by dispatch id) or, from a worker, to the coordinator. */
  sendMail(caller: string, input: { to: string; subject: string; body: string }): Reply {
    const target = this.resolveRecipient(caller, input.to);
    if (!target) {
      return refuse('not_found', `${input.to} is not someone you can write to: use a dispatch id of one of your workers, or "coordinator"`);
    }
    const message = this.send({ runId: target.runId, from: caller, to: target.sessionId, type: 'answer', subject: input.subject, body: input.body, payload: target.payload });
    return ok({ messageId: message.id });
  }

  /** An answer to a message, sent to whoever wrote it. */
  reply(caller: string, input: { messageId: string; body: string }): Reply {
    const original = this.deps.store.getMessage(input.messageId);
    if (!original || original.to !== caller) {
      return refuse('not_found', `message ${input.messageId} was not sent to you`);
    }
    const message = this.send({ runId: original.runId, from: caller, to: original.from, type: 'answer', subject: `Re: ${original.subject}`, body: input.body, payload: original.payload, threadId: original.threadId ?? original.id });
    return ok({ messageId: message.id });
  }

  /** The caller's unread mail, marked read by this call. */
  inbox(caller: string): Reply {
    const unread = this.deps.store.inbox(caller, { unreadOnly: true });
    for (const message of unread) {
      this.deps.store.markMessageRead(message.id);
    }
    return ok({ messages: unread.map((message) => ({ id: message.id, type: message.type, from: this.nameOf(message.from), subject: message.subject, body: message.body, ...(message.payload ?? {}) })) });
  }

  // Gates

  /** Blocks a task on a decision. A worker's gate goes to its coordinator; a coordinator's goes to the user. */
  gateCreate(caller: string, input: { taskId: string; question: string; options: string[] }): Reply {
    const { store } = this.deps;
    const task = store.getTask(input.taskId);
    const run = task && store.getRun(task.runId);
    if (!task || !run) {
      return refuse('not_found', `task ${input.taskId} does not exist`);
    }
    const worker = this.dispatchOf(caller);
    const isCoordinator = run.coordinatorSessionId === caller;
    if (!isCoordinator && worker?.task.id !== task.id) {
      return refuse('conflict', 'a gate can be raised by the task\'s worker or by the run\'s coordinator');
    }
    const gate = store.createGate({ taskId: task.id, question: input.question, options: input.options });
    if (!gate.ok) {
      return gate;
    }
    if (task.state !== 'blocked' && TASK_TRANSITIONS[task.state].includes('blocked')) {
      store.setTaskState(task.id, 'blocked');
    }
    if (isCoordinator) {
      this.deps.sessions.askUser(caller, { title: input.question, options: input.options.map((option) => ({ id: option, label: option })), context: { gateId: gate.value.id } });
    } else {
      this.send({ runId: run.id, from: caller, to: run.coordinatorSessionId, type: 'decision_gate', subject: `Decision needed: ${task.title}`, body: `${input.question}\n\nOptions: ${input.options.join(' | ')}\n\nAnswer with gate_resolve (gate ${gate.value.id}).`, payload: { taskId: task.id, gateId: gate.value.id } });
    }
    return ok({ gateId: gate.value.id, state: 'open', next: 'The task is blocked until this is answered. End your turn; the answer will arrive as a new message.' });
  }

  /** Answers a gate. `by` is the coordinator's session id, or 'user'. The first answer stands. */
  gateResolve(by: string, input: { gateId: string; resolution: string }): Reply {
    const { store } = this.deps;
    const gate = store.getGate(input.gateId);
    const task = gate && store.getTask(gate.taskId);
    const run = task && store.getRun(task.runId);
    if (!gate || !task || !run) {
      return refuse('not_found', `gate ${input.gateId} does not exist`);
    }
    if (by !== 'user' && by !== run.coordinatorSessionId) {
      return refuse('conflict', 'a gate is answered by the run\'s coordinator or by the user');
    }
    const resolved = store.resolveGate(gate.id, { resolution: input.resolution, resolvedBy: by === 'user' ? 'user' : this.nameOf(by) });
    if (!resolved.ok) {
      return resolved;
    }
    this.unblock(task, run, resolved.value, by);
    return ok({ gateId: gate.id, state: 'resolved', resolution: input.resolution });
  }

  private unblock(task: Task, run: Run, gate: Gate, by: string): void {
    const { store } = this.deps;
    const current = store.getTask(task.id) as Task;
    const active = store.listDispatches(task.id).find((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state));
    if (current.state === 'blocked' && store.listRunGates(run.id).every((other) => other.taskId !== task.id || other.state === 'resolved')) {
      store.setTaskState(task.id, active ? 'dispatched' : 'pending');
      this.readyTasks(run.id);
    }
    // Whoever is waiting on the answer hears it: the worker on the task, or else the coordinator
    const waiting = active?.sessionId ?? run.coordinatorSessionId;
    if (waiting !== by) {
      this.send({ runId: run.id, from: by === 'user' ? 'user' : by, to: waiting, type: 'answer', subject: `Decided: ${task.title}`, body: `${gate.question}\n\nDecision: ${gate.resolution}`, payload: { taskId: task.id, gateId: gate.id, ...(active ? { dispatchId: active.id } : {}) } });
    }
  }

  /** The user answered a card Relay put up for a tool: a decision that blocks a task (a gate). */
  private userAnswered(sessionId: string, question: Item, answer: string | undefined): void {
    if (answer === undefined) {
      return;
    }
    if (question.payload.consent || question.payload.changeReview || question.payload.upkeep || question.payload.workflow || question.payload.ownerGo) {
      return; // a consent card, "keep these changes?", or the owner's go Lead asked for: whoever put it up acts on the answer, and tells the agent
    }
    if (typeof question.payload.gateId === 'string') {
      this.gateResolve('user', { gateId: question.payload.gateId, resolution: answer });
      // The coordinator raised it, so the coordinator is who hears the decision
      const gate = this.deps.store.getGate(question.payload.gateId);
      const task = gate && this.deps.store.getTask(gate.taskId);
      if (gate && task && !this.deps.store.listDispatches(task.id).some((dispatch) => !isTerminal(DISPATCH_TRANSITIONS, dispatch.state))) {
        return; // unblock() already wrote to the coordinator
      }
    }
    // (an agent's own question does not come here: its answers are told together, see `ownAnswered`)
    this.later(this.wake(sessionId, `The user answered "${String(question.payload.title ?? '')}":\n\n${answer}`, 'user'));
  }

  /**
   * The owner answered an agent's own questions: one alone as it always was told; several together as one message,
   * a part for each in the order asked, one they skipped said as skipped. One message starts one reply.
   */
  private ownAnswered(sessionId: string, answers: OwnAnswer[]): void {
    const title = (entry: OwnAnswer) => String(entry.question.payload.title ?? '');
    const allFiles = answers.flatMap((entry) => entry.files ?? []);
    const answerText = (entry: OwnAnswer): string => {
      const raw = (entry.answer ?? '').trim();
      const count = entry.files?.length ?? 0;
      if (raw) {
        return raw;
      }
      return count ? `Uploaded ${count} file${count === 1 ? '' : 's'}.` : '';
    };
    const [only] = answers;
    if (answers.length === 1 && only.answer !== undefined) {
      this.later(this.wake(sessionId, `The user answered "${title(only)}":\n\n${answerText(only)}`, 'user', undefined, allFiles.length ? allFiles : undefined));
      return;
    }
    const given = answers.filter((entry) => entry.answer !== undefined).length;
    const parts = answers.map((entry, index) => `${index + 1}. "${title(entry)}"\n${entry.answer !== undefined ? `Answer: ${answerText(entry)}` : 'Skipped: the user gave no answer to this one. Do not take an answer for granted; ask it again only if you cannot go on without it.'}`);
    const lead = answers.length === 1 ? 'The user skipped your question, without answering it:' : given ? `The user answered your ${answers.length} questions together${given < answers.length ? ` (${given} answered, ${answers.length - given} skipped)` : ''}:` : `The user skipped all ${answers.length} of your questions, without answering them:`;
    this.later(
      this.wake(
        sessionId,
        `${lead}\n\n${parts.join('\n\n')}`,
        'user',
        answers.map((entry) => ({ question: title(entry), answer: entry.answer !== undefined ? answerText(entry) : null })),
        allFiles.length ? allFiles : undefined,
      ),
    );
  }

  /**
   * A question to the user, from any agent. Returns at once; the answer starts a new turn. A slice's question is ONE
   * question: asked by a chat that works on no slice (Lead) while that slice's job has it open, nothing new is asked.
   * Its card is shown in the caller's chat as well, linked to the same question, and the caller is told who asked it
   * and that the answer goes to them (`SliceQuestions.repeats`, the one rule for "the same slice").
   */
  askUser(caller: string, input: { question: string; options?: string[]; details?: string[]; slice?: string; upload?: { label?: string; accept?: string; multiple?: boolean; hint?: string } }): Reply {
    const repeated = this.deps.questions?.repeats(caller, { text: [input.question, ...(input.options ?? []), ...(input.details ?? [])].join('\n'), slice: input.slice, titleOf: this.deps.titleOf });
    if (repeated) {
      const { asked, specPath } = repeated;
      const asker = this.deps.journal.getSession(asked.sessionId)?.agentName ?? 'The agent at work on it';
      const title = String(asked.item.payload.title ?? '');
      const shown = this.deps.sessions.showQuestion(caller, { sessionId: asked.sessionId, itemId: asked.item.itemId }, { specPath });
      this.deps.log.info('question.already_asked', { sessionId: caller, by: asked.sessionId, questionId: asked.item.itemId });
      return ok({
        questionId: asked.item.itemId,
        alreadyAsked: true,
        ...(shown.ok ? { shownAs: shown.value.itemId } : {}),
        next: `${asker} already asked this: "${title}". It is waiting for the owner on the slice (${specPath}); their answer goes to ${asker}, and the slice's build carries on with it. Its card is shown in your chat too. Do not ask it again, and do not stop the slice or do its work yourself: end your turn.`,
      });
    }
    const asked = this.deps.sessions.askUser(caller, {
      title: input.question,
      questionKind: input.options?.length ? 'choice' : 'text',
      // (a line on what choosing it means, when the agent gave one: shown quietly under the choice)
      options: (input.options ?? []).map((option, index) => ({ id: option, label: option, ...(input.details?.[index]?.trim() ? { description: input.details[index].trim() } : {}) })),
      ...(input.upload ? { upload: input.upload } : {}),
    });
    return asked.ok ? ok({ questionId: asked.value.itemId, next: 'Asked. End your turn; the user\'s answer will arrive as a new message.' }) : asked;
  }

  // Stopping

  /**
   * Stops a run from outside (the user, from the board): every worker is stopped, with what it
   * started; every row ends in a terminal state, or in an explicit unknown one when a stop could
   * not be seen to finish.
   */
  async stopRun(runId: string): Promise<Outcome<Run>> {
    const { store } = this.deps;
    const run = store.getRun(runId);
    if (!run) {
      return refuse('not_found', `run ${runId} does not exist`);
    }
    if (isTerminal(RUN_TRANSITIONS, run.state)) {
      return ok(run);
    }
    this.deps.log.info('run.stopping', { runId });
    await Promise.all(this.activeDispatches(runId).map((dispatch) => this.stopDispatch(dispatch.id, { closeSession: true, taskTo: 'failed' })));
    for (const task of store.listTasks(runId)) {
      if (task.state !== 'completed' && task.state !== 'failed') {
        // (a task has no "stopped": it did not complete, and its result says why)
        store.setTaskState(task.id, 'failed', { result: { reason: 'run_stopped' } });
      }
    }
    for (const gate of store.listRunGates(runId).filter((candidate) => candidate.state === 'open')) {
      store.resolveGate(gate.id, { resolution: 'cancelled', resolvedBy: 'relay' });
    }
    for (const check of store.listChecks(runId).filter((candidate) => candidate.state === 'running')) {
      store.finishCheck(check.id, 'interrupted');
    }
    return store.setRunState(runId, 'stopped');
  }

  private async stopDispatch(dispatchId: string, how: { closeSession: boolean; taskTo: 'ready' | 'failed' }): Promise<void> {
    const { store, sessions } = this.deps;
    const dispatch = store.getDispatch(dispatchId);
    if (!dispatch || isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
      return;
    }
    if (dispatch.state !== 'stopping' && dispatch.state !== 'stop_unknown') {
      store.setDispatchState(dispatch.id, 'stopping');
    }
    this.deps.log.info('dispatch.stopping', { dispatchId, sessionId: dispatch.sessionId });
    let unknown = false;
    if (dispatch.sessionId) {
      // What the worker started stops with it
      for (const child of store.listRuns().filter((run) => run.coordinatorSessionId === dispatch.sessionId && run.state === 'active')) {
        await this.stopRun(child.id);
      }
      if (how.closeSession) {
        await sessions.close(dispatch.sessionId);
        unknown = store.listProcesses({ sessionId: dispatch.sessionId }).some((process) => process.state === 'exit_unknown');
      }
    }
    const now = store.getDispatch(dispatch.id)?.state;
    if (now === 'stopping') {
      store.setDispatchState(dispatch.id, unknown ? 'stop_unknown' : 'stopped');
    } else if (now === 'stop_unknown' && !unknown) {
      // (stopped again, and this time its runner is seen to be gone)
      store.setDispatchState(dispatch.id, 'stopped');
    }
    const task = store.getTask(dispatch.taskId);
    if (task && (task.state === 'dispatched' || task.state === 'blocked')) {
      if (how.taskTo === 'ready' && task.state === 'dispatched') {
        store.setTaskState(task.id, 'ready');
      } else {
        store.setTaskState(task.id, 'failed', { result: { reason: 'stopped', dispatchId } });
      }
    }
    this.notify(dispatch.taskId, { kind: 'ended', reason: 'stopped' });
    this.deps.log.info('dispatch.stopped', { dispatchId, state: store.getDispatch(dispatch.id)?.state ?? null });
  }

  // What follows a turn

  private async turnEnded({ session, turn }: TurnEnded): Promise<void> {
    const { store } = this.deps;
    const current = session.dispatchId ? this.currentDispatch(session.id) : undefined;
    // A reply that began before this task was even given (the agent was finishing its last one) was not
    // about this task: its end says nothing about it. The task's own message is read in the next reply.
    const dispatch = current && current.createdAt <= (turn.startedAt ?? turn.createdAt) ? current : undefined;
    if (dispatch && dispatch.state === 'ready') {
      const task = store.getTask(dispatch.taskId) as Task;
      const run = store.getRun(task.runId) as Run;
      const about = { taskId: task.id, dispatchId: dispatch.id };
      const observed = this.observers.has(task.id);
      if (turn.state === 'stopped' && turn.stopReason === 'steered') {
        // Interrupted to be redirected, not stopped: it is still on its task, and its next reply carries on
        return;
      }
      if (turn.state === 'stopped') {
        // The user stopped the worker: recorded as a stop, with the clean-up a stop gets
        await this.stopDispatch(dispatch.id, { closeSession: false, taskTo: 'ready' });
        if (observed) {
          return this.deliverPending(session.id);
        }
        this.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} was stopped by the user: ${task.title}`, body: 'The user stopped this worker. The task is ready again; start it again only if the user wants that.', payload: { ...about, reason: 'stopped_by_user' } });
      } else if (turn.state === 'failed' || session.state === 'failed') {
        // A turn that failed because the AI tool hit a usage limit (e.g. Claude Code's "Internal error: You've hit your
        // weekly limit"): for a pipeline step, leave the dispatch open just like `coreTurnEnded` does for an ended
        // usage-limit reply so SessionManager.afterUsageLimit can retry on another model on the same tool, or the
        // pipeline can give it up as `out_of_usage` and move cleanly to its fallback tool / hold for usage.
        const items = this.deps.journal.listTurnItems(turn.id);
        const said = items
          .filter((item) => item.kind === 'assistant_message')
          .map((item) => String(item.payload.text ?? ''))
          .join('');
        const failedText = items.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
        const limitCut = turn.state === 'failed' && cutOffByUsage({ state: 'failed', stopReason: turn.stopReason ?? 'runner_error', error: typeof failedText === 'string' ? failedText : '' }, said);
        if (limitCut && this.coreStep(task.id)) {
          return this.deliverPending(session.id);
        }
        const reason = limitCut ? 'out_of_usage' : (turn.stopReason ?? 'turn_failed');
        store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
        store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
        if (this.notify(task.id, { kind: 'ended', reason }) || this.coreStep(task.id)) {
          return this.deliverPending(session.id);
        }
        this.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} failed: ${task.title}`, body: `The worker's turn failed (${reason}) before it reported. The task is recorded as failed.`, payload: { ...about, reason } });
      } else if (this.coreStep(task.id) && !this.isWaiting(session.id, dispatch)) {
        // A step of the new core's pipeline: the reply ending is the signal, and nothing depends on a report
        this.coreTurnEnded(session, turn, dispatch, task);
      } else if (!this.isWaiting(session.id, dispatch) && observed) {
        // The first time, it is told so and asked to carry on: an agent that left a command running in the background
        // and ended its turn to wait for it is never woken by that command here, and one that simply stopped short
        // is given the one chance to finish. Its task stays its own meanwhile
        if (!this.nudged.has(dispatch.id) && !this.deps.sessions.closing) {
          this.nudged.add(dispatch.id);
          const sent = this.deps.sessions.send(session.id, {
            source: 'system',
            from: 'Relay',
            text: `[not_finished] You ended your turn without reporting\nrun: ${run.id}\ntask: ${task.id}\ndispatch: ${dispatch.id}\n\nYour task "${task.title}" is still yours, and nothing here wakes you later: a command you left running in the background will not start your next turn. Carry on now from where you were. If you were waiting on a command, look at what it gave (or run it again and wait for it in this turn). When you are done, or if you cannot finish, call report_done once with the task and dispatch above${task.role === 'review' ? ', and your verdict' : ''}.`,
          });
          if (sent.ok) {
            this.deps.log.info('dispatch.nudged', { dispatchId: dispatch.id, taskId: task.id });
            return this.deliverPending(session.id);
          }
        }
        // A procedure's worker that ends without reporting has failed its step: the procedure is told, the dispatch closed
        store.setDispatchState(dispatch.id, 'failed', { lastError: 'no_report' });
        store.setTaskState(task.id, 'failed', { result: { reason: 'no_report', dispatchId: dispatch.id } });
        this.notify(task.id, { kind: 'ended', reason: 'no_report' });
      } else if (!this.isWaiting(session.id, dispatch)) {
        // Ended without a report and without a question outstanding
        const already = store.inbox(run.coordinatorSessionId).some((message) => message.type === 'escalation' && message.payload?.dispatchId === dispatch.id && message.payload?.reason === 'no_report');
        if (!already) {
          this.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} ended without reporting: ${task.title}`, body: `The worker ended its turn without calling report_done. Read what it did with worker_read (dispatch ${dispatch.id}), then either send it a message asking for its report, or stop it with worker_stop.`, payload: { ...about, reason: 'no_report' } });
        }
      }
    }
    await this.deliverPending(session.id);
  }

  /** The pipeline's step a task is, when it is one. */
  coreStep(taskId: string): CoreStep | undefined {
    const core = (this.deps.store.taskOptions(taskId) as { core?: CoreStep } | undefined)?.core;
    return core && (core.ends === 'turn' || core.ends === 'verdict') ? core : undefined;
  }

  /**
   * The reply of an agent on a step of the new core's pipeline ended without a report (rule 3). A builder's step is
   * over: its task is completed, with the end of what it said kept, and Relay measures what it left. A reviewer's
   * reply without a verdict is closed as that, `no_verdict`: the pipeline asks again. A reply cut short by a usage
   * limit is neither: it is left open, picked up by the AI tool's next model when it has one, and otherwise found
   * by the pipeline as an agent that is no longer at its step (`giveUp`).
   */
  private coreTurnEnded(session: Session, turn: Turn, dispatch: Dispatch, task: Task): void {
    const { store, journal } = this.deps;
    const said = journal
      .listTurnItems(turn.id)
      .filter((item) => item.kind === 'assistant_message')
      .map((item) => String(item.payload.text ?? ''))
      .join('');
    if (cutOffByUsage({ state: 'ended', stopReason: turn.stopReason ?? 'end_turn' }, said)) {
      return;
    }
    if (this.coreStep(task.id)?.ends === 'turn') {
      store.setDispatchState(dispatch.id, 'succeeded', { outcome: 'succeeded' });
      store.setTaskState(task.id, 'completed', { result: { summary: said.trim().slice(-2000), files: [], dispatchId: dispatch.id, byTurn: true } });
      this.deps.log.info('dispatch.turn_ended', { runId: task.runId, taskId: task.id, dispatchId: dispatch.id });
      this.notify(task.id, { kind: 'reported', outcome: 'succeeded', summary: said.trim().slice(-2000), files: [], dispatchId: dispatch.id, sessionId: session.id });
      return;
    }
    store.setDispatchState(dispatch.id, 'failed', { lastError: 'no_verdict' });
    store.setTaskState(task.id, 'failed', { result: { reason: 'no_verdict', dispatchId: dispatch.id } });
    this.deps.log.info('dispatch.no_verdict', { runId: task.runId, taskId: task.id, dispatchId: dispatch.id });
    this.notify(task.id, { kind: 'ended', reason: 'no_verdict' });
  }

  /**
   * A reviewer's verdict, through the one small tool for it (`verdict`): the verdict field and its findings, and
   * nothing else. It is the report of the review task the caller is on; no ids are asked of it.
   */
  giveVerdict(caller: string, input: { verdict: 'approve' | 'approve_with_fixes' | 'changes_needed'; findings?: { text: string; severity?: 'must' | 'small'; file?: string; line?: number }[]; plain?: string }): Reply {
    const dispatch = this.currentDispatch(caller);
    const task = dispatch && this.deps.store.getTask(dispatch.taskId);
    if (!dispatch || !task || task.role !== 'review') {
      return refuse('conflict', 'you are not on a check that waits for a verdict');
    }
    const verdict: Verdict = input.verdict === 'approve' ? 'approved' : input.verdict === 'approve_with_fixes' ? 'approved_with_fixes' : 'changes_needed';
    const summary = input.findings?.length ? input.findings.map((finding) => `- ${finding.text}`).join('\n') : input.verdict.replace(/_/g, ' ');
    const reported = this.reportDone(caller, { taskId: task.id, dispatchId: dispatch.id, outcome: 'succeeded', summary, verdict, findings: input.findings, plain: input.plain });
    return reported.ok ? ok({ verdict: input.verdict, next: 'Your verdict is recorded. End your turn now.' }) : reported;
  }

  /**
   * For the pipeline: an agent that is no longer at its step (its AI tool went away, its reply was cut off and
   * nothing picked it up) is given up on. Its go and its task are closed as failed with the reason, so the step can
   * be given again. False when the go had already ended.
   */
  giveUp(dispatchId: string, reason: string): boolean {
    const { store } = this.deps;
    const dispatch = store.getDispatch(dispatchId);
    if (!dispatch || isTerminal(DISPATCH_TRANSITIONS, dispatch.state) || (dispatch.state !== 'ready' && dispatch.state !== 'starting' && dispatch.state !== 'start_unknown')) {
      return false;
    }
    store.setDispatchState(dispatch.id, dispatch.state === 'ready' ? 'failed' : 'abandoned', { lastError: reason });
    const task = store.getTask(dispatch.taskId);
    if (task && (task.state === 'dispatched' || task.state === 'blocked')) {
      store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
    }
    this.notify(dispatch.taskId, { kind: 'ended', reason });
    this.deps.log.info('dispatch.given_up', { dispatchId, reason });
    return true;
  }

  /**
   * For the pipeline: what a worker whose reply has ended is waiting on, when it is waiting and has not walked away.
   * `lead`: a question it asked the chat in charge that has no answer yet (the question's message is given). `owner`:
   * anything else that is open (a card of its own to the owner, a gate, a question that went up to the owner).
   */
  waitingOn(sessionId: string, dispatch: Dispatch): { on: 'owner' } | { on: 'lead'; question: Message } | undefined {
    if (!this.isWaiting(sessionId, dispatch)) {
      return undefined;
    }
    const { store, journal } = this.deps;
    const task = store.getTask(dispatch.taskId) as Task;
    const run = store.getRun(task.runId) as Run;
    const answered = store.inbox(sessionId).filter((message) => message.type === 'answer');
    const question = store.inbox(run.coordinatorSessionId).filter((message) => message.type === 'question' && message.from === sessionId && !answered.some((answer) => answer.sequence > message.sequence)).at(-1);
    const cards = store.listRunGates(task.runId).some((gate) => gate.taskId === task.id && gate.state === 'open') || [sessionId, run.coordinatorSessionId].some((chat) => journal.openQuestions(chat).length > 0);
    return question && !cards ? { on: 'lead', question } : { on: 'owner' };
  }

  /**
   * For the pipeline: a worker's question that the chat in charge did not answer is answered by Relay, so the worker
   * is never left waiting on nobody: it is told to decide the matter itself and carry on.
   */
  answerForLead(question: Message, body: string): void {
    this.send({ runId: question.runId, from: 'relay', to: question.from, type: 'answer', subject: `Re: ${question.subject}`, body, payload: question.payload, threadId: question.threadId ?? question.id });
  }

  /** True while the worker has asked something that has not been answered: ending the turn is then right. */
  private isWaiting(sessionId: string, dispatch: Dispatch): boolean {
    const { store, journal } = this.deps;
    const task = store.getTask(dispatch.taskId) as Task;
    if (store.listRunGates(task.runId).some((gate) => gate.taskId === task.id && gate.state === 'open')) {
      return true;
    }
    if (journal.openQuestions(sessionId).length > 0) {
      return true;
    }
    const run = store.getRun(task.runId) as Run;
    const asked = store.inbox(run.coordinatorSessionId).filter((message) => message.type === 'question' && message.from === sessionId);
    const answered = store.inbox(sessionId).filter((message) => message.type === 'answer');
    if (asked.some((question) => !answered.some((answer) => answer.sequence > question.sequence))) {
      return true;
    }
    // Its question went up to the owner: the agent in charge answered "hold, I have asked them", and that card is
    // still open in its chat. The worker ending its turn to wait is right; it has not walked away from its task
    // (a question of this go at the task, and a card put to the owner after it: not any old question, nor any old card)
    const mine = asked.filter((question) => question.createdAt >= dispatch.createdAt).at(-1);
    return !!mine && journal.openQuestions(run.coordinatorSessionId).some((item) => item.createdAt >= mine.createdAt);
  }

  // Delivery

  private send(input: { runId: string; from: string; to: string; type: MessageType; subject: string; body: string; payload?: Record<string, unknown> | null; threadId?: string | null }): Message {
    const message = this.deps.store.sendMessage(input);
    this.deps.log.info('mail.sent', { runId: input.runId, messageId: message.id, type: input.type, from: input.from, to: input.to });
    this.later(this.deliver(message));
    return message;
  }

  /** Hands a message to its recipient's session as a turn, now or when the running turn ends. */
  private async deliver(message: Message): Promise<void> {
    const { store, sessions, journal } = this.deps;
    if (!WAKES.has(message.type) || store.getMessage(message.id)?.deliveredAt) {
      return;
    }
    const failDispatch = (reason: string) => {
      if (message.type !== 'dispatch' || sessions.closing) {
        return;
      }
      const dispatchId = typeof message.payload?.dispatchId === 'string' ? message.payload.dispatchId : undefined;
      const taskId = typeof message.payload?.taskId === 'string' ? message.payload.taskId : undefined;
      const dispatch = dispatchId ? store.getDispatch(dispatchId) : undefined;
      const task = taskId ? store.getTask(taskId) : undefined;
      if (!dispatch || !task || dispatch.state !== 'ready') {
        return;
      }
      store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
      if (task.state === 'dispatched' || task.state === 'blocked') {
        store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
      }
      this.deps.log.warn('dispatch.not_delivered', { dispatchId: dispatch.id, taskId: task.id, sessionId: message.to, reason });
      if (this.notify(task.id, { kind: 'ended', reason })) {
        return;
      }
      const run = store.getRun(task.runId);
      if (run) {
        this.send({
          runId: run.id,
          from: 'relay',
          to: run.coordinatorSessionId,
          type: 'escalation',
          subject: `${dispatch.agentName} could not be sent its task`,
          body: `The runner for ${dispatch.agentName} exited before task "${task.title}" could be delivered. Start it again with worker_start, or finish the run as failed.`,
          payload: { taskId: task.id, dispatchId: dispatch.id, reason },
        });
      }
    };
    const recipient = journal.getSession(message.to);
    if (!recipient) {
      failDispatch('runner_exited');
      return;
    }
    if (!sessions.isLive(recipient.id)) {
      // Closed only for sitting idle: mail starts it again. So does mail for a worker that was waiting on an
      // answer when the window closed (it still has its task). Closed otherwise: the mail waits for a resume.
      const waitingWorker = message.type === 'answer' && store.listRuns().some((run) => run.state === 'active' && this.activeDispatches(run.id).some((dispatch) => dispatch.state === 'ready' && dispatch.sessionId === recipient.id));
      if (!(sessions.wasRetired(recipient.id) || waitingWorker) || !(await sessions.resume(recipient.id)).ok) {
        failDispatch('runner_exited');
        return;
      }
    }
    if (store.getMessage(message.id)?.deliveredAt) {
      return;
    }
    const ids = ['runId', 'taskId', 'dispatchId', 'gateId'].flatMap((key) => {
      const value = key === 'runId' ? message.runId : message.payload?.[key];
      return typeof value === 'string' ? [`${key.replace('Id', '')}: ${value}`] : [];
    });
    const knowledge = message.type === 'dispatch' ? await this.knowledgeFor(recipient, message) : '';
    if (store.getMessage(message.id)?.deliveredAt) {
      return;
    }
    const text = [`[${message.type}] ${message.subject}`, ...ids, `message: ${message.id}`, '', message.body, ...(knowledge ? ['', knowledge] : [])].join('\n');
    const sent = sessions.send(recipient.id, { source: message.type === 'dispatch' ? 'dispatch' : 'mail', text, from: this.nameOf(message.from) });
    if (sent.ok) {
      store.markMessageDelivered(message.id);
      this.deps.log.info('mail.delivered', { messageId: message.id, to: recipient.id, turnId: sent.value.id });
    } else {
      failDispatch(sessions.isLive(recipient.id) ? 'dispatch_not_delivered' : 'runner_exited');
    }
  }

  /**
   * The knowledge a worker is given with a task: what the resolver found, less what this chat already
   * has, inside its budget. What was given, and why, is recorded: against the chat (so nothing is sent
   * twice) and on the chat itself (so its card can say "Knowledge: ingest (path rule)").
   */
  private async knowledgeFor(recipient: Session, message: Message): Promise<string> {
    const { store, journal, log } = this.deps;
    if (!this.deps.knowledgeForTask) {
      return '';
    }
    const task = typeof message.payload?.taskId === 'string' ? store.getTask(message.payload.taskId) : undefined;
    let offered: TaskKnowledge[] = [];
    try {
      // (found from the task's own words and the files it names; never allowed to hold a task up for long)
      offered = await Promise.race([
        this.deps.knowledgeForTask({ session: recipient, taskText: `${message.subject}\n\n${message.body}`, role: task?.role ?? 'build', folder: recipient.cwd ?? process.cwd() }),
        new Promise<TaskKnowledge[]>((resolve) => setTimeout(() => resolve([]), 6000)),
      ]);
    } catch {
      log.warn('knowledge.resolve_failed', { sessionId: recipient.id });
    }
    if (!offered.length) {
      return '';
    }
    const delivered = store.listKnowledgeDeliveries(recipient.id);
    const packed = packKnowledge(offered, new Map(delivered.map((entry) => [entry.packName, entry.packHash])), store.knowledgeCharacters(recipient.id));
    for (const entry of packed.given.filter((candidate) => candidate.sent !== 'line')) {
      store.recordKnowledgeDelivery({ sessionId: recipient.id, packName: entry.sent === 'contents' ? contentsKey(entry.name) : entry.name, packHash: entry.hash, characters: entry.characters });
    }
    // (asked for again and not sent again: counted, so what was saved can be shown)
    for (const name of packed.alreadyHad) {
      const hash = offered.find((pack) => pack.name === name)?.hash as string;
      store.recordKnowledgeDelivery({ sessionId: recipient.id, packName: delivered.some((entry) => entry.packName === name && entry.packHash === hash) ? name : contentsKey(name), packHash: hash });
    }
    if (packed.given.length) {
      const before = (journal.getSession(recipient.id)?.runner?.knowledge ?? []) as { name: string }[];
      const now = packed.given.map((entry) => ({ name: entry.name, reason: entry.reason, sent: entry.sent }));
      journal.setRunnerInfo(recipient.id, { runner: { ...(journal.getSession(recipient.id)?.runner ?? {}), knowledge: [...before.filter((old) => !now.some((entry) => entry.name === old.name)), ...now] } });
    }
    log.info('knowledge.given', { sessionId: recipient.id, packs: packed.given.length, characters: packed.given.reduce((sum, entry) => sum + entry.characters, 0), alreadyHad: packed.alreadyHad.length });
    return packed.text;
  }

  private async deliverPending(sessionId: string): Promise<void> {
    for (const message of this.deps.store.inbox(sessionId).filter((candidate) => !candidate.deliveredAt)) {
      await this.deliver(message);
    }
  }

  /** Tells a chat something from Relay, starting its next turn (what came of a card it put to the owner). Returns at once. */
  tellChat(sessionId: string, text: string): void {
    this.later(this.wake(sessionId, text, 'Relay'));
  }

  /** Starts a turn in a session with a message that is not mail between agents (the user's answer to a card). */
  private async wake(
    sessionId: string,
    text: string,
    from: string,
    answers?: { question: string; answer: string | null }[],
    files?: { path: string; name: string; uploadId?: string; size?: number; sha256?: string }[],
  ): Promise<void> {
    const { sessions } = this.deps;
    if (!sessions.isLive(sessionId) && !(sessions.wasRetired(sessionId) && (await sessions.resume(sessionId)).ok)) {
      return;
    }
    sessions.send(sessionId, { source: 'system', text, from, ...(answers ? { answers } : {}), ...(files?.length ? { files } : {}) });
  }

  // Lookups

  /** Pending tasks whose dependencies are all completed become ready. */
  private readyTasks(runId: string): void {
    const tasks = this.deps.store.listTasks(runId);
    const done = new Set(tasks.filter((task) => task.state === 'completed').map((task) => task.id));
    for (const task of tasks) {
      if (task.state === 'pending' && task.dependsOn.every((id) => done.has(id))) {
        this.deps.store.setTaskState(task.id, 'ready');
      }
    }
  }

  /** The goes at tasks in a job that have not finished (unknown ones after a restart included: see `isOpen`). */
  private activeDispatches(runId: string): Dispatch[] {
    return this.deps.store.listRunDispatches(runId).filter(isOpen);
  }

  /** The run, when it is active and the caller coordinates it. */
  private activeRunOf(caller: string, runId: string): Outcome<Run> {
    const run = this.deps.store.getRun(runId);
    if (!run) {
      return refuse('not_found', `run ${runId} does not exist`);
    }
    if (run.coordinatorSessionId !== caller) {
      this.deps.log.warn('run.caller_refused', { runId, caller });
      return refuse('conflict', 'only the coordinator of a run can do that');
    }
    if (run.state !== 'active') {
      return refuse('conflict', `run ${runId} is ${run.state}`);
    }
    return ok(run);
  }

  /** The dispatch a session is working on now, if any. */
  currentDispatch(sessionId: string): Dispatch | undefined {
    const session = this.deps.journal.getSession(sessionId);
    const parent = session?.parentSessionId;
    if (!parent) {
      return undefined;
    }
    for (const run of this.deps.store.listRuns().filter((candidate) => candidate.coordinatorSessionId === parent)) {
      const found = this.deps.store.listRunDispatches(run.id).find((dispatch) => dispatch.sessionId === sessionId && !isTerminal(DISPATCH_TRANSITIONS, dispatch.state));
      if (found) {
        return found;
      }
    }
    return undefined;
  }

  private dispatchOf(sessionId: string): { dispatch: Dispatch; task: Task; run: Run } | undefined {
    const dispatch = this.currentDispatch(sessionId);
    const task = dispatch && this.deps.store.getTask(dispatch.taskId);
    const run = task && this.deps.store.getRun(task.runId);
    return dispatch && task && run ? { dispatch, task, run } : undefined;
  }

  private resolveRecipient(caller: string, to: string): { sessionId: string; runId: string; payload: Record<string, unknown> } | undefined {
    if (to === 'coordinator') {
      const mine = this.dispatchOf(caller);
      return mine && { sessionId: mine.run.coordinatorSessionId, runId: mine.run.id, payload: { taskId: mine.task.id, dispatchId: mine.dispatch.id } };
    }
    const dispatch = this.deps.store.getDispatch(to);
    const task = dispatch && this.deps.store.getTask(dispatch.taskId);
    const run = task && this.deps.store.getRun(task.runId);
    if (!dispatch?.sessionId || !task || run?.coordinatorSessionId !== caller) {
      return undefined;
    }
    return { sessionId: dispatch.sessionId, runId: run.id, payload: { taskId: task.id, dispatchId: dispatch.id } };
  }

  /** How many coordinators stand above a session: 0 for a chat the user started. */
  private depthOf(session: Session): number {
    let depth = 0;
    for (let current: Session | undefined = session; current?.parentSessionId; current = this.deps.journal.getSession(current.parentSessionId)) {
      depth++;
    }
    return depth;
  }

  private nameOf(address: string): string {
    return this.deps.journal.getSession(address)?.agentName ?? (address === 'user' ? 'the user' : 'Relay');
  }
}

/** A slice's plan path in one form, however it was given (absolute, relative, records folder or project): from its milestones/ part on. */
function sliceKey(specPath: string): string {
  const path = specPath.replace(/\\/g, '/');
  const at = path.lastIndexOf('milestones/');
  return at >= 0 ? path.slice(at) : path;
}
