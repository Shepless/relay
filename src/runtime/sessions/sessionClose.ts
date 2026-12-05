import type { Session } from '../../shared/contracts/journal';
import { ok, refuse, type Outcome } from '../store/StoreCore';
import { idleToClose, type IdleChat } from './idle';
import { cancelOpenQuestions } from './sessionQuestions';
import { delay } from './sessionSend';
import type { SessionHost } from './sessionTypes';

/** How chats are closed (`SessionManager`'s closing): one at a time, the idle ones, and every one as the host goes away. */

/**
 * Closes a session: its running turn is stopped, its runner is asked to close, and every process
 * recorded for it is closed. The journal stays; the session can be resumed.
 */
export function close(manager: SessionHost, sessionId: string): Promise<Outcome<Session>> {
  const under = manager.closings.get(sessionId);
  if (under) {
    return under;
  }
  const closing = closeNow(manager, sessionId).finally(() => manager.closings.delete(sessionId));
  manager.closings.set(sessionId, closing);
  return closing;
}

export async function closeNow(manager: SessionHost, sessionId: string): Promise<Outcome<Session>> {
  const { journal, registry } = manager.deps;
  const live = manager.live.get(sessionId);
  if (!live) {
    const session = journal.getSession(sessionId);
    return session ? ok(session) : refuse('not_found', `session ${sessionId} does not exist`);
  }
  live.closing = true;
  live.held = true;
  if (live.turnId) {
    live.stopRequested = true;
    await live.adapter.stopTurn();
  }
  await live.adapter.close();
  const closed = await registry.closeSession(sessionId);
  // The runner's exit ends the running turn; wait for that to be written
  await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
  manager.live.delete(sessionId);
  cancelOpenQuestions(manager, sessionId);
  const current = journal.getSession(sessionId) as Session;
  manager.deps.log.info('session.closed', { sessionId, processesClosed: closed.closed, processesUnknown: closed.unknown });
  if (current.state === 'stopped' || current.state === 'failed') {
    return ok(current);
  }
  return journal.setSessionState(sessionId, 'stopped');
}

/**
 * Closes the idle chats `idleToClose` names (see idle.ts: the one rule for which stay warm), to free their runners'
 * memory. Never one with a reply running, a message waiting or a question open, nor one of Relay's own, nor one
 * `spare` says is in the middle of work. They are marked as closed for sitting idle, so mail starts them again.
 */
export async function trimIdle(manager: SessionHost, policy: { keep?: number; maxIdleMs?: number; spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): Promise<string[]> {
  const closing = idleToClose(manager.idleChats(policy), manager.deps.clock.now(), policy.keep, policy.maxIdleMs);
  await Promise.all(
    closing.map(async (sessionId) => {
      await manager.close(sessionId);
      manager.retired.add(sessionId);
    }),
  );
  if (closing.length) {
    manager.deps.log.info('sessions.trimmed', { closed: closing.length, live: manager.live.size });
  }
  return closing;
}

/** The open chats doing nothing (no reply, no message waiting), as the trim weighs them; `spare` ones left out. */
export function idleChats(manager: SessionHost, policy: { spare?(session: Session): boolean; finished?(session: Session): boolean; kept?(session: Session): boolean } = {}): IdleChat[] {
  const idle: IdleChat[] = [];
  for (const [sessionId, live] of manager.live) {
    const session = manager.deps.journal.getSession(sessionId);
    if (!session || session.state !== 'idle' || live.turnId || live.pumping || live.closing || manager.deps.journal.queuedTurns(sessionId).length > 0 || manager.deps.journal.isInternal(sessionId) || policy.spare?.(session)) {
      continue;
    }
    idle.push({ id: sessionId, lastActivity: live.lastActivity, finished: policy.finished?.(session) === true, kept: policy.kept?.(session) === true });
  }
  return idle;
}

/** Closes these chats, when each is still open and doing nothing (the app's one warm-chat limit asked). Their journals stay. */
export async function closeIdle(manager: SessionHost, ids: readonly string[]): Promise<string[]> {
  const idle = new Set(manager.idleChats().map((chat) => chat.id));
  const closing = ids.filter((id) => idle.has(id));
  await Promise.all(
    closing.map(async (sessionId) => {
      await manager.close(sessionId);
      manager.retired.add(sessionId);
    }),
  );
  if (closing.length) {
    manager.deps.log.info('sessions.trimmed', { closed: closing.length, live: manager.live.size, app: true });
  }
  return closing;
}

/** Closes sessions that have been idle for longer than `maxIdleMs`. Their journals stay. */
export async function retireIdle(manager: SessionHost, maxIdleMs: number): Promise<string[]> {
  const now = manager.deps.clock.now();
  const retired: string[] = [];
  for (const [sessionId, live] of [...manager.live]) {
    const session = manager.deps.journal.getSession(sessionId);
    if (session?.state === 'idle' && !live.turnId && manager.deps.journal.queuedTurns(sessionId).length === 0 && now - live.lastActivity >= maxIdleMs) {
      await manager.close(sessionId);
      manager.retired.add(sessionId);
      retired.push(sessionId);
    }
  }
  return retired;
}

/**
 * The host is going away (the window closes or reloads). Every runner is ended, and nothing is
 * written about it: a reply under way stays "running", a chat at work stays "working". That is
 * what a host that simply died leaves behind, so the next start picks all of it up the one proven
 * way. Ending the replies as "stopped" here would read as the user stopping the work.
 */
export async function freezeAll(manager: SessionHost): Promise<void> {
  manager.frozen = true;
  const all = [...manager.live];
  manager.live.clear();
  await Promise.all(
    all.map(async ([sessionId, live]) => {
      live.closing = true;
      // (the runner is asked to end its reply so that it exits promptly; nothing it says from here on is written)
      if (live.turnId) {
        await Promise.race([live.adapter.stopTurn().catch(() => undefined), delay(2000)]);
      }
      await live.adapter.close().catch(() => undefined);
      await manager.deps.registry.closeSession(sessionId).catch(() => undefined);
      await Promise.race([live.pumping ?? Promise.resolve(), delay(2000)]);
    }),
  );
  // A runner that was still starting ends itself when it sees Relay is closing: waited for, so the store is still there for it
  await Promise.race([Promise.allSettled([...manager.startings]), delay(5000)]);
}

export async function closeAll(manager: SessionHost): Promise<void> {
  await Promise.all([...manager.live.keys()].map((sessionId) => manager.close(sessionId)));
}
