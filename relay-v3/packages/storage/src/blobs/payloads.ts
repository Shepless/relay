import type { SqlConnection } from '../migrations/runner';
import type { BlobStore } from './store';

const INLINE_LIMIT = 'SELECT inline_payload_max_bytes AS limitBytes FROM project_settings WHERE id = 1';
const SET_INLINE = 'UPDATE items SET payload_json = ?, updated_at = ? WHERE id = ?';
const DROP_REFERENCE = 'DELETE FROM item_blobs WHERE item_id = ?';
const SET_REFERENCE = `INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)
  ON CONFLICT (item_id) DO UPDATE SET hash = excluded.hash, size_bytes = excluded.size_bytes`;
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
   * Sets the payload of item `itemId` in one transaction, announcing the item. A blob is written before the
   * transaction; if the transaction fails it stays unreferenced until the next orphan sweep removes it.
   */
  write(itemId: number, payloadJson: string): void {
    const { limitBytes } = this.conn.prepare(INLINE_LIMIT).get() as { limitBytes: number };
    const blob = Buffer.byteLength(payloadJson, 'utf8') > limitBytes ? this.blobs.put(payloadJson) : null;
    this.conn.transaction(() => {
      const updated = this.conn.prepare(SET_INLINE).run(blob ? null : payloadJson, this.now(), itemId);
      if (Number(updated.changes) === 0) throw new Error(`No such item: ${itemId}`);
      if (blob) this.conn.prepare(SET_REFERENCE).run(itemId, blob.hash, blob.sizeBytes);
      else this.conn.prepare(DROP_REFERENCE).run(itemId);
      this.conn.changed('items', itemId);
    });
  }

  /** The payload of item `itemId`, from wherever it is kept; null when it has none or the item is gone. */
  read(itemId: number): string | null {
    const row = this.conn.prepare(READ).get(itemId) as { inline: string | null; hash: string | null } | undefined;
    if (!row) return null;
    return row.hash === null ? row.inline : this.blobs.read(row.hash);
  }
}
