import { isOpen } from '../activity';
import type { Item, Session, Turn } from '../../shared/contracts/journal';
import type { Dispatch, Gate, Message, Run, Task } from '../../shared/contracts/orchestration';
import type { VerdictFinding } from '../../shared/findingKinds';
import { cutOffByUsage } from '../sessions/limits';
import type { OwnAnswer, SessionRoute, TurnEnded } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, RUN_TRANSITIONS, TASK_TRANSITIONS, isTerminal } from '../store/transitions';
import type { Tier } from '../review/risk';
import type { WorktreeChoice } from '../worktrees/RunFolders';
import { type CoreStep, type OrchestratorDeps, type OrchestratorLimits, type Reply, type TaskEvent, type Verdict } from './orchestratorTypes';
import { recover, restartUnconfirmed } from './orchestratorRecover';
import { hasAgent, inItsCopy, lookOnlyTask, mayGive, notifyCoordinator, runCreate, runFinish, startTask, taskCreate, triesFor } from './orchestratorRuns';
import { launch, reportDone, workerRead, workerStart, workerStop } from './orchestratorWorkers';
import { ask, deliver, deliverPending, inbox, readyTasks, reply, runOfWorker, send, sendMail, status, tellChat, wake } from './orchestratorMail';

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
  private readonly nudged = new Set<string>();
  readonly observers = new Map<string, (event: TaskEvent) => void>();
  /** For a reviewer about to start: the chat that built what it reviews, so it can be put on a different model family. */
  /** Jobs whose work is being added to the project now: no new work starts in their copy until it is done. */
  readonly landing = new Set<string>();
  readonly rivals = new Map<string, { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] }>();
  /** Background work started by a call that has already returned (starting a worker's runner, delivering mail). */
  private readonly background = new Set<Promise<unknown>>();

  constructor(readonly deps: OrchestratorDeps) {
    this.limits = { maxDepth: deps.limits?.maxDepth ?? 2, maxParallel: deps.limits?.maxParallel ?? 4 };
    deps.sessions.onTurnEnded((ended) => this.later(this.turnEnded(ended)));
    deps.sessions.onOpened((session) => this.later(deliverPending(this, session.id)));
    deps.sessions.onRuntimeAnswer((sessionId, question, answer) => this.userAnswered(sessionId, question, 'optionId' in answer ? answer.optionId : 'text' in answer ? answer.text : undefined));
    deps.sessions.onOwnAnswers((sessionId, answers) => this.ownAnswered(sessionId, answers));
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
    this.later(wake(this, sessionId, `The user answered "${String(question.payload.title ?? '')}":\n\n${answer}`, 'user'));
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
      this.later(wake(this, sessionId, `The user answered "${title(only)}":\n\n${answerText(only)}`, 'user', undefined, allFiles.length ? allFiles : undefined));
      return;
    }
    const given = answers.filter((entry) => entry.answer !== undefined).length;
    const parts = answers.map((entry, index) => `${index + 1}. "${title(entry)}"\n${entry.answer !== undefined ? `Answer: ${answerText(entry)}` : 'Skipped: the user gave no answer to this one. Do not take an answer for granted; ask it again only if you cannot go on without it.'}`);
    const lead = answers.length === 1 ? 'The user skipped your question, without answering it:' : given ? `The user answered your ${answers.length} questions together${given < answers.length ? ` (${given} answered, ${answers.length - given} skipped)` : ''}:` : `The user skipped all ${answers.length} of your questions, without answering them:`;
    this.later(
      wake(
        this,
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

  async stopDispatch(dispatchId: string, how: { closeSession: boolean; taskTo: 'ready' | 'failed' }): Promise<void> {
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
          return deliverPending(this, session.id);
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
          return deliverPending(this, session.id);
        }
        const reason = limitCut ? 'out_of_usage' : (turn.stopReason ?? 'turn_failed');
        store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
        store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
        if (this.notify(task.id, { kind: 'ended', reason }) || this.coreStep(task.id)) {
          return deliverPending(this, session.id);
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
            return deliverPending(this, session.id);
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
    await deliverPending(this, session.id);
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
  giveVerdict(caller: string, input: { verdict: 'approve' | 'approve_with_fixes' | 'changes_needed'; findings?: VerdictFinding[]; plain?: string }): Reply {
    const dispatch = this.currentDispatch(caller), task = dispatch && this.deps.store.getTask(dispatch.taskId);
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
  isWaiting(sessionId: string, dispatch: Dispatch): boolean {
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
