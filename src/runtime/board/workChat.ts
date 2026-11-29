import type { JournalStore } from '../store/JournalStore';
import type { OrchestrationStore } from '../store/OrchestrationStore';
import { isWorking } from '../activity';

/**
 * The chat to show for a job ("Open its work" on a slice): the one rule, read by every screen from the slice's
 * record. Relay runs a slice's build itself, so the chat of the agent in charge can hold nothing for many minutes
 * while the builder works in its own.
 *
 * - The chat of whoever is in the middle of a reply for the job: the agent given its newest task (the builder while
 *   it builds or fixes, a reviewer while it is checked), else the agent in charge.
 * - Else the chat that last wrote something the owner can see (`JournalStore.lastShown`).
 * - Else none. A chat with nothing to show is never offered, the agent in charge's included: no button, not a blank page.
 */
export function workChat(deps: { store: OrchestrationStore; journal: JournalStore }, runId: string): { sessionId: string; agent: string } | null {
  const { store, journal } = deps;
  const run = store.getRun(runId);
  if (!run) {
    return null;
  }
  const goes = store.listRunDispatches(runId).filter((go) => !!go.sessionId).sort((a, b) => b.createdAt - a.createdAt);
  // (those at work first, the newest task first; then the rest; then the agent in charge)
  const ids = new Set([...[...goes.filter((go) => isWorking(go)), ...goes].map((go) => go.sessionId as string), run.coordinatorSessionId]);
  const chats = [...ids].flatMap((id) => {
    const session = journal.getSession(id);
    const shown = session && !journal.isInternal(id) ? journal.lastShown(id) : null;
    return session && shown !== null ? [{ sessionId: id, agent: session.agentName, shown }] : [];
  });
  const replying = chats.find((chat) => !!journal.runningTurn(chat.sessionId));
  const last = replying ?? chats.reduce<(typeof chats)[number] | null>((newest, chat) => (!newest || chat.shown > newest.shown ? chat : newest), null);
  return last ? { sessionId: last.sessionId, agent: last.agent } : null;
}
