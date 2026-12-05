import type { Session } from '../../../shared/contracts/journal';
import { cutOffByUsage } from '../../sessions/limits';
import type { SessionRoute } from '../../sessions/SessionManager';
import type { BuildReason, LogEvent } from '../sliceLog';
import type { At, PipelineHost } from '../pipelineTypes';
import { isInitialBuild, isWorktreeUnbuilt } from './building';

/** How long an agent may be in the middle of a reply with nothing written in its chat (longer than any one command of an agent's may run, and than the tests Relay runs itself). */
const SILENT_MS = 30 * 60_000;

/** Clears tracked fallback routes for a slice when a fresh go/usage window starts or the slice settles. */
export function clearTriedFor(host: PipelineHost, sliceId: string): void {
  const prefix = `${sliceId}:`;
  for (const key of [...host.triedRoutes.keys()]) {
    if (key.startsWith(prefix)) {
      host.triedRoutes.delete(key);
    }
  }
}

/** Clears stale `runner.limited` flags on all helper sessions recorded for a slice once it settles. */
export function clearSliceLimits(host: PipelineHost, events: readonly LogEvent[]): void {
  const seen = new Set<string>();
  for (const event of events) {
    const sid = event.kind === 'agent_ended' ? event.data.sessionId : event.kind === 'held' ? event.data.sessionId : undefined;
    if (sid && !seen.has(sid)) {
      seen.add(sid);
      host.deps.sessions.clearLimited(sid);
    }
  }
}

/**
 * Picks the next unused fallback route for a step/round without ping-ponging back to already-tried `(runner, model)` pairs.
 * When `commit` is true, records both the exhausted current route and the chosen route in `triedRoutes`.
 */
export function pickFallback(host: PipelineHost, scopeKey: string, session: Session, commit: boolean): SessionRoute | undefined {
  const tried = [...(host.triedRoutes.get(scopeKey) ?? [])];
  const has = (list: { runner: string; model?: string }[], entry: { runner: string; model?: string }) =>
    list.some((item) => item.runner === entry.runner && item.model === entry.model);
  const next = host.deps.fallbackFor?.(session, tried);
  if (!next) {
    return undefined;
  }
  const { from, ...route } = next;
  const current = from ?? ((session.runner?.route as { runner?: string; model?: string } | undefined)?.runner ? { runner: (session.runner?.route as { runner: string; model?: string }).runner, model: (session.runner?.route as { runner: string; model?: string }).model } : undefined);
  if (has(tried, { runner: route.runner, model: route.model })) {
    return undefined;
  }
  if (commit) {
    if (current && !has(tried, current)) {
      tried.push(current);
    }
    tried.push({ runner: route.runner, model: route.model });
    host.triedRoutes.set(scopeKey, tried);
  }
  return route;
}

/**
 * An agent is on a step: how its task stands now. Ended: written down, and the next thing follows. Still at it:
 * nothing to do but wait, unless its agent is no longer there at all (its reply was cut off by a usage limit and
 * nothing picked it up, its AI tool went away): then the go is given up, and the step is given again.
 */
export async function watch(host: PipelineHost, at: At, open: LogEvent<'agent_started'>): Promise<boolean> {
  const { store, journal, sessions, orchestrator } = host.deps;
  const { role, step, taskId, agent, round, key } = open.data;
  const task = store.getTask(taskId);
  const dispatch = task ? store.listDispatches(task.id).at(-1) : undefined;
  const end = (ok: boolean, why?: string) => {
    host.idleSince.delete(taskId);
    host.quietSince.delete(taskId);
    host.add(at, 'agent_ended', { role, step, taskId, agent, ok, ...(why ? { why } : {}), ...(dispatch?.sessionId ? { sessionId: dispatch.sessionId } : {}), ...(round !== undefined ? { round } : {}), ...(key !== undefined ? { key } : {}) });
    return true;
  };
  if (!task || !dispatch) {
    return end(false, 'lost');
  }
  if (task.state === 'completed') {
    // (its reply has ended and been checked before anything is measured: a report comes before the reply's end)
    if (dispatch.sessionId) {
      await sessions.settled(dispatch.sessionId);
    }
    host.at('agent_ended', at.sliceId);
    return end(true);
  }
  if (task.state === 'failed' || task.state === 'ready') {
    // A builder that reported `failed` itself meant to stop: only an unbuilt initial step with no worktree
    // changes is `declined`; otherwise (`tests`, `review`, `small`, `clash`, or existing changes) it is a reported
    // failure whose work is kept. Neither is treated as a crash to restart blindly.
    if (role === 'build' && task.state === 'failed' && dispatch.outcome === 'failed') {
      if (dispatch.sessionId) {
        await sessions.settled(dispatch.sessionId);
      }
      const reason = (open.data.reason ?? 'build') as BuildReason;
      const unbuilt = isInitialBuild(reason) && (await isWorktreeUnbuilt(host, at));
      return end(false, unbuilt ? 'declined' : 'reported_failed');
    }
    const why = String((task.result as { reason?: unknown } | null)?.reason ?? dispatch.lastError ?? (task.state === 'ready' ? 'stopped' : 'failed'));
    return end(false, why === 'host_restart' ? 'interrupted' : why);
  }
  // Still its task. Is its agent still there?
  if (dispatch.state === 'ready' && dispatch.sessionId) {
    const turns = journal.listTurns(dispatch.sessionId);
    const mine = turns.filter((turn) => (turn.startedAt ?? turn.createdAt) >= dispatch.createdAt);
    const busy = turns.some((turn) => turn.state === 'queued' || turn.state === 'running');
    // An agent in the middle of a reply that has written nothing in its chat for a long time is not left there: it
    // waits on a command of its own that hangs, or its AI tool stopped answering (tiktok, 2026-11-30: a reviewer
    // waited 45 minutes on a test run in containers that never ended, and its slice sat in Checking). Relay ends
    // that go itself, and the step is given again like any other go that did not finish
    const replying = turns.find((turn) => turn.state === 'running');
    if (replying) {
      const silentMs = host.deps.timing?.silentMs ?? SILENT_MS;
      // (timed by this run of Relay from when it last saw the chat change: what is newest in the chat, and when it was first seen so)
      const mark = `${replying.id}:${journal.lastWrittenAt(dispatch.sessionId) ?? ''}`;
      const seen = host.quietSince.get(taskId);
      const last = seen?.mark === mark ? seen.since : Date.now();
      host.quietSince.set(taskId, { mark, since: last });
      // (never one that waits on the owner in the middle of its reply: a permission it asked for, a question of its own. That wait is the owner's to end)
      const asking = () => journal.getSession(dispatch.sessionId as string)?.state === 'needs_user' || journal.openQuestions(dispatch.sessionId as string).length > 0;
      if (Date.now() - last > silentMs && asking()) {
        // (and the silence is counted again from its answer, not from before it asked)
        host.quietSince.set(taskId, { mark, since: Date.now() });
      } else if (Date.now() - last > silentMs) {
        host.quietSince.delete(taskId);
        host.add(at, 'note', { text: `${agent} was in the middle of a reply and had done nothing for ${Math.max(1, Math.round(silentMs / 60_000))} minutes: Relay ended that go, and gives the step again` });
        host.deps.log.info('pipeline.silent', { sliceId: at.sliceId, taskId, role, agent });
        orchestrator.giveUp(dispatch.id, 'silent');
        // (its AI tool is closed with whatever it was waiting on; the next go starts in a chat of its own)
        await sessions.close(dispatch.sessionId).catch(() => undefined);
        // (and the containers it started in its copy, which it may have been waiting on, are taken down: the next go does not wait on them too)
        await host.deps.newCore.containersDown(journal.getSession(dispatch.sessionId)?.cwd ?? '').catch(() => undefined);
        return true;
      }
      // (looked at again by the pipeline's own tick: a look asked for here, a minute off, would hold back every nearer one)
    } else {
      host.quietSince.delete(taskId);
    }
    // An agent that ended its reply to wait for an answer is not idle: it is still at its step. One that waits on the
    // owner waits as long as that takes (its question is with them). One that asked Lead is answered by Lead's chat,
    // which the question woke; when that chat's reply has ended and it gave no answer, Relay answers in its place,
    // so nobody waits on nobody
    const waiting = busy || !mine.length ? undefined : orchestrator.waitingOn(dispatch.sessionId, dispatch);
    if (waiting?.on === 'lead') {
      const lead = journal.listTurns(at.run.coordinatorSessionId);
      const answering = lead.some((turn) => turn.state === 'queued' || turn.state === 'running');
      const since = answering ? Date.now() : (host.askedSince.get(taskId) ?? Date.now());
      host.askedSince.set(taskId, since);
      const wait = host.deps.timing?.answerMs ?? 120_000;
      if (answering || Date.now() - since < wait) {
        host.poke(at.sliceId, Math.min(wait, 5000));
        return false;
      }
      host.askedSince.delete(taskId);
      orchestrator.answerForLead(waiting.question, 'Nobody could answer your question in time. Decide it yourself, the way that fits the slice\'s plan best, say in your reply what you chose and why, and carry on with your task.');
      host.deps.log.info('pipeline.answered_for_lead', { sliceId: at.sliceId, taskId });
      return false;
    }
    host.askedSince.delete(taskId);
    const session = journal.getSession(dispatch.sessionId);
    const live = sessions.isLive(dispatch.sessionId);
    const goneBeforeTurn = !mine.length && (!live || session?.state === 'failed');
    if (busy || waiting || (!mine.length && !goneBeforeTurn)) {
      host.idleSince.delete(taskId);
      return false;
    }
    const since = host.idleSince.get(taskId) ?? Date.now();
    host.idleSince.set(taskId, since);
    const stale = host.deps.timing?.staleMs ?? 5000;
    if (Date.now() - since < stale) {
      host.poke(at.sliceId, stale - (Date.now() - since) + 5);
      return false;
    }
    const lastTurn = mine.at(-1);
    const lastItems = lastTurn ? journal.listTurnItems(lastTurn.id) : [];
    const said = lastItems.filter((item) => item.kind === 'assistant_message').map((item) => String(item.payload.text ?? '')).join('');
    const failedError = lastItems.find((item) => item.kind === 'notice' && item.payload.noticeKind === 'turn_failed')?.payload.text;
    const limitEnd =
      lastTurn?.state === 'failed'
        ? { state: 'failed' as const, stopReason: lastTurn.stopReason ?? 'runner_error', error: typeof failedError === 'string' ? failedError : '' }
        : { state: 'ended' as const, stopReason: lastTurn?.stopReason ?? 'end_turn' };
    const why = cutOffByUsage(limitEnd, said) ? 'out_of_usage' : live && session?.state !== 'failed' ? 'no_reply' : 'gone';
    orchestrator.giveUp(dispatch.id, why);
    return true;
  }
  return false;
}
