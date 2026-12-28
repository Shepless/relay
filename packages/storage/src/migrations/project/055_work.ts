// Relay Local backlog and the one link between a backlog item and the work started from it. Both tables start empty:
// no milestone is copied into an item. A link names exactly one execution owner (plan, quick task or pairing chat) and
// goes away with it; `source`/`namespace`/`remote_id` are the item's key in whichever backlog it came from.
export default `
CREATE TABLE local_items (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL CHECK (length(title) > 0),
  body TEXT NOT NULL DEFAULT '',
  rev INTEGER NOT NULL DEFAULT 1,
  closed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX local_items_open ON local_items (created_at, id) WHERE closed_at IS NULL;

CREATE TABLE work_links (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  source TEXT NOT NULL CHECK (length(source) > 0),
  namespace TEXT NOT NULL,
  remote_id TEXT NOT NULL CHECK (length(remote_id) > 0),
  request_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  slice_id TEXT REFERENCES slices (id) ON DELETE CASCADE,
  session_id TEXT REFERENCES worktree_sessions (session_id) ON DELETE CASCADE,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE CASCADE,
  snapshot_hash TEXT,
  remote_rev TEXT NOT NULL DEFAULT '',
  target_json TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK ((slice_id IS NOT NULL) + (session_id IS NOT NULL) + (milestone_id IS NOT NULL) = 1)
) STRICT;
CREATE INDEX work_links_key ON work_links (source, namespace, remote_id);
CREATE INDEX work_links_slice ON work_links (slice_id);
CREATE INDEX work_links_session ON work_links (session_id);
CREATE INDEX work_links_milestone ON work_links (milestone_id);
`;
