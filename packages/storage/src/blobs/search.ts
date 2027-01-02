// Chat message search over `items_fts` (project.db 004). This module owns every write to the index and every query of
// it: a message is indexed when its payload is finalised (never on a streaming tick), whether the payload is kept
// inline or in blobs/, and the triggers of 004 drop it when the item is deleted or hidden.
import type { SqlConnection } from '../migrations/runner';
import type { BlobStore } from './store';

/** The item kinds whose `.text` is a chat message the owner can search. */
const SEARCHABLE_KINDS: ReadonlySet<string> = new Set(['user_message', 'assistant_message', 'agent_message_chunk']);
const SEARCHABLE_SQL = [...SEARCHABLE_KINDS].map((kind) => `'${kind}'`).join(', ');

const UNINDEX = 'DELETE FROM items_fts WHERE rowid = ?';
const INDEX = 'INSERT INTO items_fts (rowid, session_id, body) VALUES (?, ?, ?)';

/** Inline messages not yet indexed (a migrated store's, written by SQL rather than through `ItemPayloads`). */
const INDEX_INLINE = `INSERT INTO items_fts (rowid, session_id, body)
  SELECT i.id, i.session_id, json_extract(i.payload_json, '$.text') FROM items AS i
  WHERE i.hidden = 0 AND i.kind IN (${SEARCHABLE_SQL}) AND i.payload_json IS NOT NULL AND json_valid(i.payload_json)
    AND typeof(json_extract(i.payload_json, '$.text')) = 'text' AND trim(json_extract(i.payload_json, '$.text')) <> ''
    AND NOT EXISTS (SELECT 1 FROM items_fts AS f WHERE f.rowid = i.id)`;

const BLOBS_BACKFILLED = 'SELECT fts_blobs_backfilled AS done FROM project_settings WHERE id = 1';
const MARK_BLOBS_BACKFILLED = 'UPDATE project_settings SET fts_blobs_backfilled = 1 WHERE id = 1';
const UNINDEXED_BLOBS = `SELECT i.id, i.session_id AS sessionId, i.kind, i.hidden, b.hash FROM item_blobs AS b JOIN items AS i ON i.id = b.item_id
  WHERE i.hidden = 0 AND i.kind IN (${SEARCHABLE_SQL}) AND NOT EXISTS (SELECT 1 FROM items_fts AS f WHERE f.rowid = i.id)`;

/** Chat `?2`'s messages still queued (through `turns_active`): not sent yet, so no part of the conversation to search. */
const QUEUED_ITEMS = "SELECT i.id FROM turns AS t JOIN items AS i ON i.turn_id = t.id WHERE t.session_id = ?2 AND t.state = 'queued'";

/** The index holds only visible messages and the MATCH names the chat, so counting reads `items` only for the chat's few queued ones. */
const COUNT_MATCHES = `SELECT count(*) AS total FROM items_fts WHERE items_fts MATCH ?1 AND +items_fts.rowid NOT IN (${QUEUED_ITEMS})`;
/**
 * The page is chosen first, walking the chat's (session_id, ordinal) index newest first and stopping at `limit`
 * matches, so a word nearly every message holds (each search's first keystroke) never reads or sorts every match.
 * Only the page's rows then get a snippet, which re-tokenises the body; the `+` keeps their rowids out of the FTS5
 * lookup, so the MATCH runs once rather than once per page row.
 */
const PAGE_MATCHES = `SELECT i.id AS itemId, i.ordinal AS ordinal, i.turn_id AS turnId, i.kind AS kind, i.created_at AS at,
  snippet(items_fts, 1, '', '', '…', 14) AS snippet FROM items_fts JOIN items AS i ON i.id = items_fts.rowid
  WHERE items_fts MATCH ?1 AND +items_fts.rowid IN (
    SELECT p.id FROM items AS p WHERE p.session_id = ?2 AND p.id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?1)
      AND p.id NOT IN (${QUEUED_ITEMS}) AND p.ordinal < ?4
    ORDER BY p.ordinal DESC LIMIT ?3)
  ORDER BY i.ordinal DESC`;

/** The item a payload belongs to, as far as the index needs it. */
export interface SearchableItem {
  readonly id: number;
  readonly sessionId: string;
  readonly kind: string;
  readonly hidden: number;
}

/** One message that matched, newest first, with the matched words in a short `snippet`. */
interface ChatSearchMatch {
  readonly itemId: number;
  readonly ordinal: number;
  readonly turnId: number | null;
  readonly kind: string;
  readonly at: number;
  readonly snippet: string;
}

/** The newest matches (up to the limit asked for, older than `before`), and how many there are in all. */
interface ChatSearchResult {
  readonly matches: readonly ChatSearchMatch[];
  readonly total: number;
}

/**
 * Makes the index hold `item`'s message as `payloadJson` (already in memory) has it: indexed when the item is a visible
 * searchable message with text, removed otherwise. Run it inside the transaction that wrote the payload.
 */
export function upsertItemSearch(conn: SqlConnection, item: SearchableItem, payloadJson: string | null): void {
  if (!SEARCHABLE_KINDS.has(item.kind)) return; // a kind never changes, so such an item was never indexed
  conn.prepare(UNINDEX).run(item.id);
  const body = item.hidden === 0 ? messageText(payloadJson) : null;
  if (body !== null) conn.prepare(INDEX).run(item.id, item.sessionId, body);
}

/** The non-blank `.text` of a payload, or null when it has none (or is not a JSON object, as some v2 payloads are not). */
function messageText(payloadJson: string | null): string | null {
  if (payloadJson === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    return null; // not JSON: no message text to index
  }
  const text = typeof payload === 'object' && payload !== null ? (payload as { text?: unknown }).text : undefined;
  return typeof text === 'string' && text.trim() !== '' ? text : null;
}

/** Indexes every inline message the index lacks: for a store whose items were written by SQL, as the v2 migrator's are. */
export function indexInlineMessages(conn: SqlConnection): void {
  conn.prepare(INDEX_INLINE).run();
}

/** Records that every blob-held message is indexed, so `backfillBlobSearch` has nothing left to do. */
export function markBlobSearchIndexed(conn: SqlConnection): void {
  conn.prepare(MARK_BLOBS_BACKFILLED).run();
}

/**
 * Once per project: indexes the blob-held messages a store upgraded to 004 holds (the migration itself can only read
 * inline payloads), reading each blob once, then records it is done. Afterwards it costs one lookup by primary key.
 */
export function backfillBlobSearch(conn: SqlConnection, blobs: BlobStore): void {
  if ((conn.prepare(BLOBS_BACKFILLED).get() as { done: number }).done === 1) return;
  conn.transaction(() => {
    const unindexed = conn.prepare(UNINDEXED_BLOBS).all() as unknown as (SearchableItem & { hash: string })[];
    for (const item of unindexed) upsertItemSearch(conn, item, blobs.read(item.hash));
    markBlobSearchIndexed(conn);
  });
}

/**
 * The FTS5 query for the words of `rawQuery` within chat `sessionId`: every word must appear, each as a prefix, and
 * nothing the owner typed is read as query syntax. Null when the query has no words.
 */
function buildFtsMatch(sessionId: string, rawQuery: string): string | null {
  // unicode61 treats `_` as a separator: a word of underscores alone has no tokens, and would match every message.
  const tokens = (rawQuery.match(/[\p{L}\p{N}_]+/gu) ?? []).filter((token) => /[\p{L}\p{N}]/u.test(token));
  if (tokens.length === 0) return null;
  return `session_id : ${quoted(sessionId)} AND body : (${tokens.map((token) => `${quoted(token)}*`).join(' ')})`;
}

const quoted = (text: string): string => `"${text.replaceAll('"', '""')}"`;

/** Chat `sessionId`'s visible messages matching `rawQuery`: two indexed queries however long the chat, none for no words. */
export function searchChatItems(conn: SqlConnection, sessionId: string, rawQuery: string, limit: number, before = Number.MAX_SAFE_INTEGER): ChatSearchResult {
  const match = buildFtsMatch(sessionId, rawQuery);
  if (match === null) return { matches: [], total: 0 };
  const { total } = conn.prepare(COUNT_MATCHES).get(match, sessionId) as { total: number };
  if (total === 0) return { matches: [], total };
  const matches = conn.prepare(PAGE_MATCHES).all(match, sessionId, limit, before) as unknown as ChatSearchMatch[];
  return { matches, total };
}
