// global.db 039: the short Inbox each project's engine last reported, so Home can show a sleeping project without
// waking it. `inbox_head` holds a few rows per project, replaced whole; `inbox_head_meta` says how fresh they are
// (`synced_at` is null until a first sync; `stale` marks a head that may be out of date). A project with no meta row
// has not reported yet, which is not the same as an empty Inbox. Forward-only: once shipped, never edited.
export default `
CREATE TABLE inbox_head (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('needs_you', 'ready_to_land', 'activity')),
  occurrence TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  read_at INTEGER,
  snoozed_until INTEGER,
  meta_json TEXT,
  PRIMARY KEY (project_id, kind, entity_id)
) STRICT;

CREATE INDEX inbox_head_recent ON inbox_head (project_id, occurred_at DESC);
CREATE INDEX inbox_head_snoozed ON inbox_head (snoozed_until) WHERE snoozed_until IS NOT NULL;

CREATE TABLE inbox_head_meta (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  synced_at INTEGER,
  stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1)),
  needs_count INTEGER NOT NULL DEFAULT 0,
  ready_count INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0
) STRICT;
`;
