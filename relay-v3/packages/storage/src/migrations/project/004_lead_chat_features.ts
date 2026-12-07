// project.db 004: per-turn provenance and timing, Retry/Edit lineage, durable unread cursors, per-chat sent-history
// indexes, and the FTS5 index chat search reads. `items_fts` is a virtual table, so it (and its shadow tables) cannot
// be STRICT. Its writes are owned by `blobs/search.ts`; the triggers here only keep it clean when an item goes or is
// hidden. Forward-only: never edited.
export default `
-- 1. Durable monotonic unread cursors (unread = last_notify_ordinal > last_read_ordinal).
ALTER TABLE sessions ADD COLUMN last_read_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (last_read_ordinal >= 0);
ALTER TABLE sessions ADD COLUMN last_notify_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (last_notify_ordinal >= 0);

-- 2. Per-turn provenance, split timing, and Retry/Edit lineage.
ALTER TABLE turns ADD COLUMN runner_kind TEXT;
ALTER TABLE turns ADD COLUMN model_id TEXT;
ALTER TABLE turns ADD COLUMN effort TEXT;
ALTER TABLE turns ADD COLUMN active_ms INTEGER NOT NULL DEFAULT 0 CHECK (active_ms >= 0);
ALTER TABLE turns ADD COLUMN wait_ms INTEGER NOT NULL DEFAULT 0 CHECK (wait_ms >= 0);
ALTER TABLE turns ADD COLUMN supersedes_turn_id INTEGER REFERENCES turns (id) ON DELETE SET NULL;
ALTER TABLE turns ADD COLUMN replaced_kind TEXT CHECK (replaced_kind IS NULL OR replaced_kind IN ('retried', 'edited'));
CREATE INDEX turns_supersedes ON turns (supersedes_turn_id);

-- 3. The owner's sent messages, newest first, per chat and across chats, read O(limit).
CREATE INDEX items_chat_user_messages ON items (session_id, id DESC) WHERE kind = 'user_message' AND hidden = 0;
CREATE INDEX items_all_user_messages ON items (id DESC) WHERE kind = 'user_message' AND hidden = 0;

-- 4. Message search: rowid is items.id; session_id is indexed beside body so FTS5 narrows to the chat itself. Search
-- reads each word as a prefix, and a 1- or 2-letter one (each search's first keystrokes) would otherwise merge every
-- word it begins, so those prefixes are indexed too.
CREATE VIRTUAL TABLE items_fts USING fts5(session_id, body, tokenize = 'unicode61', prefix = '1 2');
CREATE TRIGGER items_fts_delete AFTER DELETE ON items BEGIN
  DELETE FROM items_fts WHERE rowid = old.id;
END;
CREATE TRIGGER items_fts_hide AFTER UPDATE OF hidden ON items WHEN new.hidden = 1 BEGIN
  DELETE FROM items_fts WHERE rowid = new.id;
END;

-- Existing inline messages; blob-held ones are indexed once by backfillBlobSearch, which this flag records.
INSERT INTO items_fts (rowid, session_id, body)
SELECT id, session_id, json_extract(payload_json, '$.text') FROM items
WHERE hidden = 0 AND kind IN ('user_message', 'assistant_message', 'agent_message_chunk')
  AND payload_json IS NOT NULL AND json_valid(payload_json)
  AND typeof(json_extract(payload_json, '$.text')) = 'text' AND trim(json_extract(payload_json, '$.text')) <> '';
ALTER TABLE project_settings ADD COLUMN fts_blobs_backfilled INTEGER NOT NULL DEFAULT 0 CHECK (fts_blobs_backfilled IN (0, 1));
`;
