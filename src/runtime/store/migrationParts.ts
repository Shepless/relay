/** How much of what a chat was first asked is kept on the chat (`first_line`): enough for any list's line. */
export const FIRST_LINE_CHARS = 400;
/** Fills `first_line` and `first_at` of every chat from its first message: migration 64, for the chats there were. */
export const FIRST_LINE_BACKFILL = `UPDATE sessions SET
  first_line = (SELECT substr(trim(coalesce(json_extract(items.payload_json, '$.text'), '')), 1, ${FIRST_LINE_CHARS}) FROM items WHERE items.session_id = sessions.id AND items.kind = 'user_message' ORDER BY items.ordinal LIMIT 1),
  first_at = (SELECT items.created_at FROM items WHERE items.session_id = sessions.id AND items.kind = 'user_message' ORDER BY items.ordinal LIMIT 1);`;

export interface Migration {
  version: number;
  sql: string;
  /** Columns this version makes sure of: each is added only where it is not there already. */
  columns?: readonly { table: string; name: string; type: string }[];
}
