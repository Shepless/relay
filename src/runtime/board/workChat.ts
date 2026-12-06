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
  return workChats(deps, [runId]).get(runId) ?? null;
}

/** The chat to show for each of these jobs (`workChat`'s rule), read in three queries however many there are: the Roadmap's every slice. */
export function workChats(deps: { store: OrchestrationStore; journal: JournalStore }, runIds: readonly string[]): Map<string, { sessionId: string; agent: string } | null> {
  const runs = deps.store.runsWithDispatches(runIds);
  // (each job's chats in the order the rule looks at them: those at work first, the newest task first; then the rest; then the agent in charge)
  const order = new Map(
    [...runs].map(([runId, run]) => {
      const goes = run.dispatches.filter((go) => !!go.sessionId).sort((a, b) => b.createdAt - a.createdAt);
      return [runId, [...new Set([...[...goes.filter((go) => isWorking(go)), ...goes].map((go) => go.sessionId as string), run.coordinatorSessionId])]];
    }),
  );
  const shown = deps.journal.shownChats([...new Set([...order.values()].flat())]);
  return new Map(
    runIds.map((runId) => {
      // (a chat with nothing to show, or Relay's own, is never offered)
      const chats = (order.get(runId) ?? []).flatMap((id) => ((chat) => (chat ? [{ sessionId: id, ...chat }] : []))(shown.get(id)));
      const replying = chats.find((chat) => chat.replying);
      const last = replying ?? chats.reduce<(typeof chats)[number] | null>((newest, chat) => (!newest || chat.shown > newest.shown ? chat : newest), null);
      return [runId, last ? { sessionId: last.sessionId, agent: last.agent } : null];
    }),
  );
}
