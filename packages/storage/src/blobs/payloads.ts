import { DomainEventsStore } from '../project/domain-events';
import type { SqlConnection } from '../migrations/runner';
import { upsertItemSearch, type SearchableItem } from './search';
import type { BlobStore } from './store';
import { sweepOrphanBlobs } from './sweep';

type StoredItem = SearchableItem & { itemKey: string; revision: number };

const INLINE_LIMIT = 'SELECT inline_payload_max_bytes AS limitBytes FROM project_settings WHERE id = 1';
/** Every write of a card advances its revision, so two of its versions written in one millisecond are still told apart. */
const SET_INLINE = `UPDATE items SET payload_json = ?, updated_at = ?, revision = revision + (kind = 'question') WHERE id = ?
  RETURNING id, session_id AS sessionId, kind, hidden, item_key AS itemKey, revision`;
const DROP_REFERENCE = 'DELETE FROM item_blobs WHERE item_id = ?';
const SET_REFERENCE = `INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)
  ON CONFLICT (item_id) DO UPDATE SET hash = excluded.hash, size_bytes = excluded.size_bytes`;
const DROP_CARD_STATE = "DELETE FROM inbox_state WHERE kind IN ('question', 'approval') AND entity_id = ?";
const REFERENCED = 'SELECT hash FROM item_blobs WHERE item_id = ?';
const SET_SUMMARY = 'UPDATE items SET payload_json = ? WHERE id = ?';
const SUMMARIES_BACKFILLED = 'SELECT tool_call_summaries_backfilled AS done FROM project_settings WHERE id = 1';
const MARK_SUMMARIES_BACKFILLED = 'UPDATE project_settings SET tool_call_summaries_backfilled = 1 WHERE id = 1';
const UNSUMMARIZED = `SELECT b.item_id AS id, b.hash AS hash FROM item_blobs AS b JOIN items AS i ON i.id = b.item_id
  WHERE i.kind = 'tool_call' AND i.payload_json IS NULL`;
// Every blob-held question not yet summarised sits in \`items_open_questions\` (a NULL payload reads as open), so this
// seeks only the open cards and those stragglers, never the chat history. CROSS JOIN keeps \`items\` the outer table.
const UNSUMMARIZED_QUESTIONS = `SELECT b.item_id AS id, b.hash AS hash FROM items AS i INDEXED BY items_open_questions
  CROSS JOIN item_blobs AS b ON b.item_id = i.id WHERE i.kind = 'question' AND i.payload_json IS NULL`;
const READ = `SELECT i.payload_json AS inline, b.hash AS hash
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id WHERE i.id = ?`;

/**
 * What a write of a question or approval card is announced under, beside `items`: a reader that shows only cards listens
 * to this, so streamed chat text, which writes `items` many times a second, never wakes it. It names no table.
 */
export const QUESTION_CARDS = 'question_cards';

/**
 * An item's payload, kept inline in `items.payload_json` up to the project's `inline_payload_max_bytes` and otherwise
 * as a blob named by the item's `item_blobs` row, so large payloads never bloat `items`.
 */
export class ItemPayloads {
  constructor(
    private readonly conn: SqlConnection,
    private readonly blobs: BlobStore,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Sets the payload of item `itemId` in one transaction, announcing the item. A `streaming` payload (one still being
   * revised) stays inline whatever its size, so it goes to `blobs/` once, on its last write. A blob is written before
   * the transaction; if the transaction fails it stays unreferenced until the next orphan sweep removes it. The blob
   * the item named before, when it named another, is swept once the transaction is in, so a revision leaves no orphan.
   * An externalized `tool_call` keeps its `toolCallSummary` inline, so a chat page draws it without reading the blob,
   * and an externalized `question` its `questionSummary`, so open cards are told from settled ones without reading it.
   * The chat search index is brought up to date in the same transaction unless `indexSearch` is false, which it is by
   * default for a `streaming` write, so a message being streamed is indexed once, when it is final.
   */
  write(itemId: number, payloadJson: string, options: { readonly streaming?: boolean; readonly indexSearch?: boolean } = {}): void {
    const { streaming = false, indexSearch = !streaming } = options;
    const blob = !streaming && Buffer.byteLength(payloadJson, 'utf8') > this.inlineLimit() ? this.blobs.put(payloadJson) : null;
    const replaced = this.conn.transaction(() => this.store(itemId, payloadJson, blob, indexSearch));
    if (replaced !== null) sweepOrphanBlobs(this.conn, this.blobs, [replaced]);
  }

  /**
   * `write` of a final payload as part of the caller's transaction, so it commits or rolls back with the rest of it.
   * Answers the hash of the blob the item no longer names, for the caller to sweep once it has committed.
   */
  writeWithin(itemId: number, payloadJson: string): string | null {
    const blob = Buffer.byteLength(payloadJson, 'utf8') > this.inlineLimit() ? this.blobs.put(payloadJson) : null;
    return this.store(itemId, payloadJson, blob, true);
  }

  private store(itemId: number, payloadJson: string, blob: ReturnType<BlobStore['put']> | null, indexSearch: boolean): string | null {
    const before = (this.conn.prepare(REFERENCED).get(itemId) as { hash: string } | undefined)?.hash ?? null;
    const at = this.now();
    const item = this.conn.prepare(SET_INLINE).get(blob ? null : payloadJson, at, itemId) as StoredItem | undefined;
    if (!item) throw new Error(`No such item: ${itemId}`);
    if (blob) {
      this.conn.prepare(SET_REFERENCE).run(itemId, blob.hash, blob.sizeBytes);
      const summarise = SUMMARIES.get(item.kind);
      if (summarise) this.conn.prepare(SET_SUMMARY).run(summarise(payloadJson), itemId);
    } else if (before !== null) this.conn.prepare(DROP_REFERENCE).run(itemId);
    if (indexSearch) upsertItemSearch(this.conn, item, payloadJson);
    this.recordOpenCard(item, payloadJson, at);
    this.forgetCardState(itemId, item.kind);
    this.announce(itemId, item.kind);
    return before !== null && before !== blob?.hash ? before : null;
  }

  private recordOpenCard(item: StoredItem, payloadJson: string, at: number): void {
    if (item.kind !== 'question' || item.hidden) return;
    const card = parseObject(payloadJson);
    if ((card['state'] ?? 'open') !== 'open') return;
    new DomainEventsStore(this.conn, this.blobs).record({
      kind: card['questionKind'] === 'approval' ? 'lead.approval_open' : 'lead.question_open',
      subject: item.sessionId, occurrence: `${item.itemKey}:${item.revision}`, occurredAt: at,
      schemaVersion: 1, payload: { itemId: item.id, revision: item.revision },
    }, []);
  }

  /** A card settled, reopened or otherwise rewritten is a new occurrence: what the owner snoozed or finished goes with the old one. */
  private forgetCardState(itemId: number, kind: string): void {
    if (kind !== 'question') return;
    if (Number(this.conn.prepare(DROP_CARD_STATE).run(String(itemId)).changes) > 0) this.conn.changed('inbox_state', String(itemId));
  }

  private announce(itemId: number, kind: string): void {
    this.conn.changed('items', itemId);
    if (kind === 'question') this.conn.changed(QUESTION_CARDS, itemId);
  }

  private inlineLimit(): number {
    return (this.conn.prepare(INLINE_LIMIT).get() as { limitBytes: number }).limitBytes;
  }

  /** The full payload of item `itemId`, from wherever it is kept; null when it has none or the item is gone. */
  read(itemId: number): string | null {
    const row = this.conn.prepare(READ).get(itemId) as { inline: string | null; hash: string | null } | undefined;
    if (!row) return null;
    return row.hash === null ? row.inline : this.blobs.read(row.hash);
  }
}

/** The most of a title, a binding's id or a tool call's output an inline summary keeps of each, in UTF-8 bytes. */
const PREVIEW_BYTES = 512;

type Payload = Readonly<Record<string, unknown>>;

/**
 * What a chat page needs of a tool call held in `blobs/`, as the JSON kept inline in `items.payload_json`: its id,
 * title, kind and state (under v2's or ACP's names), and the start of its output. A payload that is not a JSON object
 * summarises as `{}`, so it is never summarised again.
 */
export function toolCallSummary(payloadJson: string): string {
  const p = parseObject(payloadJson);
  const output = toolCallOutput(p);
  return JSON.stringify({
    callId: p['callId'] ?? p['toolCallId'], title: clipString(p['title']), toolKind: p['toolKind'] ?? p['kind'], state: p['state'] ?? p['status'],
    rawOutput: output === null ? undefined : clipUtf8(output, PREVIEW_BYTES),
  });
}

/**
 * What queries need of a question or approval card held in `blobs/`, as the JSON kept inline in `items.payload_json`:
 * its title, kind, state, the answer that settled it, the one target it is bound to, and, for an approval, whether it has
 * been claimed (`approval.settledAt`), which `unclaimed_approval` and the claim query test, and the hold, gate or release
 * it was put up for, which tells the Inbox whether it is about the target's wait now. A payload with no state stays
 * without one, so it still reads as open; one that is not a JSON object summarises as `{}`.
 */
function questionSummary(payloadJson: string): string {
  const p = parseObject(payloadJson);
  const approval = asObject(p['approval']);
  const binding = asObject(p['binding']);
  const hold = asObject(approval?.['hold']);
  const gate = asObject(approval?.['gate']);
  return JSON.stringify({
    title: clipString(p['title']), questionKind: p['questionKind'], state: p['state'], answeredBy: p['answeredBy'],
    binding: binding && { kind: binding['kind'], id: clipString(binding['id']) },
    approval: approval && {
      settledAt: approval['settledAt'], releaseId: clipString(approval['releaseId']),
      hold: hold && { code: hold['code'], since: hold['since'] },
      gate: gate && { gateStep: clipString(gate['gateStep']), revision: gate['revision'] },
    },
  });
}

/** The kinds whose externalized payload keeps a summary inline, and how each is summarised. */
const SUMMARIES: ReadonlyMap<string, (payloadJson: string) => string> = new Map([
  ['tool_call', toolCallSummary],
  ['question', questionSummary],
]);

/** Records that every blob-held tool call has its inline summary, so `backfillToolCallSummaries` has nothing left to do. */
export function markToolCallSummariesBackfilled(conn: SqlConnection): void {
  conn.prepare(MARK_SUMMARIES_BACKFILLED).run();
}

/**
 * Once per project: gives each blob-held `tool_call` of a store written before summaries were kept its inline summary,
 * reading each such blob once and keeping the item's `updated_at`, then records it is done. Afterwards it costs one
 * lookup by primary key.
 */
export function backfillToolCallSummaries(conn: SqlConnection, blobs: BlobStore): void {
  if ((conn.prepare(SUMMARIES_BACKFILLED).get() as { done: number }).done === 1) return;
  conn.transaction(() => {
    const pending = conn.prepare(UNSUMMARIZED).all() as unknown as { id: number; hash: string }[];
    const set = conn.prepare(SET_SUMMARY);
    for (const { id, hash } of pending) set.run(toolCallSummary(blobs.read(hash)), id);
    markToolCallSummariesBackfilled(conn);
  });
}

/**
 * Gives each blob-held `question` item written before summaries were kept its inline summary, keeping its `updated_at`.
 * Needs no record of having run: a summarised card no longer matches, so afterwards it costs one indexed read.
 */
export function backfillQuestionSummaries(conn: SqlConnection, blobs: BlobStore): void {
  const pending = conn.prepare(UNSUMMARIZED_QUESTIONS).all() as unknown as { id: number; hash: string }[];
  if (pending.length === 0) return;
  conn.transaction(() => {
    const set = conn.prepare(SET_SUMMARY);
    for (const { id, hash } of pending) set.run(questionSummary(blobs.read(hash)), id);
  });
}

const asObject = (value: unknown): Payload | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Payload : undefined;

/** A string cut to `PREVIEW_BYTES`; any other value as it is. */
const clipString = (value: unknown): unknown => (typeof value === 'string' ? clipUtf8(value, PREVIEW_BYTES) : value);

function parseObject(json: string): Payload {
  try {
    return asObject(JSON.parse(json)) ?? {};
  } catch {
    return {}; // not JSON: nothing to summarise
  }
}

/**
 * What an ACP or v2 tool call returned: its `rawOutput` (a string, or an object's `output`), else the text of its
 * `content` blocks joined by newlines; null when it returned no text. The one rule for a summary and a full read alike.
 */
export function toolCallOutput(p: Payload): string | null {
  const raw = p['rawOutput'];
  const direct = typeof raw === 'object' && raw !== null ? (raw as Payload)['output'] : raw;
  if (typeof direct === 'string' && direct !== '') return direct;
  const blocks = Array.isArray(p['content']) ? p['content'] as unknown[] : [];
  const texts = blocks.flatMap((block) => {
    const inner = typeof block === 'object' && block !== null ? (block as Payload)['content'] : undefined;
    const said = typeof inner === 'object' && inner !== null ? (inner as Payload)['text'] : undefined;
    return typeof said === 'string' && said !== '' ? [said] : [];
  });
  return texts.length > 0 ? texts.join('\n') : null;
}

/** `text` cut to at most `maxBytes` of UTF-8, never inside a character. */
function clipUtf8(text: string, maxBytes: number): string {
  // A UTF-16 code unit is at least one UTF-8 byte, so no more than `maxBytes` of them can fit: encode only those.
  const head = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  const bytes = Buffer.from(head, 'utf8');
  if (bytes.length <= maxBytes) return head;
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1; // a continuation byte: back to its character's start
  return bytes.subarray(0, end).toString('utf8');
}
