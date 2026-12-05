import { isOpen } from '../activity';
import type { Session } from '../../shared/contracts/journal';
import type { Dispatch, Message, Run, Task } from '../../shared/contracts/orchestration';
import type { SessionRoute } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, isTerminal } from '../store/transitions';
import type { Tier } from '../review/risk';
import type { WorktreeChoice } from '../worktrees/RunFolders';
import { type CoreStep, type OrchestratorDeps, type OrchestratorLimits, type Reply, type TaskEvent } from './orchestratorTypes';
import { recover, restartUnconfirmed } from './orchestratorRecover';
import { hasAgent, inItsCopy, lookOnlyTask, mayGive, notifyCoordinator, runCreate, runFinish, startTask, taskCreate, triesFor } from './orchestratorRuns';
import { launch, reportDone, workerRead, workerStart, workerStop } from './orchestratorWorkers';
import { ask, deliver, deliverPending, inbox, readyTasks, reply, runOfWorker, send, sendMail, status, tellChat } from './orchestratorMail';
import { answerForLead, askUser, gateCreate, gateResolve, isWaiting, ownAnswered, userAnswered, waitingOn } from './orchestratorQuestions';
import { coreStep, giveUp, giveVerdict, stopDispatch, stopRun, turnEnded } from './orchestratorTurns';

export type { CoreStep, OrchestratorDeps, OrchestratorHost, OrchestratorLimits, ReportedProof, TaskEvent, Verdict } from './orchestratorTypes';

/**
 * Non-blocking orchestration (brief, section 9). A coordinator creates a run and tasks, starts
 * workers, and ends its turn. Everything between agents travels as mail; mail for a session whose
 * turn has ended starts a new turn there. No call here waits for another agent's work.
 */
export class Orchestrator {
  readonly limits: OrchestratorLimits;
  /**
   * Tasks a runtime procedure (the review loop) is waiting on. What happens to such a task is handed
   * to the procedure, which decides what the coordinator hears; the coordinator is not woken per step.
   */
  /** Workers told once that they ended a turn without reporting (see turnEnded): the second time, their step has failed. */
  readonly nudged = new Set<string>();
  readonly observers = new Map<string, (event: TaskEvent) => void>();
  /** For a reviewer about to start: the chat that built what it reviews, so it can be put on a different model family. */
  /** Jobs whose work is being added to the project now: no new work starts in their copy until it is done. */
  readonly landing = new Set<string>();
  readonly rivals = new Map<string, { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] }>();
  /** Background work started by a call that has already returned (starting a worker's runner, delivering mail). */
  private readonly background = new Set<Promise<unknown>>();

  constructor(readonly deps: OrchestratorDeps) {
    this.limits = { maxDepth: deps.limits?.maxDepth ?? 2, maxParallel: deps.limits?.maxParallel ?? 4 };
    deps.sessions.onTurnEnded((ended) => this.later(turnEnded(this, ended)));
    deps.sessions.onOpened((session) => this.later(deliverPending(this, session.id)));
    deps.sessions.onRuntimeAnswer((sessionId, question, answer) => userAnswered(this, sessionId, question, 'optionId' in answer ? answer.optionId : 'text' in answer ? answer.text : undefined));
    deps.sessions.onOwnAnswers((sessionId, answers) => ownAnswered(this, sessionId, answers));
  }

  /** Resolves when nothing started in the background is still under way. For tests and shutdown. */
  async quiet(): Promise<void> {
    while (this.background.size) {
      await Promise.all([...this.background]);
    }
  }

  later(work: Promise<unknown>): void {
    const tracked = work
      .catch(() => this.deps.log.warn('orchestration.background_failed', {}))
      .finally(() => this.background.delete(tracked));
    this.background.add(tracked);
  }

  /** For a runtime procedure: resolves when the task's worker reports, or when its dispatch ends some other way. */
  observe(taskId: string): Promise<TaskEvent> {
    return new Promise((resolve) => this.observers.set(taskId, resolve));
  }

  notify(taskId: string, event: TaskEvent): boolean {
    const observer = this.observers.get(taskId);
    if (!observer) {
      return false;
    }
    this.observers.delete(taskId);
    observer(event);
    return true;
  }

  /** For a runtime procedure: one task given to one agent, on the run's behalf. Returns the event that ends it (orchestratorRuns). */
  startTask(run: Run, input: Parameters<typeof startTask>[2]): ReturnType<typeof startTask> {
    return startTask(this, run, input);
  }

  /** A task that only looks and answers: see orchestratorRuns. */
  lookOnlyTask(taskId: string): void {
    lookOnlyTask(this, taskId);
  }

  /** For a runtime procedure: its one message to the coordinator, when it ends. */
  notifyCoordinator(run: Run, coordinatorSessionId: string, mail: { subject: string; body: string; payload: Record<string, unknown> }): void {
    notifyCoordinator(this, run, coordinatorSessionId, mail);
  }

  /** Where a job's work is, for its coordinator: see orchestratorRuns. */
  inItsCopy(run: Run): string {
    return inItsCopy(this, run);
  }

  /** Moved to orchestratorRecover: see restartUnconfirmed there. */
  restartUnconfirmed(cutLoops: string[] = []): number {
    return restartUnconfirmed(this, cutLoops);
  }

  recover(cutLoops: string[] = []): number {
    return recover(this, cutLoops);
  }

  // Runs and tasks (orchestratorRuns)

  runCreate(caller: string, input: Parameters<typeof runCreate>[2]): Reply {
    return runCreate(this, caller, input);
  }

  taskCreate(caller: string, input: Parameters<typeof taskCreate>[2]): Reply {
    return taskCreate(this, caller, input);
  }

  runFinish(caller: string, input: Parameters<typeof runFinish>[2]): Reply {
    return runFinish(this, caller, input);
  }

  hasAgent(agent: string): boolean {
    return hasAgent(this, agent);
  }

  mayGive(caller: string, agent: string): Outcome<true> {
    return mayGive(this, caller, agent);
  }

  triesFor(caller: string): number {
    return triesFor(this, caller);
  }

  // Workers (orchestratorWorkers)

  workerStart(caller: string, input: Parameters<typeof workerStart>[2]): Reply {
    return workerStart(this, caller, input);
  }

  launch(run: Run, task: Task, dispatch: Dispatch, worktree: WorktreeChoice, reuse: Session | undefined, firstTime = false): Promise<void> {
    return launch(this, run, task, dispatch, worktree, reuse, firstTime);
  }

  reportDone(caller: string, input: Parameters<typeof reportDone>[2]): Reply {
    return reportDone(this, caller, input);
  }

  workerStop(caller: string, input: { dispatchId: string }): Reply {
    return workerStop(this, caller, input);
  }

  workerRead(caller: string, input: { dispatchId: string; limit?: number }): Reply {
    return workerRead(this, caller, input);
  }

  // Mail (orchestratorMail)

  ask(caller: string, input: { question: string }): Reply {
    return ask(this, caller, input);
  }

  runOfWorker(caller: string): string | undefined {
    return runOfWorker(this, caller);
  }

  status(caller: string, input: { text: string }): Reply {
    return status(this, caller, input);
  }

  sendMail(caller: string, input: { to: string; subject: string; body: string }): Reply {
    return sendMail(this, caller, input);
  }

  reply(caller: string, input: { messageId: string; body: string }): Reply {
    return reply(this, caller, input);
  }

  inbox(caller: string): Reply {
    return inbox(this, caller);
  }

  // Questions and gates (orchestratorQuestions)

  gateCreate(caller: string, input: Parameters<typeof gateCreate>[2]): Reply {
    return gateCreate(this, caller, input);
  }

  gateResolve(by: string, input: Parameters<typeof gateResolve>[2]): Reply {
    return gateResolve(this, by, input);
  }

  askUser(caller: string, input: Parameters<typeof askUser>[2]): Reply {
    return askUser(this, caller, input);
  }

  waitingOn(sessionId: string, dispatch: Dispatch): ReturnType<typeof waitingOn> {
    return waitingOn(this, sessionId, dispatch);
  }

  answerForLead(question: Message, body: string): void {
    answerForLead(this, question, body);
  }

  isWaiting(sessionId: string, dispatch: Dispatch): boolean {
    return isWaiting(this, sessionId, dispatch);
  }

  // Stopping, and what follows a turn (orchestratorTurns)

  stopRun(runId: string): Promise<Outcome<Run>> {
    return stopRun(this, runId);
  }

  stopDispatch(dispatchId: string, how: Parameters<typeof stopDispatch>[2]): Promise<void> {
    return stopDispatch(this, dispatchId, how);
  }

  coreStep(taskId: string): CoreStep | undefined {
    return coreStep(this, taskId);
  }

  giveVerdict(caller: string, input: Parameters<typeof giveVerdict>[2]): Reply {
    return giveVerdict(this, caller, input);
  }

  giveUp(dispatchId: string, reason: string): boolean {
    return giveUp(this, dispatchId, reason);
  }

  // Delivery (orchestratorMail)

  send(input: Parameters<typeof send>[1]): Message {
    return send(this, input);
  }

  deliver(message: Message): Promise<void> {
    return deliver(this, message);
  }

  tellChat(sessionId: string, text: string): void {
    tellChat(this, sessionId, text);
  }

  // Lookups

  readyTasks(runId: string): void {
    readyTasks(this, runId);
  }

  /** The goes at tasks in a job that have not finished (unknown ones after a restart included: see `isOpen`). */
  activeDispatches(runId: string): Dispatch[] {
    return this.deps.store.listRunDispatches(runId).filter(isOpen);
  }

  /** The run, when it is active and the caller coordinates it. */
  activeRunOf(caller: string, runId: string): Outcome<Run> {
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

  dispatchOf(sessionId: string): { dispatch: Dispatch; task: Task; run: Run } | undefined {
    const dispatch = this.currentDispatch(sessionId);
    const task = dispatch && this.deps.store.getTask(dispatch.taskId);
    const run = task && this.deps.store.getRun(task.runId);
    return dispatch && task && run ? { dispatch, task, run } : undefined;
  }

  resolveRecipient(caller: string, to: string): { sessionId: string; runId: string; payload: Record<string, unknown> } | undefined {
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
  depthOf(session: Session): number {
    let depth = 0;
    for (let current: Session | undefined = session; current?.parentSessionId; current = this.deps.journal.getSession(current.parentSessionId)) {
      depth++;
    }
    return depth;
  }

  nameOf(address: string): string {
    return this.deps.journal.getSession(address)?.agentName ?? (address === 'user' ? 'the user' : 'Relay');
  }
}
