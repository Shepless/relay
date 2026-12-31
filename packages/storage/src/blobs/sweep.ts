import type { SqlConnection } from '../migrations/runner';
import type { BlobStore } from './store';

// Each candidate probes the referencing indexes. Keep the checkpoint expression identical to migration 037.
const UNREFERENCED = `SELECT c.value AS hash FROM json_each(?) AS c
  WHERE NOT EXISTS (SELECT 1 FROM item_blobs WHERE hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM domain_events WHERE blob_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM check_runs WHERE output_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM agent_mail WHERE body_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM standing_consents WHERE blob_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM step_dispatches WHERE handoff_blob_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM architecture_snapshots WHERE json_extract(snapshot_json, '$.review.completedPasses.replyHash') = c.value)
    AND NOT EXISTS (SELECT 1 FROM architecture_audit_slots WHERE blob_hash = c.value)`;

/** Deletes unreferenced, unpinned candidates in one pass. Without candidates, reconciles every blob on disk. */
export function sweepOrphanBlobs(conn: SqlConnection, blobs: BlobStore, candidates: readonly string[] = blobs.list()): number {
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return 0;
  const orphans = conn.prepare(UNREFERENCED).all(JSON.stringify(unique)) as { hash: string }[];
  return orphans.filter(({ hash }) => blobs.remove(hash)).length;
}
