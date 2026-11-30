import { WARM_CHATS } from '../runtime/sessions/idle';

/** An idle chat an engine keeps open, as it tells the main process. */
export interface WarmChat {
  id: string;
  /** When it last started or finished a reply. */
  lastActivity: number;
}

/**
 * One limit on warm chats for the whole app (docs/plans/performance.md, "Owner's morning"): each engine closes what it
 * closes by itself (helpers whose job is over, chats idle too long) and tells the main process which idle chats it
 * keeps open; of all of them, the `keep` most recently used stay open, and each engine is told which of its own to
 * close. Before, the five were per engine, so five open projects kept twenty-five AI tools warm.
 */
export function warmToClose(byEngine: ReadonlyMap<string, readonly WarmChat[]>, keep = WARM_CHATS): Map<string, string[]> {
  const all = [...byEngine].flatMap(([engine, chats]) => chats.map((chat) => ({ engine, ...chat }))).sort((a, b) => b.lastActivity - a.lastActivity);
  const out = new Map<string, string[]>();
  for (const chat of all.slice(Math.max(0, keep))) {
    out.set(chat.engine, [...(out.get(chat.engine) ?? []), chat.id]);
  }
  return out;
}
