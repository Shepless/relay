// project.db 016: milestones and top-level chats can be archived, and every list that hides or shows the archived ones
// reads only what it shows. `archived_at` is NULL for every existing row: nothing starts archived.
//   - The roadmap lists live milestones in order (`milestones_active_position`) and archived ones newest first
//     (`milestones_archived`), each from a partial index that holds only its own rows.
//   - The chat list reads open, unarchived top-level chats newest first (`sessions_top_active`) and archived ones
//     newest archived first (`sessions_top_archived`).
//   - Finished work (`completed` / `released` slices) is read most recent first (`slices_done_recent`), so a "recently
//     done" list walks only finished slices, never the whole history.
// Forward-only: never edited.
export default `
ALTER TABLE milestones ADD COLUMN archived_at INTEGER;
ALTER TABLE sessions ADD COLUMN archived_at INTEGER;

CREATE INDEX milestones_active_position ON milestones (position, id) WHERE archived_at IS NULL;
CREATE INDEX milestones_archived ON milestones (archived_at DESC, id DESC) WHERE archived_at IS NOT NULL;
CREATE INDEX sessions_top_active ON sessions (updated_at DESC)
  WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL;
CREATE INDEX sessions_top_archived ON sessions (archived_at DESC, updated_at DESC)
  WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND archived_at IS NOT NULL;
CREATE INDEX slices_done_recent ON slices (updated_at DESC, id DESC) WHERE state IN ('completed', 'released');
`;
