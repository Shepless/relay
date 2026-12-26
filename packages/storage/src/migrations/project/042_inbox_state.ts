// project.db 042: the project Inbox.
//   - `inbox_state` holds one row per Inbox item the owner has touched: what they read, snoozed or finished, never the
//     item itself. `occurrence` names the version of the item that row was about, so a changed item shows again. `kind`
//     is deliberately not limited to a list, so later sources need no rebuild.
//   - The partial indexes let the reader take the newest rows of each source without walking history: owner holds,
//     parked and failed Playbook runs, unread chats, and finished work not yet on a release.
// Forward-only: never edited.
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
CREATE INDEX slices_hold_recent ON slices (hold_since DESC, id DESC) WHERE hold_code IS NOT NULL;
CREATE INDEX slices_unpinned_recent ON slices (updated_at DESC, id DESC) WHERE state = 'completed' AND release_id IS NULL;
CREATE INDEX runs_thinking_recent ON runs (state, updated_at DESC, id DESC) WHERE slice_id IS NULL AND workflow_kind = 'thinking';
CREATE INDEX sessions_unread ON sessions (updated_at DESC, id DESC)
  WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL AND last_notify_ordinal > last_read_ordinal;
`;
