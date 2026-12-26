// project.db 042: the project Inbox.
//   - `inbox_state` holds one row per Inbox item the owner has touched: what they read, snoozed or finished, never the
//     item itself. `occurrence` names the version of the item that row was about, so a changed item shows again. `kind`
//     is deliberately not limited to a list, so later sources need no rebuild.
//   - `slices.completed_at` is when a slice was finished, which no later pin, release or edit moves (`updated_at` is
//     rewritten for a whole batch by each). `workflow_triggers.last_result_at` is when a trigger's newest run ended.
//     SQL triggers keep both, so every writer (the pipeline, the v2 import) is covered in the write that makes them true;
//     a later rebuild of `slices` or `runs` must create them again.
//     A slice finished before this migration takes its completion event's time, else its last update.
//   - The indexes let the reader seek each source newest first, `id` breaking ties, whatever the size of its history.
//     `items_open_bindings` finds the open card about one target. A query spells a partial index's predicate exactly.
// Forward-only: never edited.
const OPEN_CARD = `kind = 'question'
    AND (payload_json IS NULL
      OR NOT json_valid(payload_json)
      OR json_extract(payload_json, '$.state') IS NULL
      OR json_extract(payload_json, '$.state') = 'open')`;

export default `
CREATE TABLE inbox_state (
  kind TEXT NOT NULL CHECK (kind <> ''),
  entity_id TEXT NOT NULL CHECK (entity_id <> ''),
  occurrence TEXT NOT NULL CHECK (occurrence <> ''),
  read_at INTEGER,
  snoozed_until INTEGER,
  archived_at INTEGER,
  PRIMARY KEY (kind, entity_id)
) STRICT;
CREATE INDEX inbox_state_snooze ON inbox_state (snoozed_until) WHERE snoozed_until IS NOT NULL;

-- Older blob summaries lack the hold, gate and release facts. Queue only open bound approvals
-- for the engine's startup backfill, preserving the original occurrence and full blob.
UPDATE items INDEXED BY items_open_questions SET payload_json = NULL
  WHERE ${OPEN_CARD}
    AND CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.questionKind') = 'approval'
      AND json_extract(payload_json, '$.binding.kind') IN ('slice', 'playbook', 'release') END
    AND EXISTS (SELECT 1 FROM item_blobs WHERE item_id = items.id);

ALTER TABLE slices ADD COLUMN completed_at INTEGER;
UPDATE slices SET completed_at = coalesce((SELECT e.at FROM pipeline_events AS e
    WHERE e.slice_id = slices.id AND e.to_state = 'completed' AND e.from_state IS NOT 'completed' ORDER BY e.id DESC LIMIT 1), updated_at)
  WHERE state IN ('completed', 'released');
CREATE TRIGGER slices_completed AFTER UPDATE OF state ON slices WHEN NEW.state = 'completed' AND OLD.state <> 'completed' BEGIN
  UPDATE slices SET completed_at = NEW.updated_at WHERE id = NEW.id;
END;
CREATE TRIGGER slices_added_completed AFTER INSERT ON slices WHEN NEW.state IN ('completed', 'released') AND NEW.completed_at IS NULL BEGIN
  UPDATE slices SET completed_at = NEW.updated_at WHERE id = NEW.id;
END;

ALTER TABLE workflow_triggers ADD COLUMN last_result_at INTEGER;
UPDATE workflow_triggers SET last_result_at = (SELECT max(r.ended_at) FROM runs AS r WHERE r.trigger_id = workflow_triggers.id);
CREATE TRIGGER runs_trigger_ended AFTER UPDATE OF ended_at ON runs WHEN NEW.trigger_id IS NOT NULL AND NEW.ended_at IS NOT NULL BEGIN
  UPDATE workflow_triggers SET last_result_at = max(coalesce(last_result_at, 0), NEW.ended_at) WHERE id = NEW.trigger_id;
END;
CREATE TRIGGER runs_trigger_added_ended AFTER INSERT ON runs WHEN NEW.trigger_id IS NOT NULL AND NEW.ended_at IS NOT NULL BEGIN
  UPDATE workflow_triggers SET last_result_at = max(coalesce(last_result_at, 0), NEW.ended_at) WHERE id = NEW.trigger_id;
END;

CREATE INDEX items_open_recent ON items (updated_at DESC, id DESC) WHERE ${OPEN_CARD};
CREATE INDEX items_open_bindings ON items (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.binding.id') END) WHERE ${OPEN_CARD};
CREATE INDEX slices_hold_recent ON slices (hold_since DESC, id DESC) WHERE hold_code IS NOT NULL;
CREATE INDEX slices_completed_recent ON slices (completed_at DESC, id DESC) WHERE state IN ('completed', 'released');
CREATE INDEX slices_unpinned_recent ON slices (completed_at DESC, id DESC)
  WHERE state = 'completed' AND release_id IS NULL AND (pr_state IS NULL OR pr_state = 'merged');
CREATE INDEX releases_open_recent ON releases (updated_at DESC, id DESC) WHERE released_at IS NULL;
CREATE INDEX runs_thinking_recent ON runs (state, updated_at DESC, id DESC) WHERE slice_id IS NULL AND workflow_kind = 'thinking';
CREATE INDEX sessions_unread ON sessions (updated_at DESC, id DESC)
  WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL AND last_notify_ordinal > last_read_ordinal;
CREATE INDEX workflow_triggers_unread ON workflow_triggers (last_result_at DESC, id DESC) WHERE last_result_at > coalesce(last_read_at, 0);
`;
