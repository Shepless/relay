import { workerPreamble } from './orchestration/workerPreamble';
import type { RuntimeHost } from './runtimeHost';
import { rewatchConsults } from './openQuestions';
import { closeFinishedJobs } from './housekeeping';

/**
 * What was under way when Relay last stopped is carried on, or ended where it cannot be (engine start). A loop an
 * older Relay left running is ended.
 */
export async function carryOnAfterRestart(rt: RuntimeHost): Promise<void> {
  rewatchConsults(rt);
  // (a loop an older Relay left running is ended: slices are built by the pipeline alone)
  const cut = rt.orchestration.lastRecovery.loops;
  for (const loopId of cut) {
    rt.orchestration.endLoop(loopId, 'interrupted', { reason: 'host_restart' });
  }
  if (rt.carryOn) {
    await continueAfterRestart(rt, cut);
    rt.orchestrator.restartUnconfirmed(cut);
  }
  // Work that could not be continued has no runner any more
  rt.orchestrator.recover(cut);
  rt.orchestration.lastRecovery = { loops: [] };
}

/**
 * The owner wrote in a quiet start (RELAY_NO_PROBE=1): what the start held back is done now, once, as a start
 * does it. Work cut off by the last stop is carried on (or ended where it cannot be), approved work is merged,
 * the new core's slices move on, a due baseline runs, releases and pull requests are looked at. Until then a
 * throwaway copy started for a screenshot showed the copied store as it is and started no agent by itself; nothing
 * was ended or written in its place, so the work can still be carried on.
 */
export async function liftQuiet(rt: RuntimeHost): Promise<void> {
  // (a store of another Relay home's stays held: what it would carry on is that Relay's)
  if (!rt.held || rt.stopping || rt.othersStore) {
    return;
  }
  rt.held = false;
  rt.core.log.info('runtime.held_released', {});
  await carryOnAfterRestart(rt);
  closeFinishedJobs(rt);
  rt.sliceRecords.sync();
  rt.pipeline.start();
  rt.newCore.start();
  rt.releaseAll();
  rt.pullRequests.start();
}

/**
 * Carries on after a restart that cut work off (the owner's decision of 2026-11-19): each chat that
 * was working is continued with its memory and told to pick up where it left off; chats that were
 * idle may be started again by mail. A loop an older Relay left running is ended and its slice shows
 * as failed, to be tried again on the pipeline; its workers are then not continued.
 */
export async function continueAfterRestart(rt: RuntimeHost, cutLoops: string[]): Promise<void> {
  const { interrupted, closed } = rt.journal.lastRecovery;
  // (the agents that could not be picked up again: the slices they were building have failed, cut off)
  const lost: string[] = [];
  rt.sessions.markRetired(closed);
  const cutLoopRuns = new Set(cutLoops.map((loopId) => rt.orchestration.getLoop(loopId)?.runId));
  await Promise.all(
    interrupted.map(async (sessionId) => {
      const session = rt.journal.getSession(sessionId);
      if (!session || rt.journal.isInternal(sessionId)) {
        return;
      }
      const dispatch = rt.orchestrator.currentDispatch(sessionId);
      const task = dispatch && rt.orchestration.getTask(dispatch.taskId);
      if (task && cutLoopRuns.has(task.runId)) {
        return;
      }
      // Its agent never got its task (it was cut off while starting), or the chat never got anything at all:
      // there is nothing to carry on. A task it never got is given to it afresh (see restartUnconfirmed).
      if (dispatch?.state === 'start_unknown' || rt.journal.listTurns(sessionId).length === 0) {
        return;
      }
      // Its last reply had finished, and it was waiting on the owner (a runtime-owned question card that outlives
      // the turn): nothing was cut off. Stale ACP runner question cards (`origin !== 'runtime'`) cannot be answered
      // while the runner is not live, so only runtime-owned open questions hold back automatic restart recovery.
      if (rt.journal.openQuestions(sessionId).some((q) => q.payload.origin === 'runtime')) {
        return;
      }
      const last = rt.journal.listTurns(sessionId).filter((turn) => turn.state !== 'queued').at(-1);
      if (last && last.state !== 'interrupted' && !rt.journal.listTurns(sessionId).some((turn) => turn.state === 'queued')) {
        return;
      }
      // Its agent was still being started for a message of the owner's when Relay went away (a new chat's first
      // message, or one to a chat that had been closed): no reply was cut off, so it is not told one was. It is
      // started, and the message that waited is sent
      if ((!last || last.state !== 'interrupted') && !dispatch && !session.parentSessionId) {
        const resumed = await rt.sessions.resume(sessionId, { preserveAutoContinues: true });
        if (!resumed.ok) {
          rt.core.log.warn('runtime.continue_failed', { sessionId });
          return;
        }
        rt.sessions.continueQueue(sessionId);
        rt.core.log.info('runtime.continued', { sessionId, dispatchId: null });
        return;
      }
      // A helper that is no longer on any task (it was given up, or handed to a fresh chat) has nothing
      // of its own to carry on: telling it to would have it redo work someone else now has
      if (session.parentSessionId && !dispatch) {
        return;
      }
      // Crash-loop cap: at most 3 automatic continuations within 5 minutes. Beyond that, set the chat aside
      // in Needs you rather than retrying a crashing session for ever.
      const now = rt.core.clock.now();
      const prior = Array.isArray(session.runner?.autoContinues) ? (session.runner.autoContinues as unknown[]).filter((t): t is number => typeof t === 'number' && now - t < 5 * 60_000) : [];
      if (prior.length >= 3) {
        rt.journal.upsertItem({
          sessionId,
          kind: 'notice',
          payload: {
            noticeKind: 'crash_loop',
            text: 'This chat was cut off 3 times in 5 minutes, so Relay paused it instead of retrying again. Send a message or click Resume when you want it to carry on.',
          },
        });
        rt.core.log.warn('runtime.continue_capped', { sessionId, recent: prior.length });
        lost.push(sessionId);
        return;
      }
      rt.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoContinues: [...prior, now] } });
      // Inspect the interrupted turn's tool calls so the resumed agent knows which step was cut off (e.g. a
      // migration or docker compose up) and verifies whether it already took effect before repeating it.
      // JournalStore.recover() transitions interrupted pending/running/in_progress tool calls to `state: 'stopped'`.
      const lastItems = last ? rt.journal.listItems(sessionId).filter((item) => item.turnId === last.id) : [];
      const hadOutput = lastItems.some((item) => item.kind !== 'user_message' && item.kind !== 'notice');
      const toolCalls = lastItems.filter((item) => item.kind === 'tool_call');
      const inFlight = toolCalls.filter(
        (item) =>
          item.payload.state === 'stopped' ||
          item.payload.state === 'running' ||
          item.payload.state === 'pending' ||
          item.payload.state === 'in_progress',
      );
      const notedCalls = inFlight.slice(-5).map((item) => {
        const rawTool =
          typeof item.payload.tool === 'string' && item.payload.tool.trim()
            ? item.payload.tool.trim()
            : typeof item.payload.name === 'string' && item.payload.name.trim()
              ? item.payload.name.trim()
              : '';
        const detail =
          typeof item.payload.title === 'string' && item.payload.title.trim()
            ? item.payload.title.trim().slice(0, 120)
            : typeof item.payload.command === 'string' && item.payload.command.trim()
              ? item.payload.command.trim().slice(0, 120)
              : '';
        if (rawTool && detail && detail !== rawTool) {
          return `${rawTool} (${detail})`;
        }
        return rawTool || detail || 'tool';
      });
      const cutOffDetail = notedCalls.length
        ? `Steps that were in flight when Relay stopped: ${notedCalls.join('; ')}. Verify whether they already took effect before repeating them (for example, do not run a migration or docker compose up a second time if it already ran).`
        : !hadOutput
          ? 'Your previous turn stopped before any reply or tool call ran, so it is safe to proceed cleanly from the last message.'
          : '';
      const resumed = await rt.sessions.resume(sessionId, { preserveAutoContinues: true });
      if (!resumed.ok) {
        rt.core.log.warn('runtime.continue_failed', { sessionId });
        lost.push(sessionId);
        return;
      }
      rt.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'continued_after_restart' } });
      // Its conversation could not be picked up (its tool started it afresh): it remembers nothing, so it is given
      // its task again, as it was first given (`workerPreamble`), with what to check before it changes anything.
      // Told only "carry on", it had to piece its task together from the inbox and git (2026-11-30)
      const run = dispatch && task && rt.sessions.startedFresh(sessionId) ? rt.orchestration.getRun(task.runId) : undefined;
      const ends = task ? rt.orchestrator.coreStep(task.id)?.ends : undefined;
      rt.sessions.send(sessionId, {
        source: 'system',
        from: 'Relay',
        text: run && dispatch && task
          ? [
              '[restart] You were cut off',
              '',
              'Relay was restarted while you were working, and your earlier conversation could not be picked up again, so you do not remember it. Here is the task you were given. What you had already done is still in the files (they are as you left them): check it first (git status, git diff), then carry on from there. Do not start again from the beginning.',
              ...(cutOffDetail ? ['', cutOffDetail] : []),
              '',
              workerPreamble({ run, task, dispatch, coordinator: rt.journal.getSession(run.coordinatorSessionId)?.agentName ?? 'Lead', followUp: false, ends }),
            ].join('\n')
          : [
              '[restart] You were cut off',
              ...(dispatch && task ? [`run: ${task.runId}`, `task: ${task.id}`, `dispatch: ${dispatch.id}`] : []),
              '',
              'Relay was restarted while you were working, so your last reply was cut off part-way. Check what you had already done (the files are as you left them), then carry on from there. Do not start again from the beginning.',
              ...(cutOffDetail ? ['', cutOffDetail] : []),
              // (a step of the new core's pipeline ends as it was told at first: with its reply, or its one verdict)
              ...(dispatch && task ? [ends === 'turn' ? 'When you are done, simply end your reply: there is nothing you have to report.' : ends === 'verdict' ? 'End with ONE call of the `verdict` tool, then end your reply.' : `When you are done, report with report_done (task "${task.id}", dispatch "${dispatch.id}"), exactly once.`] : []),
            ].join('\n'),
      });
      rt.sessions.continueQueue(sessionId);
      rt.core.log.info('runtime.continued', { sessionId, dispatchId: dispatch?.id ?? null });
    }),
  );
  // A chat that was resting while its helpers worked was closed by the restart. Its helpers carry
  // on, so it is started again now, to be there when they report: a chat in charge of running
  // work must not read as closed. (If it cannot be started, their report still starts it later.)
  const cut = new Set(cutLoops);
  const inCharge = new Set(
    rt.orchestration
      .listRuns()
      .filter((run) => run.state === 'active')
      // (a slice of the new core is followed by its pipeline, not by its chat: nobody reports to that chat, so it is
      // not started for it. Starting it held the whole start back by 20 seconds after a crash, 2026-11-29)
      .filter((run) => !rt.pipeline.ownsRun(run.id))
      .filter((run) => rt.activity.busy(run.id, cut))
      .map((run) => run.coordinatorSessionId),
  );
  await Promise.all(
    closed
      .filter((sessionId) => inCharge.has(sessionId) && !rt.sessions.isLive(sessionId) && !rt.journal.isInternal(sessionId))
      .map(async (sessionId) => {
        const resumed = await rt.sessions.resume(sessionId);
        rt.core.log[resumed.ok ? 'info' : 'warn'](resumed.ok ? 'runtime.woken_for_helpers' : 'runtime.wake_failed', { sessionId });
        if (!resumed.ok) {
          lost.push(sessionId);
        }
      }),
  );
  await cutOffSlices(rt, lost);
}

/**
 * A slice whose build had an agent that could not be picked up again after a restart has failed, cut off: its job is
 * stopped where it stands (its work stays in its copy) and its record says so, so it is never left stuck as "being
 * built". Its next build carries on in that copy; the first is started by Relay itself (PlanService).
 */
export async function cutOffSlices(rt: RuntimeHost, lost: string[]): Promise<void> {
  const runs = new Set<string>();
  for (const sessionId of lost) {
    const dispatch = rt.orchestrator.currentDispatch(sessionId);
    const runId = (dispatch && rt.orchestration.getTask(dispatch.taskId)?.runId) ?? rt.orchestration.listRuns().find((run) => run.coordinatorSessionId === sessionId && run.state === 'active')?.id;
    if (runId) {
      runs.add(runId);
    }
  }
  for (const runId of runs) {
    const run = rt.orchestration.getRun(runId);
    const record = run?.specPath ? rt.sliceRecords.forRun(runId) : undefined;
    if (!run || run.state !== 'active' || !record) {
      continue;
    }
    // (a slice of the new core is not cut off: its pipeline gives the step to an agent again)
    if (rt.pipeline.ownsRun(runId)) {
      continue;
    }
    rt.sliceRecords.cutOff(record.project, record.specPath, runId);
    await rt.orchestrator.stopRun(runId);
    rt.core.log.warn('slice.cut_off', { runId, specPath: record.specPath });
  }
}
