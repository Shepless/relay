import { DISMISS } from '../shared/needs';
import { settledChat } from './board/dashboard';
import type { TaskEvent } from './orchestration/Orchestrator';
import { ok, refuse, type Outcome } from './store/StoreCore';
import { settleIfJobEnded, sliceEndedWhy } from './sliceEnd';
import type { RuntimeHost } from './runtimeHost';

/**
 * When a consulted agent answers (or cannot), the one who asked is told, and the question's own
 * short job is closed. The job is the asker's own, so the answer reaches it even when this was
 * set up again after a restart.
 */
export function answerConsult(rt: RuntimeHost, runId: string, agent: string, ended: Promise<TaskEvent>): void {
  void ended.then((event) => {
    const current = rt.orchestration.getRun(runId);
    if (!current || current.state !== 'active') {
      return;
    }
    rt.orchestrator.notifyCoordinator(current, current.coordinatorSessionId, { subject: `${agent} answered your question`, body: event.kind === 'reported' ? event.summary : `${agent} did not answer (${event.reason.replace(/_/g, ' ')}).`, payload: { consult: true } });
    rt.orchestration.setRunState(runId, event.kind === 'reported' ? 'completed' : 'stopped');
  });
}

/** After a restart: questions that were still being answered are watched again, so their answers still arrive and their jobs close. */
export function rewatchConsults(rt: RuntimeHost): void {
  for (const run of rt.orchestration.listRuns().filter((candidate) => candidate.state === 'active' && candidate.objective.startsWith('A question for '))) {
    const task = rt.orchestration.listTasks(run.id).find((candidate) => candidate.title.startsWith('Question from '));
    const dispatch = task ? rt.orchestration.listDispatches(task.id).at(-1) : undefined;
    if (!task || !dispatch) {
      rt.orchestration.setRunState(run.id, 'stopped');
      continue;
    }
    if (task.state === 'completed') {
      // (answered while nothing watched: the answer already went to the asker as mail)
      rt.orchestration.setRunState(run.id, 'completed');
      continue;
    }
    answerConsult(rt, run.id, dispatch.agentName, task.state === 'failed' ? Promise.resolve({ kind: 'ended', reason: String(task.result?.reason ?? 'failed') }) : rt.orchestrator.observe(task.id));
  }
}

/**
 * THE one end path for a slice's cards (docs/how-relay-works.md, "No stale state"): every card open on the slice's
 * chats is closed, whatever its kind or origin (Relay's own `coreHold` question too), with any card repeating one.
 */
export function endSliceQuestions(rt: RuntimeHost, specPath: string, why: string): number {
  const own = rt.sliceQuestions.allOpenOf(specPath);
  const again = own.flatMap((asked) => rt.sliceQuestions.twins(asked.sessionId, asked.item)).filter((twin) => !twin.item.payload.linkedTo);
  const withdrawn = rt.sessions.withdraw([...own, ...again], why);
  // (and its helpers that stopped with a problem or were cut off: their job ended, so they are left as they are)
  for (const sessionId of rt.sliceQuestions.sessionsOf(specPath)) {
    const session = rt.journal.getSession(sessionId);
    if (session && (session.parentSessionId || session.dispatchId)) {
      settleChat(rt, sessionId, DISMISS.helperEnded);
    }
  }
  return withdrawn;
}

/**
 * A chat that stopped with a problem or was cut off is left as it is: no longer asked about in "Needs you"
 * (`settledChat`), with one quiet line in it saying why. Anything that moves it on after this (a resume, a new
 * failure) makes it count again. False when it is not such a chat, or already left so.
 */
export function settleChat(rt: RuntimeHost, sessionId: string, line: string): boolean {
  const session = rt.journal.getSession(sessionId);
  if (!session || (session.state !== 'failed' && session.state !== 'interrupted') || settledChat(session)) {
    return false;
  }
  rt.journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), settledAt: Math.max(rt.core.clock.now(), session.updatedAt) } }, true);
  rt.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'settled', text: line } });
  rt.core.log.info('session.settled', { sessionId });
  return true;
}

/**
 * A card in "Needs you" dismissed (`DISMISS`). A question or a decision is the owner's alone: cancelled, and its
 * agent told "The owner dismissed this question.". A chat that stopped with a problem or was cut off is left as it is
 * (`settleChat`), by the owner or by Lead (`needs_dismiss`).
 */
export function dismissNeed(rt: RuntimeHost, input: { sessionId: string; questionId?: string; gateId?: string }, by: 'owner' | 'lead'): Outcome<{ dismissed: true }> {
  if ((input.questionId || input.gateId) && by !== 'owner') {
    return refuse('conflict', DISMISS.ownersOnly);
  }
  if (input.gateId) {
    const resolved = rt.orchestrator.gateResolve('user', { gateId: input.gateId, resolution: DISMISS.answer });
    return resolved.ok ? ok({ dismissed: true }) : resolved;
  }
  if (input.questionId) {
    const dismissed = rt.sessions.dismiss(input.sessionId, input.questionId);
    return dismissed.ok ? ok({ dismissed: true }) : dismissed;
  }
  return settleChat(rt, input.sessionId, DISMISS.dismissed) ? ok({ dismissed: true }) : refuse('illegal_transition', 'that chat has no problem to dismiss: it is not stopped with a problem or cut off, or it was already left as it is');
}

/**
 * At the engine's start: the questions still open of slices that are stopped, merged or back to Planned (left by a
 * version from before they were withdrawn with their slice) are withdrawn now, as a stop does.
 */
export function withdrawStaleQuestions(rt: RuntimeHost): void {
  const seen = new Set<string>();
  for (const item of rt.journal.allOpenQuestions()) {
    const specPath = rt.sliceQuestions.sliceOfSession(item.sessionId);
    if (!specPath || seen.has(specPath)) {
      continue;
    }
    seen.add(specPath);
    // (a slice deleted with its card open: nothing is left to answer it for, unless a job of it is still at work)
    const why = sliceEndedWhy(rt, specPath);
    if (why) {
      rt.endSliceQuestions(specPath, why);
    }
  }
  // (and helpers that stopped with a problem or were cut off, whose job ended while Relay was closed or before this rule)
  for (const session of rt.journal.listSessions()) {
    if ((session.parentSessionId || session.dispatchId) && (session.state === 'failed' || session.state === 'interrupted')) {
      settleIfJobEnded(rt, session.id);
    }
  }
}

/**
 * At the engine's start: a check's consent card or a workflow's card that nothing waits on any more (its waiter
 * lived in memory, and Relay was closed) would do nothing when answered. It is withdrawn, with why.
 */
export function withdrawOrphanCards(rt: RuntimeHost): void {
  const orphans = rt.journal.allOpenQuestions().filter((item) => {
    const consent = item.payload.consent as { key?: unknown; check?: unknown } | undefined;
    if (consent?.check === true) {
      return typeof consent.key !== 'string' || !rt.checks.waitsOn(consent.key);
    }
    return item.payload.workflow === true;
  });
  if (orphans.length) {
    rt.sessions.withdraw(orphans.map((item) => ({ sessionId: item.sessionId, item })), 'Relay was closed while it waited for this answer');
  }
}
