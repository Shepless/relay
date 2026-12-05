import type { Dispatch, Task } from '../../shared/contracts/orchestration';
import type { OrchestratorHost } from './orchestratorTypes';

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
export function restartUnconfirmed(host: OrchestratorHost, cutLoops: string[] = []): number {
  const { store, journal, sessions } = host.deps;
  let restarted = 0;
  // (a build that could not be picked up is handed back to its coordinator: its workers are not started again)
  const cutRuns = new Set(cutLoops.map((loopId) => store.getLoop(loopId)?.runId));
  // A go cut off before its agent got the task: still starting, or marked ready a moment before the task was sent
  const neverGot = (dispatch: Dispatch) => dispatch.state === 'start_unknown' || (dispatch.state === 'ready' && !!dispatch.sessionId && !journal.listTurns(dispatch.sessionId).some((turn) => turn.source === 'dispatch' && turn.createdAt >= dispatch.createdAt));
  for (const run of store.listRuns().filter((candidate) => candidate.state === 'active' && !cutRuns.has(candidate.id))) {
    for (const dispatch of host.activeDispatches(run.id).filter(neverGot)) {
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
      host.later(host.launch(run, task, again.value, run.worktreeId || task.role === 'build' ? 'run' : 'current', session, true));
      restarted++;
    }
  }
  if (restarted) {
    host.deps.log.info('orchestration.restarted_unconfirmed', { restarted });
  }
  return restarted;
}

export function recover(host: OrchestratorHost, cutLoops: string[] = []): number {
  const { store } = host.deps;
  let abandoned = 0;
  const cutLoopRuns = new Set(cutLoops.map((loopId) => store.getLoop(loopId)?.runId));
  // A build, check and review that was under way has nothing driving it any more: its coordinator is told, once
  for (const loopId of cutLoops) {
    const loop = store.getLoop(loopId);
    const run = loop && store.getRun(loop.runId);
    if (loop && run) {
      host.send({ runId: run.id, from: 'relay', to: loop.callerSessionId, type: 'escalation', subject: `Cut off by a restart: ${loop.title}`, body: `Relay was restarted while this was being built, checked and reviewed (try ${loop.round} of ${loop.maxRounds}). The files changed so far are kept in the job's folder, and the slice shows as failed: Try again builds it again on the pipeline; the earlier work stays in that folder.`, payload: { loopId, reason: 'interrupted' } });
    }
  }
  for (const run of store.listRuns().filter((candidate) => candidate.state === 'active')) {
    // A worker that was being stopped when the window closed, or whose runner's exit could not be seen: after a
    // restart its runner is surely gone. It is stopped, so it no longer holds the job open or a worker's place
    for (const dispatch of host.activeDispatches(run.id).filter((candidate) => candidate.state === 'stop_unknown')) {
      store.setDispatchState(dispatch.id, 'stopped');
      const task = store.getTask(dispatch.taskId);
      if (task && (task.state === 'dispatched' || task.state === 'blocked')) {
        store.setTaskState(task.id, 'failed', { result: { reason: 'stopped', dispatchId: dispatch.id } });
      }
    }
    for (const dispatch of host.activeDispatches(run.id).filter((candidate) => candidate.state === 'ready' || candidate.state === 'start_unknown')) {
      if (dispatch.sessionId && host.deps.sessions.isLive(dispatch.sessionId)) {
        continue;
      }
      // Not cut off at all: its agent had asked something and ended its turn to wait for the answer. Nothing of
      // it was running when the window closed, so it goes on waiting; the answer starts its chat again
      if (dispatch.state === 'ready' && dispatch.sessionId && !cutLoopRuns.has(run.id) && host.deps.journal.listTurns(dispatch.sessionId).at(-1)?.state === 'ended' && host.isWaiting(dispatch.sessionId, dispatch)) {
        continue;
      }
      const task = store.getTask(dispatch.taskId) as Task;
      store.setDispatchState(dispatch.id, 'abandoned', { lastError: 'host_restart' });
      // (a procedure that was picked up again and is waiting on this task hears that it will not finish)
      const watched = host.notify(task.id, { kind: 'ended', reason: 'interrupted' });
      if (task.state === 'dispatched' || task.state === 'blocked') {
        store.setTaskState(task.id, 'failed', { result: { reason: 'interrupted', dispatchId: dispatch.id } });
      }
      abandoned++;
      // (a worker of a build, check and review: its coordinator hears about the whole of it, once)
      if (watched || cutLoopRuns.has(run.id)) {
        continue;
      }
      host.send({ runId: run.id, from: 'relay', to: run.coordinatorSessionId, type: 'escalation', subject: `${dispatch.agentName} was interrupted: ${task.title}`, body: 'The window closed while this worker was on the task. What it had done is in its folder; it did not report. The task is recorded as failed; start it again if it is still wanted.', payload: { taskId: task.id, dispatchId: dispatch.id, reason: 'interrupted' } });
    }
  }
  if (abandoned) {
    host.deps.log.info('orchestration.recovered', { abandoned });
  }
  return abandoned;
}
