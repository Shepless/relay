import type { Session, Turn } from '../../shared/contracts/journal';
import { splitSummary } from '../../shared/summary';
import { titleFromSummary } from '../../shared/title';
import type { TurnEnd } from '../runners/RunnerAdapter';
import { cancelOpenQuestions, openQuestions } from './sessionQuestions';
import type { Live, SessionHost } from './sessionTypes';

/** How a reply is finished (`SessionManager`'s turn end): its state written, its summary lifted, its listeners told; and a runner that exits. */

export function finishTurn(manager: SessionHost, sessionId: string, live: Live, turn: Turn, end: TurnEnd): TurnEnd {
  const { journal, log } = manager.deps;
  if (manager.frozen) {
    return end;
  }
  // A stop the user asked for is a stop, whatever the runner did on its way out
  const final: TurnEnd = live.stopRequested ? { state: 'stopped', stopReason: live.steering ? 'steered' : 'user' } : end;
  if (final.state !== 'failed') {
    live.preambleDue = false; // a prompt that carried it got through
  }
  cancelOpenQuestions(manager, sessionId, turn.id);
  liftSummary(manager, sessionId, turn.id);
  if (final.state === 'failed') {
    journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_failed', reason: final.stopReason, text: final.error ?? '' } });
  } else if (final.state === 'ended' && final.stopReason !== 'end_turn') {
    journal.upsertItem({ sessionId, turnId: turn.id, kind: 'notice', payload: { noticeKind: 'turn_limited', reason: final.stopReason } });
  }
  journal.setTurnState(turn.id, final.state, { stopReason: final.stopReason });
  live.turnId = undefined;
  live.stopRequested = false;
  live.steering = false;
  live.lastActivity = manager.deps.clock.now();
  if (final.state === 'stopped') {
    live.held = true;
  }
  log.info('turn.ended', { sessionId, turnId: turn.id, state: final.state, stopReason: final.stopReason });

  const session = journal.getSession(sessionId) as Session;
  if (final.stopReason === 'runner_exited') {
    if (session.state === 'working' || session.state === 'needs_user') {
      journal.setSessionState(sessionId, live.closing ? 'stopped' : 'failed');
    }
  } else {
    // A card that outlives the turn (asked through a tool) keeps the session showing as needing the user
    const waiting = openQuestions(manager, sessionId).length > 0;
    if (session.state === 'working') {
      journal.setSessionState(sessionId, waiting ? 'needs_user' : 'idle');
    } else if (session.state === 'needs_user' && !waiting) {
      journal.setSessionState(sessionId, 'idle');
    }
  }
  const ended = { session: journal.getSession(sessionId) as Session, turn: journal.getTurn(turn.id) as Turn };
  for (const listener of [...manager.turnListeners]) {
    try {
      listener(ended);
    } catch {
      log.warn('turn.listener_failed', { sessionId, turnId: turn.id });
    }
  }
  return final;
}

/** Lifts the answer's closing Requested → Done block into a summary item of its own (brief, section 11.3). */
export function liftSummary(manager: SessionHost, sessionId: string, turnId: string): void {
  const { journal } = manager.deps;
  const last = journal.listTurnItems(turnId).filter((item) => item.kind === 'assistant_message').at(-1);
  const split = last && typeof last.payload.text === 'string' ? splitSummary(last.payload.text) : undefined;
  if (!last || !split) {
    return;
  }
  journal.upsertItem({ sessionId, itemId: last.itemId, kind: 'assistant_message', mode: 'merge', payload: { text: split.before }, hidden: split.before === '' });
  journal.upsertItem({ sessionId, itemId: `${turnId}:summary`, turnId, kind: 'summary', payload: { text: split.summary } });
  // The chat is named by its first summary: the agent's own line for what was asked (once; a name the owner gave wins)
  const session = journal.getSession(sessionId);
  const named = titleFromSummary(split.summary);
  if (session && !session.parentSessionId && session.runner?.namedBySummary !== true && named) {
    journal.setRunnerInfo(sessionId, { runner: { ...(session.runner ?? {}), autoTitle: named, namedBySummary: true } }, true);
  }
}

/** The runner's process ended. Unless the session was being closed, that is a failure. */
export async function runnerExited(manager: SessionHost, sessionId: string, live: Live): Promise<void> {
  if (manager.live.get(sessionId) !== live) {
    return;
  }
  // A running turn is ended by its own prompt returning; let that be written first
  await live.pumping;
  if (manager.live.get(sessionId) !== live || live.closing) {
    return;
  }
  manager.live.delete(sessionId);
  cancelOpenQuestions(manager, sessionId);
  const session = manager.deps.journal.getSession(sessionId);
  manager.deps.log.warn('session.runner_exited', { sessionId });
  if (session && session.state !== 'failed' && session.state !== 'stopped') {
    manager.deps.journal.upsertItem({ sessionId, kind: 'notice', payload: { noticeKind: 'runner_exited' } });
    manager.deps.journal.setSessionState(sessionId, 'failed');
  }
  // Helpers the runner started may have outlived it
  await manager.deps.registry.closeSession(sessionId);
}
