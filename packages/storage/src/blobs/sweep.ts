import type { SqlConnection } from '../migrations/runner';
import type { BlobStore } from './store';

/**
 * Of the candidate hashes, those nothing references. Each candidate is one probe of the `item_blobs_hash` and
 * `architecture_audit_slots_hash` indexes and one each of the partial `check_runs_output_hash`, `agent_mail_body_hash`,
 * `standing_consents_blob_hash`, `step_dispatches_handoff_hash` and `architecture_checkpoint_hash` indexes; `items` is never read. The last is an
 * expression index, used only while the `json_extract` here matches migration 037's exactly.
 */
const UNREFERENCED = `SELECT c.value AS hash FROM json_each(?) AS c
  WHERE NOT EXISTS (SELECT 1 FROM item_blobs WHERE hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM check_runs WHERE output_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM agent_mail WHERE body_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM standing_consents WHERE blob_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM step_dispatches WHERE handoff_blob_hash = c.value)
    AND NOT EXISTS (SELECT 1 FROM architecture_snapshots WHERE json_extract(snapshot_json, '$.review.completedPasses.replyHash') = c.value)
    AND NOT EXISTS (SELECT 1 FROM architecture_audit_slots WHERE blob_hash = c.value)`;

/**
 * Deletes the blobs among `candidates` that no `item_blobs` row, check output, mail body, kept record, dispatch handoff, architecture checkpoint or audit slot references (and no staging pins), in one query, and returns
 * how many it deleted. Without candidates it reconciles every blob on disk.
 */
export function sweepOrphanBlobs(conn: SqlConnection, blobs: BlobStore, candidates: readonly string[] = blobs.list()): number {
  const unique = [...new Set(candidates)];
  if (unique.length === 0) return 0;
  const orphans = conn.prepare(UNREFERENCED).all(JSON.stringify(unique)) as { hash: string }[];
  return orphans.filter(({ hash }) => blobs.remove(hash)).length;
}
