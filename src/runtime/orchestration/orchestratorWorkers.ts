import * as fs from 'node:fs';
import type { Session } from '../../shared/contracts/journal';
import type { Dispatch, DispatchOutcome, Run, Task } from '../../shared/contracts/orchestration';
import type { SessionRoute } from '../sessions/SessionManager';
import { ok, refuse } from '../store/StoreCore';
import { DISPATCH_TRANSITIONS, isTerminal } from '../store/transitions';
import type { Tier } from '../review/risk';
import type { WorktreeChoice } from '../worktrees/RunFolders';
import { workerPreamble } from './workerPreamble';
import type { OrchestratorHost, Reply, ReportedProof, Verdict } from './orchestratorTypes';

/** Workers, moved out of `Orchestrator`: each takes the orchestrator as its first parameter. */

/**
 * Starts one attempt at a task and returns at once. The worker's runner is started in the
 * background; its report, or the failure to start, arrives as mail.
 */
export function workerStart(host: OrchestratorHost, caller: string, input: { taskId: string; agent: string; worktree?: WorktreeChoice; sessionId?: string; byRelay?: boolean; whileMerging?: boolean }): Reply {
  const { store, journal } = host.deps;
  const task = store.getTask(input.taskId);
  const run = task && host.activeRunOf(caller, task.runId);
  if (!task || !run) {
    return refuse('not_found', `task ${input.taskId} does not exist`);
  }
  if (!run.ok) {
    return run;
  }
  if (task.state !== 'ready') {
    return refuse('conflict', `task ${task.id} is ${task.state}; only a ready task can be started`);
  }
  if (host.landing.has(task.runId) && !input.whileMerging) {
    return refuse('conflict', 'this job\'s work is being added to the project right now; give the task again in a minute, when that is done');
  }
  if (!host.deps.agents().some((agent) => agent.name === input.agent)) {
    return refuse('conflict', `there is no agent named ${input.agent}. Agents: ${host.deps.agents().map((agent) => agent.name).join(', ')}`);
  }
  // (work Relay itself hands out, such as a reviewer a rule requires, is not the caller's choice)
  const allowed = input.byRelay ? ok(true as const) : host.mayGive(caller, input.agent);
  if (!allowed.ok) {
    return allowed;
  }
  const running = host.activeDispatches(task.runId).length;
  if (running >= host.limits.maxParallel) {
    return refuse('conflict', `${running} workers are already running in this run (limit ${host.limits.maxParallel}); wait for one to report`);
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
  host.deps.log.info('dispatch.created', { runId: task.runId, taskId: task.id, dispatchId: created.value.id, attempt: created.value.attempt, agent: input.agent });
  // (a helper that only looks works in its coordinator's own folder: it changes nothing, so it needs no copy)
  const looks = (store.taskOptions(task.id) as { lookOnly?: boolean } | undefined)?.lookOnly === true;
  host.later(launch(host, run.value, task, created.value, input.worktree ?? (looks ? 'current' : 'run'), reuse));
  return ok({
    dispatchId: created.value.id,
    taskId: task.id,
    state: 'starting',
    next: 'The worker runs on its own. End your turn when you have nothing else to do; its report will arrive as a message.',
  });
}

export async function launch(host: OrchestratorHost, run: Run, task: Task, dispatch: Dispatch, worktree: WorktreeChoice, reuse: Session | undefined, firstTime = false): Promise<void> {
  const { store, journal, sessions } = host.deps;
  const coordinator = journal.getSession(run.coordinatorSessionId) as Session;
  let session = reuse;
  /** Why its folder was refused, when it was (one writer at a time in a job's copy). */
  let refused: string | undefined;
  let openDetail: string | undefined;
  try {
    if (session) {
      // (a chat being reused keeps its own settings: what was meant for opening a new one is dropped)
      host.rivals.delete(task.id);
    }
    if (session && !sessions.isLive(session.id)) {
      const resumed = await sessions.resume(session.id);
      if (!resumed.ok) {
        openDetail = resumed.detail;
      }
      session = resumed.ok ? resumed.value : undefined;
    } else if (!session) {
      const folder = (await host.deps.folderFor?.({ run, task, coordinator, worktree })) ?? { cwd: coordinator.cwd ?? process.cwd(), worktreeId: coordinator.worktreeId };
      const agent = host.deps.agents().find((candidate) => candidate.name === dispatch.agentName);
      const opened = await sessions.open({
        agentName: dispatch.agentName,
        runnerKind: agent?.runnerKind ?? 'generic',
        cwd: folder.cwd,
        worktreeId: folder.worktreeId,
        parentSessionId: coordinator.id,
        dispatchId: dispatch.id,
        ...(host.rivals.get(task.id) ?? (host.deps.store.taskOptions(task.id) as { differFromSession?: string; secondOpinion?: boolean; tier?: Tier; round?: number; route?: SessionRoute; lookOnly?: boolean; mayChange?: boolean; folders?: string[] } | undefined) ?? {}),
        // (the pipeline's own name for the step is the task's, not the chat's)
        ...{ core: undefined },
      });
      host.rivals.delete(task.id);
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
    if (host.notify(task.id, { kind: 'ended', reason })) {
      return;
    }
    host.send({ runId: run.id, from: 'relay', to: coordinator.id, type: 'escalation', subject: `${dispatch.agentName} could not be started`, body: refused ? `Task "${task.title}" was not started: ${refused}` : `The runner for ${dispatch.agentName} did not start, so task "${task.title}" was not worked on. Start it again with worker_start (another agent may work), or finish the run as failed.`, payload: { taskId: task.id, dispatchId: dispatch.id, reason } });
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
    body: workerPreamble({ run, task, dispatch: store.getDispatch(dispatch.id) as Dispatch, coordinator: coordinator.agentName, followUp: !!reuse && !firstTime, ends: host.coreStep(task.id)?.ends }),
    payload: { taskId: task.id, dispatchId: dispatch.id },
  });
  await host.deliver(message);
}

/** The worker's one report for its dispatch. */
export function reportDone(host: OrchestratorHost, caller: string, input: { taskId: string; dispatchId: string; outcome: DispatchOutcome; summary: string; files?: string[]; /** Each file's reason, one short line: kept with the record of what it changed (FileChanges). */ changes?: { file: string; why: string }[]; verdict?: Verdict } & ReportedProof): Reply {
  const { store } = host.deps;
  const dispatch = store.getDispatch(input.dispatchId);
  if (!dispatch || dispatch.taskId !== input.taskId) {
    return refuse('not_found', `dispatch ${input.dispatchId} of task ${input.taskId} does not exist`);
  }
  if (dispatch.sessionId !== caller) {
    host.deps.log.warn('dispatch.report_refused', { dispatchId: dispatch.id, caller, reason: 'not_the_worker' });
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
  host.readyTasks(run.id);
  host.deps.log.info('dispatch.reported', { runId: run.id, taskId: task.id, dispatchId: dispatch.id, outcome: input.outcome, files: (input.files ?? []).length });
  // (a step of the new core's pipeline is Relay's own to follow: its record changing is the signal. The chat in charge
  // is never woken for it, whether or not this run of Relay is the one that gave the step, so a builder that reports
  // after a restart costs no reply of Lead's and leaves it nothing to act on)
  if (host.notify(task.id, { kind: 'reported', outcome: input.outcome, summary: input.summary, files: input.files ?? [], verdict: input.verdict, dispatchId: dispatch.id, sessionId: caller }) || host.coreStep(task.id)) {
    return ok({ dispatchId: dispatch.id, state: input.outcome, next: 'Reported. End your turn now.' });
  }
  const ready = host.deps.store.listTasks(run.id).filter((candidate) => candidate.state === 'ready');
  host.send({
    runId: run.id,
    from: caller,
    to: run.coordinatorSessionId,
    type: 'worker_done',
    subject: `${dispatch.agentName} ${input.outcome === 'succeeded' ? 'finished' : 'could not finish'}: ${task.title}`,
    body: [input.summary, input.files?.length ? `Files changed:\n${input.files.map((file) => `- ${file}`).join('\n')}` : '', ready.length ? `Now ready to start: ${ready.map((candidate) => `${candidate.title} (${candidate.id})`).join(', ')}` : '', host.inItsCopy(run)].filter(Boolean).join('\n\n'),
    payload: { taskId: task.id, dispatchId: dispatch.id, outcome: input.outcome, files: input.files ?? [] },
  });
  return ok({ dispatchId: dispatch.id, state: input.outcome, next: 'Reported. End your turn now.' });
}

/** Stops a worker. Returns at once; what it started is stopped with it. */
export function workerStop(host: OrchestratorHost, caller: string, input: { dispatchId: string }): Reply {
  const dispatch = host.deps.store.getDispatch(input.dispatchId);
  const task = dispatch && host.deps.store.getTask(dispatch.taskId);
  if (!dispatch || !task) {
    return refuse('not_found', `dispatch ${input.dispatchId} does not exist`);
  }
  const run = host.activeRunOf(caller, task.runId);
  if (!run.ok) {
    return run;
  }
  if (isTerminal(DISPATCH_TRANSITIONS, dispatch.state)) {
    return refuse('conflict', `dispatch ${dispatch.id} has already ended (${dispatch.state})`);
  }
  host.later(host.stopDispatch(dispatch.id, { closeSession: true, taskTo: 'ready' }));
  return ok({ dispatchId: dispatch.id, state: 'stopping', next: 'The task is ready to be started again once the worker has stopped.' });
}

/** What a worker said and did, after the fact, cut to the last `limit` entries. */
export function workerRead(host: OrchestratorHost, caller: string, input: { dispatchId: string; limit?: number }): Reply {
  const dispatch = host.deps.store.getDispatch(input.dispatchId);
  const session = dispatch?.sessionId ? host.deps.journal.getSession(dispatch.sessionId) : undefined;
  if (!dispatch || !session || session.parentSessionId !== caller) {
    return refuse('not_found', `dispatch ${input.dispatchId} is not one of your workers`);
  }
  const entries = host.deps.journal
    .listItems(session.id)
    .filter((item) => !item.hidden && (item.kind === 'assistant_message' || item.kind === 'summary' || item.kind === 'tool_call' || item.kind === 'notice'))
    .slice(-(input.limit ?? 20))
    .map((item) => (item.kind === 'tool_call' ? `[tool] ${String(item.payload.title ?? '')} (${String(item.payload.state ?? '')})` : item.kind === 'notice' ? `[${String(item.payload.noticeKind)}]` : String(item.payload.text ?? '')));
  return ok({ dispatchId: dispatch.id, state: dispatch.state, sessionState: session.state, transcript: entries });
}
