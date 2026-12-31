import type { BlobStore, SqlConnection } from '@relay-v3/storage';

const INLINE_BYTES = 2 * 1024;

/** Migration 066 leaves the only copy inline until the engine can verify a durable blob. */
export function drainStandardsBackups(conn: SqlConnection, blobs: BlobStore): void {
  // Read bytes so embedded NULs in the original prose survive SQLite's text conversion.
  const pending = conn.prepare(`SELECT key, CAST(value AS BLOB) AS bytes FROM standing_consents
    WHERE key IN ('archive:house_rules', 'archive:setup:rules') AND blob_hash IS NULL
      AND octet_length(value) > ?`).all(INLINE_BYTES) as { key: string; bytes: Uint8Array }[];
  if (!pending.length) return;

  const replace = conn.prepare("UPDATE standing_consents SET value = '', blob_hash = ? WHERE key = ?");
  for (const { key, bytes } of pending) {
    const staged = blobs.stage(Buffer.from(bytes).toString('utf8'));
    try {
      conn.transaction(() => {
        replace.run(staged.hash, key);
        conn.changed('standing_consents', key);
      });
    } finally {
      staged.release();
    }
  }
}
