import type { SqlConnection } from '../migrations/runner';
import { upsertItemSearch, type SearchableItem } from './search';
import type { BlobStore } from './store';
import { sweepOrphanBlobs } from './sweep';

const INLINE_LIMIT = 'SELECT inline_payload_max_bytes AS limitBytes FROM project_settings WHERE id = 1';
const SET_INLINE = 'UPDATE items SET payload_json = ?, updated_at = ? WHERE id = ? RETURNING id, session_id AS sessionId, kind, hidden';
const DROP_REFERENCE = 'DELETE FROM item_blobs WHERE item_id = ?';
const SET_REFERENCE = `INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)
  ON CONFLICT (item_id) DO UPDATE SET hash = excluded.hash, size_bytes = excluded.size_bytes`;
const REFERENCED = 'SELECT hash FROM item_blobs WHERE item_id = ?';
const READ = `SELECT i.payload_json AS inline, b.hash AS hash
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id WHERE i.id = ?`;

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
   * The chat search index is brought up to date in the same transaction unless `indexSearch` is false, which it is by
   * default for a `streaming` write, so a message being streamed is indexed once, when it is final.
   */
  write(itemId: number, payloadJson: string, options: { readonly streaming?: boolean; readonly indexSearch?: boolean } = {}): void {
    const { streaming = false, indexSearch = !streaming } = options;
    const blob = !streaming && Buffer.byteLength(payloadJson, 'utf8') > this.inlineLimit() ? this.blobs.put(payloadJson) : null;
    const replaced = this.conn.transaction(() => {
      const before = (this.conn.prepare(REFERENCED).get(itemId) as { hash: string } | undefined)?.hash ?? null;
      const item = this.conn.prepare(SET_INLINE).get(blob ? null : payloadJson, this.now(), itemId) as SearchableItem | undefined;
      if (!item) throw new Error(`No such item: ${itemId}`);
      if (blob) this.conn.prepare(SET_REFERENCE).run(itemId, blob.hash, blob.sizeBytes);
      else if (before !== null) this.conn.prepare(DROP_REFERENCE).run(itemId);
      if (indexSearch) upsertItemSearch(this.conn, item, payloadJson);
      this.conn.changed('items', itemId);
      return before !== null && before !== blob?.hash ? before : null;
    });
    if (replaced !== null) sweepOrphanBlobs(this.conn, this.blobs, [replaced]);
  }

  private inlineLimit(): number {
    return (this.conn.prepare(INLINE_LIMIT).get() as { limitBytes: number }).limitBytes;
  }

  /** The payload of item `itemId`, from wherever it is kept; null when it has none or the item is gone. */
  read(itemId: number): string | null {
    const row = this.conn.prepare(READ).get(itemId) as { inline: string | null; hash: string | null } | undefined;
    if (!row) return null;
    return row.hash === null ? row.inline : this.blobs.read(row.hash);
  }
}
