import type { Session, Turn } from '../../shared/contracts/journal';
import type { Dispatch, Run, Task } from '../../shared/contracts/orchestration';
import type { VerdictFinding } from '../../shared/findingKinds';
import { cutOffByUsage } from '../sessions/limits';
import type { TurnEnded } from '../sessions/SessionManager';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, RUN_TRANSITIONS, isTerminal } from '../store/transitions';
import type { CoreStep, OrchestratorHost, Reply, Verdict } from './orchestratorTypes';
import { deliverPending } from './orchestratorMail';

// Stopping

/**
 * Stops a run from outside (the user, from the board): every worker is stopped, with what it
 * started; every row ends in a terminal state, or in an explicit unknown one when a stop could
 * not be seen to finish.
 */
export async function stopRun(host: OrchestratorHost, runId: string): Promise<Outcome<Run>> {
  const { store } = host.deps;
  const run = store.getRun(runId);
  if (!run) {
    return refuse('not_found', `run ${runId} does not exist`);
  }
  if (isTerminal(RUN_TRANSITIONS, run.state)) {
    return ok(run);
  }
  host.deps.log.info('run.stopping', { runId });
  await Promise.all(host.activeDispatches(runId).map((dispatch) => stopDispatch(host, dispatch.id, { closeSession: true, taskTo: 'failed' })));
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

export async function stopDispatch(host: OrchestratorHost, dispatchId: string, how: { closeSession: boolean; taskTo: 'ready' | 'failed' }): Promise<void> {
  const { store, sessions } = host.deps;
  const dispatch = store.getDispatch(dispatchId);
  if (!dispatch || isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
    return;
  }
  if (dispatch.state !== 'stopping' && dispatch.state !== 'stop_unknown') {
    store.setDispatchState(dispatch.id, 'stopping');
  }
  host.deps.log.info('dispatch.stopping', { dispatchId, sessionId: dispatch.sessionId });
  let unknown = false;
  if (dispatch.sessionId) {
    // What the worker started stops with it
    for (const child of store.listRuns().filter((run) => run.coordinatorSessionId === dispatch.sessionId && run.state === 'active')) {
      await stopRun(host, child.id);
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
  host.notify(dispatch.taskId, { kind: 'ended', reason: 'stopped' });
  host.deps.log.info('dispatch.stopped', { dispatchId, state: store.getDispatch(dispatch.id)?.state ?? null });
}

// What follows a turn

export async function turnEnded(host: OrchestratorHost, { session, turn }: TurnEnded): Promise<void> {
  const { store } = host.deps;
  const current = session.dispatchId ? host.currentDispatch(session.id) : undefined;
  // A reply that began before this task was even given (the agent was finishing its last one) was not
  // about this task: its end says nothing about it. The task's own message is read in the next reply.
  const dispatch = current && current.createdAt <= (turn.startedAt ?? turn.createdAt) ? current : undefined;
  if (dispatch && dispatch.state === 'ready') {
    const task = store.getTask(dispatch.taskId) as Task;
    const run = store.getRun(task.runId) as Run;
    const about = { taskId: task.id, dispatchId: dispatch.id };
    const observed = host.observers.has(task.id);
    if (turn.state === 'stopped' && turn.stopReason === 'steered') {
      // Interrupted to be redirected, not stopped: it is still on its task, and its next reply carries on
      return;
    }
    if (turn.state === 'stopped') {
      // The user stopped the worker: recorded as a stop, with the clean-up a stop gets
      await stopDispatch(host, dispatch.id, { closeSession: false, taskTo: 'ready' });
      if (observed) {
        return deliverPending(host, session.id);
      }
      host.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} was stopped by the user: ${task.title}`, body: 'The user stopped this worker. The task is ready again; start it again only if the user wants that.', payload: { ...about, reason: 'stopped_by_user' } });
    } else if (turn.state === 'failed' || session.state === 'failed') {
      // A turn that failed because the AI tool hit a usage limit (e.g. Claude Code's "Internal error: You've hit your
      // weekly limit"): for a pipeline step, leave the dispatch open just like `coreTurnEnded` does for an ended
      // usage-limit reply so SessionManager.afterUsageLimit can retry on another model on the same tool, or the
      // pipeline can give it up as `out_of_usage` and move cleanly to its fallback tool / hold for usage.
      const items = host.deps.journal.listTurnItems(turn.id);
      const said = items
        .filter((item) => item.kind === 'assistant_message')
        .map((item) => String(item.payload.text ?? ''))
        .join('');
      const failedText = items.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
      const limitCut = turn.state === 'failed' && cutOffByUsage({ state: 'failed', stopReason: turn.stopReason ?? 'runner_error', error: typeof failedText === 'string' ? failedText : '' }, said);
      if (limitCut && coreStep(host, task.id)) {
        return deliverPending(host, session.id);
      }
      const reason = limitCut ? 'out_of_usage' : (turn.stopReason ?? 'turn_failed');
      store.setDispatchState(dispatch.id, 'failed', { lastError: reason });
      store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
      if (host.notify(task.id, { kind: 'ended', reason }) || coreStep(host, task.id)) {
        return deliverPending(host, session.id);
      }
      host.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} failed: ${task.title}`, body: `The worker's turn failed (${reason}) before it reported. The task is recorded as failed.`, payload: { ...about, reason } });
    } else if (coreStep(host, task.id) && !host.isWaiting(session.id, dispatch)) {
      // A step of the new core's pipeline: the reply ending is the signal, and nothing depends on a report
      coreTurnEnded(host, session, turn, dispatch, task);
    } else if (!host.isWaiting(session.id, dispatch) && observed) {
      // The first time, it is told so and asked to carry on: an agent that left a command running in the background
      // and ended its turn to wait for it is never woken by that command here, and one that simply stopped short
      // is given the one chance to finish. Its task stays its own meanwhile
      if (!host.nudged.has(dispatch.id) && !host.deps.sessions.closing) {
        host.nudged.add(dispatch.id);
        const sent = host.deps.sessions.send(session.id, {
          source: 'system',
          from: 'Relay',
          text: `[not_finished] You ended your turn without reporting\nrun: ${run.id}\ntask: ${task.id}\ndispatch: ${dispatch.id}\n\nYour task "${task.title}" is still yours, and nothing here wakes you later: a command you left running in the background will not start your next turn. Carry on now from where you were. If you were waiting on a command, look at what it gave (or run it again and wait for it in this turn). When you are done, or if you cannot finish, call report_done once with the task and dispatch above${task.role === 'review' ? ', and your verdict' : ''}.`,
        });
        if (sent.ok) {
          host.deps.log.info('dispatch.nudged', { dispatchId: dispatch.id, taskId: task.id });
          return deliverPending(host, session.id);
        }
      }
      // A procedure's worker that ends without reporting has failed its step: the procedure is told, the dispatch closed
      store.setDispatchState(dispatch.id, 'failed', { lastError: 'no_report' });
      store.setTaskState(task.id, 'failed', { result: { reason: 'no_report', dispatchId: dispatch.id } });
      host.notify(task.id, { kind: 'ended', reason: 'no_report' });
    } else if (!host.isWaiting(session.id, dispatch)) {
      // Ended without a report and without a question outstanding
      const already = store.inbox(run.coordinatorSessionId).some((message) => message.type === 'escalation' && message.payload?.dispatchId === dispatch.id && message.payload?.reason === 'no_report');
      if (!already) {
        host.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} ended without reporting: ${task.title}`, body: `The worker ended its turn without calling report_done. Read what it did with worker_read (dispatch ${dispatch.id}), then either send it a message asking for its report, or stop it with worker_stop.`, payload: { ...about, reason: 'no_report' } });
      }
    }
  }
  await deliverPending(host, session.id);
}

/** The pipeline's step a task is, when it is one. */
export function coreStep(host: OrchestratorHost, taskId: string): CoreStep | undefined {
  const core = (host.deps.store.taskOptions(taskId) as { core?: CoreStep } | undefined)?.core;
  return core && (core.ends === 'turn' || core.ends === 'verdict') ? core : undefined;
}

/**
 * The reply of an agent on a step of the new core's pipeline ended without a report (rule 3). A builder's step is
 * over: its task is completed, with the end of what it said kept, and Relay measures what it left. A reviewer's
 * reply without a verdict is closed as that, `no_verdict`: the pipeline asks again. A reply cut short by a usage
 * limit is neither: it is left open, picked up by the AI tool's next model when it has one, and otherwise found
 * by the pipeline as an agent that is no longer at its step (`giveUp`).
 */
export function coreTurnEnded(host: OrchestratorHost, session: Session, turn: Turn, dispatch: Dispatch, task: Task): void {
  const { store, journal } = host.deps;
  const said = journal
    .listTurnItems(turn.id)
    .filter((item) => item.kind === 'assistant_message')
    .map((item) => String(item.payload.text ?? ''))
    .join('');
  if (cutOffByUsage({ state: 'ended', stopReason: turn.stopReason ?? 'end_turn' }, said)) {
    return;
  }
  if (coreStep(host, task.id)?.ends === 'turn') {
    store.setDispatchState(dispatch.id, 'succeeded', { outcome: 'succeeded' });
    store.setTaskState(task.id, 'completed', { result: { summary: said.trim().slice(-2000), files: [], dispatchId: dispatch.id, byTurn: true } });
    host.deps.log.info('dispatch.turn_ended', { runId: task.runId, taskId: task.id, dispatchId: dispatch.id });
    host.notify(task.id, { kind: 'reported', outcome: 'succeeded', summary: said.trim().slice(-2000), files: [], dispatchId: dispatch.id, sessionId: session.id });
    return;
  }
  store.setDispatchState(dispatch.id, 'failed', { lastError: 'no_verdict' });
  store.setTaskState(task.id, 'failed', { result: { reason: 'no_verdict', dispatchId: dispatch.id } });
  host.deps.log.info('dispatch.no_verdict', { runId: task.runId, taskId: task.id, dispatchId: dispatch.id });
  host.notify(task.id, { kind: 'ended', reason: 'no_verdict' });
}

/**
 * A reviewer's verdict, through the one small tool for it (`verdict`): the verdict field and its findings, and
 * nothing else. It is the report of the review task the caller is on; no ids are asked of it.
 */
export function giveVerdict(host: OrchestratorHost, caller: string, input: { verdict: 'approve' | 'approve_with_fixes' | 'changes_needed'; findings?: VerdictFinding[]; plain?: string }): Reply {
  const dispatch = host.currentDispatch(caller), task = dispatch && host.deps.store.getTask(dispatch.taskId);
  if (!dispatch || !task || task.role !== 'review') {
    return refuse('conflict', 'you are not on a check that waits for a verdict');
  }
  const verdict: Verdict = input.verdict === 'approve' ? 'approved' : input.verdict === 'approve_with_fixes' ? 'approved_with_fixes' : 'changes_needed';
  const summary = input.findings?.length ? input.findings.map((finding) => `- ${finding.text}`).join('\n') : input.verdict.replace(/_/g, ' ');
  const reported = host.reportDone(caller, { taskId: task.id, dispatchId: dispatch.id, outcome: 'succeeded', summary, verdict, findings: input.findings, plain: input.plain });
  return reported.ok ? ok({ verdict: input.verdict, next: 'Your verdict is recorded. End your turn now.' }) : reported;
}

/**
 * For the pipeline: an agent that is no longer at its step (its AI tool went away, its reply was cut off and
 * nothing picked it up) is given up on. Its go and its task are closed as failed with the reason, so the step can
 * be given again. False when the go had already ended.
 */
export function giveUp(host: OrchestratorHost, dispatchId: string, reason: string): boolean {
  const { store } = host.deps;
  const dispatch = store.getDispatch(dispatchId);
  if (!dispatch || isTerminal(DISPATCH_TRANSITIONS, dispatch.state) || (dispatch.state !== 'ready' && dispatch.state !== 'starting' && dispatch.state !== 'start_unknown')) {
    return false;
  }
  store.setDispatchState(dispatch.id, dispatch.state === 'ready' ? 'failed' : 'abandoned', { lastError: reason });
  const task = store.getTask(dispatch.taskId);
  if (task && (task.state === 'dispatched' || task.state === 'blocked')) {
    store.setTaskState(task.id, 'failed', { result: { reason, dispatchId: dispatch.id } });
  }
  host.notify(dispatch.taskId, { kind: 'ended', reason });
  host.deps.log.info('dispatch.given_up', { dispatchId, reason });
  return true;
}
