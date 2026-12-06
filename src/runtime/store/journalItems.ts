import type { Item, ItemKind } from '../../shared/contracts/journal';
import { ok, refuse, type Outcome } from './StoreCore';
import { FIRST_LINE_CHARS } from './migrations';
import { isSameOutput, joinPayload, splitPayload } from './Blobs';
import type { JournalStoreHost } from './journalTypes';

export const ITEM_COLUMNS = `session_id AS sessionId, item_id AS itemId, turn_id AS turnId, ordinal, revision, kind,
  payload_json AS payloadJson, hidden, created_at AS createdAt, updated_at AS updatedAt`;

export type ItemRow = Omit<Item, 'payload' | 'hidden'> & { payloadJson: string; hidden: number };

export function toItem(row: ItemRow): Item {
  const { payloadJson, hidden, ...rest } = row;
  return { ...rest, payload: JSON.parse(payloadJson) as Record<string, unknown>, hidden: hidden !== 0 };
}

/** A payload as its row keeps it: what is big written to its file first (durably), a reference left in its place. */
export function stored(host: JournalStoreHost, kind: ItemKind, payload: Record<string, unknown>): string {
  if (host.blobs) {
    const split = splitPayload(kind, payload);
    if (split.payload !== payload) {
      host.blobs.writeSync(split.pieces);
      return JSON.stringify(split.payload);
    }
  }
  return JSON.stringify(payload);
}

/**
 * The one way a reader gets an item whole: each moved piece (a picture, a long tool output) read back from its file,
 * and a step's own output made again. For what shows or sends that piece: one item asked for (a step the owner
 * unfolds), a message sent again to its agent, and the chat's transcript, which reads its pictures but no step
 * (`steps: false`: a step is sent as its row keeps it, with the start of each long text, and read whole when it
 * is unfolded). A list, the Dashboard and the plan read rows as they are, and never a file.
 */
export function full(host: JournalStoreHost, item: Item, read: { steps?: boolean } = {}): Item {
  if (read.steps === false && item.kind === 'tool_call') {
    return item;
  }
  const payload = joinPayload(item.payload, host.blobs, (hash) => host.core.log.warn('store.blob_missing', { sessionId: item.sessionId, itemId: item.itemId, hash }));
  return payload === item.payload ? item : { ...item, payload };
}

/**
 * Writes an item by its id: the first write creates the row at the end of the session's
 * transcript; every later write with the same id updates that one row and raises its revision.
 * A runner that re-sends or updates a tool call therefore never produces a second row.
 *
 * `mode: 'merge'` lays the given payload's top-level keys over the stored payload; the default
 * replaces it. The kind and position of an item never change.
 */
export function upsertItem(
  host: JournalStoreHost,
  input: {
    sessionId: string;
    itemId?: string;
    turnId?: string | null;
    kind: ItemKind;
    payload: Record<string, unknown>;
    hidden?: boolean;
    mode?: 'replace' | 'merge';
  },
): Outcome<Item> {
  return host.core.transaction(() => {
    if (!host.getSession(input.sessionId)) {
      return refuse('not_found', `sessions ${input.sessionId} does not exist`);
    }
    const now = host.core.clock.now();
    const itemId = input.itemId ?? host.core.ids.next();
    const existing = host.getItem(input.sessionId, itemId);
    // (a permission Relay settled by itself is written already answered: said on the notice, so the views that never
    // show one are not made again for it. A question that was open and is now answered, even by Relay, is not one)
    const merged = input.mode === 'merge' && existing ? { ...existing.payload, ...input.payload } : input.payload;
    const settled = input.kind === 'question' && merged.automatic === true && merged.state === 'answered' && existing?.payload.state !== 'open' ? { settled: 'auto' as const } : {};
    if (!existing) {
      const next = host.core.get<{ n: number }>('SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM items WHERE session_id = ?', input.sessionId) as { n: number };
      host.core.run(
        `INSERT INTO items (session_id, item_id, turn_id, ordinal, revision, kind, payload_json, hidden, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        input.sessionId,
        itemId,
        input.turnId ?? null,
        next.n,
        input.kind,
        stored(host, input.kind, input.payload),
        input.hidden ? 1 : 0,
        now,
        now,
      );
      // (what the chat was first asked is kept on the chat, once: `first_line`)
      if (input.kind === 'user_message' && typeof input.payload.text === 'string') {
        host.core.run('UPDATE sessions SET first_line = ?, first_at = ? WHERE id = ? AND first_at IS NULL', input.payload.text.trim().slice(0, FIRST_LINE_CHARS), now, input.sessionId);
      }
      host.core.emit({ table: 'items', op: 'insert', id: itemId, sessionId: input.sessionId, kind: input.kind, ...settled });
      return ok(host.getItem(input.sessionId, itemId) as Item);
    }
    if (existing.kind !== input.kind) {
      host.core.log.warn('store.item_kind_change_refused', { sessionId: input.sessionId, itemId, from: existing.kind, to: input.kind });
      return refuse('conflict', `item ${itemId} is a ${existing.kind}; it cannot become a ${input.kind}`);
    }
    // (a step's own output kept once is made from what the chat shows: when only that changes, its own output is made first, as it was)
    const base = input.mode === 'merge' && isSameOutput(existing.payload.rawOutput) && 'content' in input.payload && !('rawOutput' in input.payload) ? full(host, existing).payload : existing.payload;
    const payload = input.mode === 'merge' ? { ...base, ...input.payload } : input.payload;
    host.core.run(
      `UPDATE items SET payload_json = ?, hidden = ?, revision = revision + 1, updated_at = ? WHERE session_id = ? AND item_id = ?`,
      stored(host, input.kind, payload),
      (input.hidden ?? existing.hidden) ? 1 : 0,
      now,
      input.sessionId,
      itemId,
    );
    host.core.emit({ table: 'items', op: 'update', id: itemId, sessionId: input.sessionId, kind: input.kind, ...settled });
    return ok(host.getItem(input.sessionId, itemId) as Item);
  });
}

/**
 * A streamed write: the text of a message or a thought as it grows, many times a reply. One UPDATE, with nothing
 * read first and nothing read back. An item that is not there yet (or is of another kind) goes through `upsertItem`,
 * which makes the row in its place in the transcript, or refuses.
 */
export function streamItem(host: JournalStoreHost, input: { sessionId: string; itemId: string; turnId?: string | null; kind: ItemKind; payload: Record<string, unknown>; /** Only for an item made here: one already written keeps how it is. */ hidden?: boolean }): void {
  const changed = host.core.run(
    'UPDATE items SET payload_json = ?, revision = revision + 1, updated_at = ? WHERE session_id = ? AND item_id = ? AND kind = ?',
    stored(host, input.kind, input.payload),
    host.core.clock.now(),
    input.sessionId,
    input.itemId,
    input.kind,
  );
  if (changed.changes === 0) {
    upsertItem(host, input);
    return;
  }
  host.core.emit({ table: 'items', op: 'update', id: input.itemId, sessionId: input.sessionId, kind: input.kind });
}

/** The rule `lastShown` gives, as SQL over `items` (`hidden`, `kind`, `payload_json`): an item the owner can see. */
const SHOWN = `hidden = 0 AND kind IN ('user_message', 'assistant_message', 'reasoning', 'tool_call', 'edits', 'question')
  AND NOT (kind = 'question' AND json_extract(payload_json, '$.automatic') = 1)`;

/**
 * When the newest thing in a chat that the owner can see was written; null for a chat with nothing to show. The one
 * rule for "can be seen": a message, a reply, a step, changed files or a question that was asked. Never a notice
 * (drawn only inside a reply, and a chat that holds nothing else is a blank page), never a hidden item, never a
 * permission Relay settled by itself.
 */
export function lastShown(host: JournalStoreHost, sessionId: string): number | null {
  return host.core.get<{ at: number }>(`SELECT updated_at AS at FROM items WHERE session_id = ? AND ${SHOWN} ORDER BY ordinal DESC LIMIT 1`, sessionId)?.at ?? null;
}

/**
 * Of these chats, each that is not Relay's own and has something to show (`lastShown`), with its agent and whether it
 * is in the middle of a reply: one query however many there are (the chat to show for each slice, `workChats`).
 */
export function shownChats(host: JournalStoreHost, sessionIds: readonly string[]): Map<string, { agent: string; shown: number; replying: boolean }> {
  const rows = host.core.all<{ id: string; agent: string; shown: number | null; replying: number }>(
    `SELECT s.id, s.agent_name AS agent,
         (SELECT updated_at FROM items WHERE session_id = s.id AND ${SHOWN} ORDER BY ordinal DESC LIMIT 1) AS shown,
         EXISTS (SELECT 1 FROM turns WHERE session_id = s.id AND state = 'running') AS replying
       FROM sessions s WHERE s.id IN (SELECT value FROM json_each(?)) AND s.internal = 0`,
    JSON.stringify(sessionIds),
  );
  return new Map(rows.flatMap((row) => (row.shown === null ? [] : [[row.id, { agent: row.agent, shown: row.shown, replying: row.replying === 1 }] as const])));
}

/** The sessions that hold at least one item the owner can see, in one query (replaces per-session `lastShown`). */
export function shownSessionIds(host: JournalStoreHost): Set<string> {
  return new Set(
    host.core
      .all<{ sessionId: string }>(
        `SELECT DISTINCT session_id AS sessionId FROM items WHERE ${SHOWN}`,
      )
      .map((row) => row.sessionId),
  );
}

/** Of these chats, those with a question open, in one read by the index: the lists of chats look at a chat marked done only when it asks. */
export function asking(host: JournalStoreHost, sessionIds: readonly string[]): Set<string> {
  if (!sessionIds.length) {
    return new Set();
  }
  return new Set(
    host.core
      .all<{ sessionId: string }>(`SELECT session_id AS sessionId FROM items WHERE session_id IN (${sessionIds.map(() => '?').join(', ')}) AND kind = 'question' AND json_extract(payload_json, '$.state') = 'open'`, ...sessionIds)
      .map((row) => row.sessionId),
  );
}
