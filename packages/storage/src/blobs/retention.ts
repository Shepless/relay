import type { SqlConnection } from '../migrations/runner';
import type { BlobStore } from './store';
import { sweepOrphanBlobs } from './sweep';

const DAY_MS = 86_400_000;
/** The most sessions one pass prunes, so no transaction holds the database for long. */
const SESSION_BATCH = 50;

/**
 * Worker sessions (never the primary Lead chat) of runs that ended at least `worker_retention_days` before `?` and
 * still hold raw items. `held` walks the distinct `items.session_id` values by a loose index scan (one index seek per
 * session that still has items), so the cost follows the unpruned sessions, never every run there has ever been;
 * each reaches its session, dispatch and run by primary key. A run still going (`ended_at IS NULL`) never matches.
 */
const AGED_SESSIONS = `WITH RECURSIVE held(session_id) AS (
    SELECT min(session_id) FROM items
    UNION ALL
    SELECT (SELECT min(session_id) FROM items WHERE session_id > h.session_id) FROM held AS h WHERE h.session_id IS NOT NULL
  )
  SELECT s.id AS id FROM held AS h
  CROSS JOIN sessions AS s ON s.id = h.session_id
  CROSS JOIN step_dispatches AS d ON d.id = s.dispatch_id
  CROSS JOIN runs AS r ON r.id = d.run_id
  WHERE s.is_primary_lead = 0
    AND r.ended_at <= ? - (SELECT worker_retention_days FROM project_settings WHERE id = 1) * ${DAY_MS}
  LIMIT ${SESSION_BATCH}`;
const THEIR_BLOBS = `SELECT DISTINCT b.hash AS hash FROM json_each(?) AS a
  JOIN items AS i ON i.session_id = a.value
  JOIN item_blobs AS b ON b.item_id = i.id`;
const DELETE_ITEMS = 'DELETE FROM items WHERE session_id IN (SELECT a.value FROM json_each(?) AS a)';

/** What one pruning pass removed. */
interface Pruned {
  readonly sessions: number;
  readonly items: number;
  readonly blobs: number;
}

/**
 * Deletes the raw `items` of up to `SESSION_BATCH` worker sessions whose run ended longer ago than the project's
 * `worker_retention_days` (call again until it prunes none),
 * in one `BEGIN IMMEDIATE` transaction, announcing each pruned session; then deletes the blobs only those items used.
 * Lead chats, sessions, turns (with their token totals) and file changes are kept.
 */
export function pruneWorkerItems(conn: SqlConnection, blobs: BlobStore, now: number = Date.now()): Pruned {
  const { sessions, items, hashes } = conn.transaction(() => {
    const ids = (conn.prepare(AGED_SESSIONS).all(now) as { id: string }[]).map((row) => row.id);
    if (ids.length === 0) return { sessions: 0, items: 0, hashes: [] };
    const list = JSON.stringify(ids);
    const used = (conn.prepare(THEIR_BLOBS).all(list) as { hash: string }[]).map((row) => row.hash);
    const deleted = Number(conn.prepare(DELETE_ITEMS).run(list).changes);
    for (const id of ids) conn.changed('sessions', id);
    return { sessions: ids.length, items: deleted, hashes: used };
  });
  return { sessions, items, blobs: sweepOrphanBlobs(conn, blobs, hashes) };
}
