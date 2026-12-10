// A run's live progress card in a chat: one `notice` item under its own key, added after the chat's last item the first
// time and rewritten whole (revision bumped) where it stands after that. Playbook and A/B test runs draw their cards here.
import type { SqlConnection } from '@relay-v3/storage';

const SAVE_CARD = `INSERT INTO items (session_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
  VALUES (?1, ?2, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'notice', ?3, ?4, ?4)
  ON CONFLICT (session_id, item_key) DO UPDATE SET payload_json = excluded.payload_json, revision = revision + 1, updated_at = excluded.updated_at
  RETURNING id`;

/** Writes card `text` (as `noticeKind`, in `state`) into chat `sessionId` under `itemKey`, inside the caller's transaction. */
export function saveNoticeCard(conn: SqlConnection, sessionId: string, itemKey: string, card: { readonly noticeKind: string; readonly state: string; readonly text: string }, at: number): void {
  const { id } = conn.prepare(SAVE_CARD).get(sessionId, itemKey, JSON.stringify(card), at) as { id: number };
  conn.changed('items', id);
}
