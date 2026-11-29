/** How many idle chats are kept open, ready to answer at once: the most recently used. */
export const WARM_CHATS = 5;
/** An idle chat is closed after this long, however few are open. */
export const IDLE_CLOSE_MS = 30 * 60_000;

/** An open chat that is doing nothing: no reply running, no message waiting, no question open. */
export interface IdleChat {
  id: string;
  /** When it last started or finished a reply. */
  lastActivity: number;
  /** A helper whose job is over: nothing more will be asked of it. */
  finished?: boolean;
  /** The project's own chat: not one of the `keep` most recently used, so never closed for being past them. */
  kept?: boolean;
}

/**
 * Which idle chats are closed to free their AI tools' memory (docs/plans/performance.md, item 1). The one rule: a
 * helper whose job is over is closed; so is a chat idle for `maxIdleMs`; of the rest, the `keep` most recently used
 * stay open and the others are closed. The project's own chat (`kept`) is not counted among them: it is closed only
 * for sitting idle. A closed chat keeps its history, and a message to it starts it again.
 *
 * Only idle chats are given here: one at work, waiting on the owner, or in the middle of a job is never a candidate
 * (`SessionManager.trimIdle`, `Runtime.trimIdle`).
 */
export function idleToClose(idle: IdleChat[], now: number, keep = WARM_CHATS, maxIdleMs = IDLE_CLOSE_MS): string[] {
  const done = idle.filter((chat) => chat.finished || now - chat.lastActivity >= maxIdleMs);
  const rest = idle.filter((chat) => !done.includes(chat) && !chat.kept).sort((a, b) => b.lastActivity - a.lastActivity);
  return [...done, ...rest.slice(Math.max(0, keep))].map((chat) => chat.id);
}
