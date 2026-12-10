// How the agents' read tools page what they return: a `limit` clamped to a ceiling, and a `before` cursor the caller
// takes from the page it read last. One rule for every tool, so no answer outgrows an agent's context window.
import type { ChatReads } from '../views/chat-reads';
import type { Args } from './pipeline-tools';

/** How many items a page holds when the caller names no `limit`, and at most how many it ever holds. */
const PAGE = 50;
const PAGE_MAX = 200;

/** A whole number of at least 1 under `key`, or `fallback` when it is not given. */
export function wholeOf(args: Args, key: string, fallback: number | undefined): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`${key} must be a whole number of at least 1`);
  return value;
}

/** `limit` as asked (`PAGE` when not), never above `PAGE_MAX`: a larger one is clamped, not refused. */
export const limitOf = (args: Args): number => Math.min(wholeOf(args, 'limit', PAGE) ?? PAGE, PAGE_MAX);

/** A page of session `sessionId`'s transcript before `before` (the newest without it), and the cursor to the page before it. */
export function transcriptPage(reads: Pick<ChatReads, 'transcript'>, sessionId: string, args: Args) {
  // `before` past every ordinal reads the newest page exactly, never more than `limit` items
  const page = reads.transcript(sessionId, wholeOf(args, 'before', undefined) ?? Number.MAX_SAFE_INTEGER, limitOf(args));
  return { items: page.items ?? [], more: page.more ? { before: page.oldestOrdinal ?? null } : null };
}
