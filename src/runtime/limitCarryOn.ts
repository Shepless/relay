import type { LimitStop } from '../shared/contracts/dashboard';
import { limitStanding } from '../shared/limits';
import { limitedOf, stoppedByLimit } from './usage/stopped';
import type { RuntimeHost } from './runtimeHost';

/**
 * Reads a runner's usage once no reply has ended for a while (30 s) and nothing is at work: while agents work, each
 * reply's end would otherwise start a reading. Until then the figures come from what the AI tool says by itself
 * (Claude Code, with every prompt), the timer, and the reading forced when a reply is cut off by a limit.
 */
export function readUsageWhenQuiet(rt: RuntimeHost, runnerKind: string): void {
  if (rt.quietStart || rt.stopping) {
    return;
  }
  clearTimeout(rt.usageSoon.get(runnerKind));
  const timer = setTimeout(() => {
    rt.usageSoon.delete(runnerKind);
    if (rt.stopping) {
      return;
    }
    if (rt.working() > 0) {
      readUsageWhenQuiet(rt, runnerKind);
      return;
    }
    void rt.usage.refresh(runnerKind);
  }, rt.usageQuietMs);
  timer.unref?.();
  rt.usageSoon.set(runnerKind, timer);
}

export function reachedResetAt(rt: RuntimeHost, runnerKind: string): number | null {
  const now = rt.core.clock.now();
  const reached = rt.usage.list().filter((row) => row.runnerKind === runnerKind && limitStanding(row, now) === 'reached');
  const resets = reached.map((row) => row.resetsAt ?? 0);
  return reached.length && resets.every((at) => at > 0) ? Math.max(...resets) : null;
}

export function rememberLimitReset(rt: RuntimeHost, runnerKind: string, resetsAt: number): void {
  rt.limitsSeen.set(runnerKind, resetsAt);
  rt.projectState.set(`limitResetsAt:${runnerKind}`, resetsAt);
}

export function savedLimitReset(rt: RuntimeHost, runnerKind: string, sessionIds: readonly string[]): number | undefined {
  const inMem = rt.limitsSeen.get(runnerKind);
  const inState = rt.projectState.get<number>(`limitResetsAt:${runnerKind}`);
  const onSessions = sessionIds
    .map((id) => rt.journal.getSession(id))
    .map((session) => (session ? limitedOf(session)?.resetsAt : undefined))
    .filter((at): at is number => typeof at === 'number' && at > 0);
  const candidates = [inMem, typeof inState === 'number' && inState > 0 ? inState : undefined, ...onSessions].filter((at): at is number => typeof at === 'number' && at > 0);
  return candidates.length ? Math.max(...candidates) : undefined;
}

/** The usage limits that have stopped work, as they stand now: the one rule, `stoppedByLimit`. */
export function limitStops(rt: RuntimeHost): LimitStop[] {
  return stoppedByLimit(
    rt.journal,
    rt.usage.list(),
    rt.core.clock.now(),
    (kind) => rt.toolNameFor(kind) ?? kind,
    (session) => {
      if (session.dispatchId === null) {
        return true;
      }
      // Keep helper sessions that an unfinished pipeline slice is actively held for usage on
      if (rt.pipeline.waitingForUsage(session.id)) {
        return true;
      }
      const dispatch = rt.orchestration.getDispatch(session.dispatchId);
      if (!dispatch) {
        return false;
      }
      if (dispatch.state === 'succeeded' || dispatch.state === 'failed' || dispatch.state === 'stopped' || dispatch.state === 'abandoned') {
        return false;
      }
      const task = rt.orchestration.getTask(dispatch.taskId);
      const run = task ? rt.orchestration.getRun(task.runId) : undefined;
      if (!run || run.state !== 'active') {
        return false;
      }
      // Exclude superseded helper dispatches when a newer dispatch exists for the same task
      const latest = rt.orchestration.listDispatches(dispatch.taskId).at(-1);
      return latest?.id === dispatch.id;
    },
  );
}

/**
 * Carries on the chats a usage limit stopped (all of them, or those of one AI tool): each is started again where it
 * needs to be and told to carry on from where it stopped, in the same chat, so it remembers everything. Asked for
 * by the owner ("Carry on now"), and done by Relay itself once a limit that was reached has started again
 * (`carryOnWhenLimitsReset`). How many were carried on.
 */
export async function carryOnAfterLimit(rt: RuntimeHost, runnerKind?: string): Promise<number> {
  let carried = 0;
  for (const stop of rt.limitStops().filter((candidate) => !runnerKind || candidate.runnerKind === runnerKind)) {
    for (const sessionId of stop.sessions) {
      // (the chat of a step of the new core's pipeline: the pipeline gives the step again in it, and nothing else is said to it)
      if (rt.pipeline.carryOn(sessionId)) {
        carried += 1;
        continue;
      }
      // (a chat whose reply the limit failed is started again first, with its memory, as its Carry on does)
      const state = rt.journal.getSession(sessionId)?.state;
      if ((state === 'failed' || state === 'interrupted') && !rt.sessions.isLive(sessionId) && !(await rt.sessions.resume(sessionId)).ok) {
        rt.core.log.warn('usage.carry_on_refused', { sessionId });
        continue;
      }
      const sent = rt.sessions.sendWhenLive(sessionId, { source: 'system', from: 'Relay', text: 'Your last reply was cut short because the AI tool had no allowance left. It has allowance again now. Carry on from where you stopped; do not start again.' });
      if (sent.ok) {
        carried += 1;
      } else {
        rt.core.log.warn('usage.carry_on_refused', { sessionId });
      }
    }
    rt.limitsSeen.delete(stop.runnerKind);
    rt.projectState.set(`limitResetsAt:${stop.runnerKind}`, undefined);
  }
  if (carried) {
    rt.core.log.info('usage.carried_on', { chats: carried });
  }
  return carried;
}

/**
 * Work a usage limit stopped starts again by itself when the limit does: looked at every minute. A limit Relay saw
 * reached, with the time it starts again, is carried on once that time has passed. One whose time the AI tool does
 * not say is the owner's to carry on, from its card.
 */
export async function carryOnWhenLimitsReset(rt: RuntimeHost): Promise<void> {
  if (rt.stopping || rt.startsNothing) {
    return;
  }
  const now = rt.core.clock.now();
  for (const stop of rt.limitStops()) {
    if (stop.resetsAt && stop.resetsAt > now) {
      rememberLimitReset(rt, stop.runnerKind, stop.resetsAt);
    } else if ((savedLimitReset(rt, stop.runnerKind, stop.sessions) ?? Infinity) <= now) {
      await rt.carryOnAfterLimit(stop.runnerKind);
    }
  }
}

/**
 * The timer's reading of every AI tool's usage: not forced, so one read within the minute is not read again, and a
 * tool that has just said its own figures is left alone (`UsageService.refresh`, `background`).
 */
export async function readUsage(rt: RuntimeHost): Promise<void> {
  if (rt.quietStart) {
    return;
  }
  await Promise.all(rt.runnerKinds().map((kind) => rt.usage.refresh(kind, { background: true })));
}
