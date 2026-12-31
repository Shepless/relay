// Everything that reports to, or is owned by, a Lead chat, moved to its successor in the cutover's transaction: live
// work cards, builds, runs, landing and review watches, enabled reminders and unread mail. History stays where it was.
// A partial index is only used by a query that spells its predicate exactly.
import { QUESTION_CARDS, type SqlConnection } from '@relay-v3/storage';

export const LEAD_HISTORY = 'Lead history';

/** A chat's queued, running, held and unreleased completed slices (`owned_live_slices`). */
const LIVE_SLICE = "(state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL)";
const UNDECIDED = `slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
  AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' ELSE 0 END`;
/** Open runs, undecided A/B tests however they ended, and the run a held slice would resume, of chat `?1`. */
const OWNED_RUNS = `SELECT id FROM runs INDEXED BY owned_open_runs WHERE lead_session_id = ?1 AND ended_at IS NULL
  UNION SELECT id FROM runs INDEXED BY unsettled_trials WHERE lead_session_id = ?1 AND ${UNDECIDED}
  UNION SELECT r.id FROM slices AS s INDEXED BY owned_live_slices JOIN pipeline_runtime AS p ON p.slice_id = s.id
    JOIN runs AS r ON r.id = p.run_id
    WHERE s.queued_by_session_id = ?1 AND (s.state IN ('queued', 'active', 'completed') OR s.hold_code IS NOT NULL)
      AND s.hold_code IS NOT NULL AND r.lead_session_id = ?1`;
const WATCHED_REVIEWS = "SELECT work_key AS id FROM lead_watch WHERE session_id = ? AND kind = 'review'";
/** Work cards written since `?2`: a run that ended while the brief was made still shows its outcome to the successor. */
const CHANGED_CARDS = `SELECT item_key AS key FROM items INDEXED BY changed_cards WHERE session_id = ?1 AND kind = 'notice' AND updated_at >= ?2
  AND ((item_key >= 'playbook:' AND item_key < 'playbook;') OR (item_key >= 'abtest:' AND item_key < 'abtest;')
    OR (item_key >= 'architecture:' AND item_key < 'architecture;'))`;
/** Copies the cards `?3` of chat `?2` into chat `?1`, in their order, after what it already holds. */
const COPY_CARDS = `INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at)
  SELECT ?1, item_key, (SELECT coalesce(max(ordinal), 0) FROM items WHERE session_id = ?1) + row_number() OVER (ORDER BY ordinal),
    kind, payload_json, hidden, created_at, updated_at
  FROM items WHERE session_id = ?2 AND kind = 'notice' AND item_key IN (SELECT value FROM json_each(?3))
  RETURNING id`;
const COPY_CARD_BLOBS = `INSERT INTO item_blobs (item_id, hash, size_bytes)
  SELECT n.id, b.hash, b.size_bytes FROM items AS o JOIN item_blobs AS b ON b.item_id = o.id
    JOIN items AS n ON n.session_id = ?1 AND n.item_key = o.item_key
  WHERE o.session_id = ?2 AND o.item_key IN (SELECT value FROM json_each(?3))`;
// Keep the item and its turn intact. The blob and Inbox occurrence both follow the original id.
const MOVE_QUESTIONS = `WITH positions AS MATERIALIZED (
    SELECT value AS id, (SELECT coalesce(max(ordinal), 0) FROM items WHERE session_id = ?1) + key + 1 AS ordinal
    FROM json_each(?2))
  UPDATE items SET session_id = ?1, ordinal = positions.ordinal FROM positions
  WHERE items.id = positions.id AND items.session_id = ?3 RETURNING id`;
const MOVE_SLICES = `UPDATE slices SET queued_by_session_id = ?1 WHERE queued_by_session_id = ?2 AND ${LIVE_SLICE} RETURNING id`;
const MOVE_RUNS = 'UPDATE runs SET lead_session_id = ?1 WHERE id IN (SELECT value FROM json_each(?2)) RETURNING id';
const DUPLICATE_WATCHES = `DELETE FROM lead_watch AS old WHERE session_id = ?1 AND EXISTS (
  SELECT 1 FROM lead_watch AS dest WHERE dest.session_id = ?2 AND dest.kind = old.kind AND dest.work_key = old.work_key)`;
const MOVE_WATCHES = 'UPDATE lead_watch SET session_id = ?1 WHERE session_id = ?2';
const MOVE_REMINDERS = 'UPDATE chat_reminders SET session_id = ?1 WHERE session_id = ?2 AND enabled = 1 RETURNING id';
const MOVE_MAIL = `UPDATE agent_mail SET recipient_session_id = ?1, wake_turn_id = NULL
  WHERE recipient_session_id = ?2 AND read_at IS NULL`;
/** Whether anything that could still reach chat `?1` is left on it. */
const LEFT_BEHIND = `SELECT
  EXISTS (SELECT 1 FROM slices INDEXED BY owned_live_slices WHERE queued_by_session_id = ?1 AND ${LIVE_SLICE})
  OR EXISTS (SELECT 1 FROM runs INDEXED BY owned_open_runs WHERE lead_session_id = ?1 AND ended_at IS NULL)
  OR EXISTS (SELECT 1 FROM runs INDEXED BY unsettled_trials WHERE lead_session_id = ?1 AND ${UNDECIDED})
  OR EXISTS (SELECT 1 FROM lead_watch WHERE session_id = ?1)
  OR EXISTS (SELECT 1 FROM chat_reminders WHERE session_id = ?1 AND enabled = 1)
  OR EXISTS (SELECT 1 FROM agent_mail WHERE recipient_session_id = ?1 AND read_at IS NULL) AS found`;

type Conn = Pick<SqlConnection, 'prepare' | 'changed'>;

const ids = (conn: Conn, sql: string, ...args: (string | number)[]): (string | number)[] =>
  (conn.prepare(sql).all(...args) as { id: string | number }[]).map(({ id }) => id);

function announce(conn: Conn, table: string, changed: readonly (string | number)[]): void {
  for (const id of changed) conn.changed(table, id);
}

export function moveQuestions(conn: Conn, from: string, to: string, cards: readonly number[]): void {
  const moved = ids(conn, MOVE_QUESTIONS, to, JSON.stringify(cards), from);
  if (moved.length !== cards.length) throw new Error('The handover left an open card behind');
  announce(conn, 'items', moved);
  announce(conn, QUESTION_CARDS, moved);
}

function copyCards(conn: Conn, from: string, to: string, runs: readonly (string | number)[], since: number): void {
  const keys = JSON.stringify([
    ...runs.flatMap((id) => [`playbook:${id}`, `abtest:${id}`]),
    ...ids(conn, WATCHED_REVIEWS, from).map((id) => `architecture:${id}`),
    ...(conn.prepare(CHANGED_CARDS).all(from, since) as { key: string }[]).map(({ key }) => key),
  ]);
  const copied = ids(conn, COPY_CARDS, to, from, keys);
  conn.prepare(COPY_CARD_BLOBS).run(to, from, keys);
  announce(conn, 'items', copied);
}

/**
 * Moves chat `from`'s live work and addresses to chat `to`, inside the caller's transaction; cards written since `since`
 * are copied too. Throws, so the transaction rolls back, if anything could still reach `from` afterwards.
 */
export function moveLeadWork(conn: Conn, { from, to, since }: { readonly from: string; readonly to: string; readonly since: number }): void {
  const runs = ids(conn, OWNED_RUNS, from); // read before the slices move: a held slice's run is found through its owner
  copyCards(conn, from, to, runs, since);
  announce(conn, 'runs', ids(conn, MOVE_RUNS, to, JSON.stringify(runs)));
  announce(conn, 'slices', ids(conn, MOVE_SLICES, to, from));
  conn.prepare(DUPLICATE_WATCHES).run(from, to);
  conn.prepare(MOVE_WATCHES).run(to, from);
  announce(conn, 'chat_reminders', ids(conn, MOVE_REMINDERS, to, from));
  conn.prepare(MOVE_MAIL).run(to, from);
  if ((conn.prepare(LEFT_BEHIND).get(from) as { found: number }).found === 1) throw new Error('The handover left work addressed to the old chat');
}
