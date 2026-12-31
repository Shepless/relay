import type { BlobStore, SqlConnection } from '@relay-v3/storage';

const INLINE_BYTES = 2 * 1024;
const BATCH_SIZE = 32;

/** Keep the only copy inline until BlobStore.stage has verified the entire batch on disk. */
export function drainStandardsBackups(conn: SqlConnection, blobs: BlobStore): void {
  // Byte reads preserve embedded zeros. Separate seeks keep the two exact keys
  // and the architecture prefix on the primary key index.
  const pending = conn.prepare(`SELECT key, CAST(value AS BLOB) AS bytes FROM standing_consents
    WHERE key IN ('archive:house_rules', 'archive:setup:rules') AND key > ?
      AND blob_hash IS NULL AND octet_length(value) > ?
    UNION ALL SELECT key, CAST(value AS BLOB) FROM standing_consents
    WHERE key > ? AND key < 'archive:architecture;' AND blob_hash IS NULL AND octet_length(value) > ?
    ORDER BY key LIMIT ?`);
  const replace = conn.prepare("UPDATE standing_consents SET value = '', blob_hash = ? WHERE key = ? AND blob_hash IS NULL");
  let after = 'archive:architecture:';
  for (;;) {
    const rows = pending.all(after, INLINE_BYTES, after, INLINE_BYTES, BATCH_SIZE) as { key: string; bytes: Uint8Array }[];
    if (!rows.length) return;
    const staged: { key: string; blob: ReturnType<BlobStore['stage']> }[] = [];
    try {
      for (const { key, bytes } of rows) {
        const value = Buffer.from(bytes).toString('utf8');
        if (!Buffer.from(value).equals(bytes)) throw new Error('Invalid archive encoding');
        staged.push({ key, blob: blobs.stage(value) });
      }
      conn.transaction(() => {
        for (const { key, blob } of staged) {
          if (!replace.run(blob.hash, key).changes) throw new Error('Archive changed during backup');
          conn.changed('standing_consents', key);
        }
      });
    } finally {
      for (const { blob } of staged) blob.release();
    }
    if (rows.length < BATCH_SIZE) return;
    after = rows.at(-1)!.key;
  }
}
