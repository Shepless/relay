// project.db 039: the storage behind handing a long Lead chat over to a fresh one.
//   - `lead_handover` holds the latest attempt per source chat: one preparation at a time (`one_transfer`), and a
//     committed row is the only link from a chat to its successor. Endpoints are RESTRICT so linked history stays.
//   - `lead_background` / `lead_watch` keep who is waiting on a detached landing or review across a restart, and
//     `agent_mail.event_key` / `wake_turn_id` make each report unique and acknowledged only by the turn carrying it.
//   - `saved_record` indexes record files; `record_index_state.dirty` starts 1 so the existing files are reconciled.
//   - A query must spell a partial index's predicate exactly for the planner to use it.
// `auto_compactions` is backfilled once for the open primary Lead: a finished turn whose context fell to 65% or less of
// a previous one that was large (at least 100000 tokens and a quarter of the window). A drop is not counted when a
// `model_switch` item was alive between the two turns, as the switch or the recorded compaction explains it. It is
// matched from creation to last update, since a switch is marked after its turn has ended.
// Forward-only: never edited.
export default `
ALTER TABLE agent_mail ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX mail_event ON agent_mail (event_key) WHERE event_key IS NOT NULL;
ALTER TABLE agent_mail ADD COLUMN wake_turn_id INTEGER REFERENCES turns (id) ON DELETE SET NULL;
CREATE INDEX mail_turn ON agent_mail (wake_turn_id);

ALTER TABLE sessions ADD COLUMN draft_revision INTEGER NOT NULL DEFAULT 0 CHECK (draft_revision >= 0);
-- 0: may be suggested; a positive time: snoozed until then; -1: dismissed for this chat.
ALTER TABLE sessions ADD COLUMN fresh_after INTEGER NOT NULL DEFAULT 0 CHECK (fresh_after >= -1);
ALTER TABLE sessions ADD COLUMN snooze_compactions INTEGER NOT NULL DEFAULT 0 CHECK (snooze_compactions >= 0);
ALTER TABLE sessions ADD COLUMN snooze_turns INTEGER NOT NULL DEFAULT 0 CHECK (snooze_turns >= 0);
ALTER TABLE sessions ADD COLUMN auto_compactions INTEGER NOT NULL DEFAULT 0 CHECK (auto_compactions >= 0);

CREATE TABLE lead_background (
  kind TEXT NOT NULL CHECK (kind IN ('landing', 'review')),
  work_key TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  detail TEXT NOT NULL CHECK (json_valid(detail) AND length(CAST(detail AS BLOB)) <= 2048),
  PRIMARY KEY (kind, work_key)
) STRICT;
CREATE TABLE lead_watch (
  kind TEXT NOT NULL CHECK (kind IN ('landing', 'review')),
  work_key TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  PRIMARY KEY (kind, work_key, session_id),
  FOREIGN KEY (kind, work_key) REFERENCES lead_background (kind, work_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX watch_chat ON lead_watch (session_id);

CREATE TABLE record_index_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  dirty INTEGER NOT NULL CHECK (dirty IN (0, 1))
) STRICT;
INSERT INTO record_index_state VALUES (1, 1);
CREATE TABLE saved_record (
  path TEXT NOT NULL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('report', 'design')),
  mtime_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX recent_records ON saved_record (kind, mtime_ms DESC, path);

CREATE TABLE lead_handover (
  origin_turn_id INTEGER REFERENCES turns (id) ON DELETE SET NULL,
  source TEXT NOT NULL PRIMARY KEY REFERENCES sessions (id) ON DELETE RESTRICT,
  request TEXT NOT NULL UNIQUE,
  phase TEXT NOT NULL CHECK (phase IN ('preparing', 'failed', 'cancelled', 'committed')),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  reason TEXT,
  target TEXT UNIQUE REFERENCES sessions (id) ON DELETE RESTRICT,
  brief_id INTEGER UNIQUE REFERENCES items (id) ON DELETE RESTRICT,
  source_mode TEXT CHECK (source_mode IS NULL OR source_mode IN ('fork', 'transcript')),
  CHECK ((phase = 'committed') = (target IS NOT NULL)),
  CHECK ((target IS NULL) = (brief_id IS NULL)),
  CHECK ((phase = 'preparing') = (finished_at IS NULL)),
  CHECK (source <> target)
) STRICT;
CREATE INDEX handover_origin ON lead_handover (origin_turn_id);
CREATE UNIQUE INDEX one_transfer ON lead_handover (phase) WHERE phase = 'preparing';

CREATE INDEX unclaimed_approval ON items (session_id, id)
  WHERE kind = 'question' AND CASE WHEN json_valid(payload_json) THEN payload_json ->> 'state' IN ('answered', 'skipped')
    AND json_type(payload_json, '$.approval') = 'object' AND json_extract(payload_json, '$.approval.settledAt') IS NULL ELSE 0 END;
CREATE INDEX fresh_compacts ON items (session_id, ordinal)
  WHERE kind = 'model_switch' AND hidden = 0 AND CASE WHEN json_valid(payload_json)
    THEN payload_json ->> 'reason' = 'compacted' AND payload_json ->> 'status' = 'switched' ELSE 0 END;
CREATE INDEX changed_cards ON items (session_id, updated_at, id) WHERE kind = 'notice';
-- Owner exchanges leave out \`system\`; the total turn count keeps it. \`source\` trails so both are covered.
CREATE INDEX fresh_exchanges ON turns (session_id, ordinal, source)
  WHERE state IN ('done', 'completed') AND source IN ('owner', 'user', 'answer', 'retry', 'steer', 'system') AND replaced_kind IS NULL;
CREATE INDEX owned_open_runs ON runs (lead_session_id, id) WHERE ended_at IS NULL;
CREATE INDEX owned_live_slices ON slices (queued_by_session_id, id)
  WHERE state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL;
CREATE INDEX unsettled_trials ON runs (lead_session_id, id)
  WHERE slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery'
    AND CASE WHEN json_valid(pipeline_json) THEN json_type(pipeline_json, '$.card.decision') = 'null' ELSE 0 END;

UPDATE sessions SET auto_compactions = (
  SELECT count(*) FROM (
    SELECT context_used AS next, lag(context_used) OVER w AS prev, lag(context_size) OVER w AS size,
      lag(coalesce(ended_at, created_at)) OVER w AS since, coalesce(ended_at, created_at) AS until
    FROM turns WHERE session_id = sessions.id AND state IN ('done', 'completed') AND context_used IS NOT NULL
    WINDOW w AS (ORDER BY ordinal)
  ) AS t
  WHERE t.prev >= max(100000, 0.25 * coalesce(t.size, 0)) AND t.next <= 0.65 * t.prev
    AND NOT EXISTS (SELECT 1 FROM items AS i WHERE i.session_id = sessions.id
      AND i.item_key >= 'model_switch:' AND i.item_key < 'model_switch;' AND i.kind = 'model_switch'
      AND i.updated_at > t.since AND i.created_at <= t.until)
) WHERE is_primary_lead = 1 AND ended_at IS NULL AND archived_at IS NULL;
`;
