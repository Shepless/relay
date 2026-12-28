// Interactive pairing workspaces: one row per conversation that works in its own `pair-<session>` worktree. The row is
// what lets recovery tell a pairing folder the owner chose to throw away from one it merely lost track of. Optional
// links tie it to the milestone or slice it was started for; deleting those keeps the workspace.
export default `
CREATE TABLE worktree_sessions (
  session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE SET NULL,
  slice_id TEXT UNIQUE REFERENCES slices (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  discarded_at INTEGER
) STRICT;
CREATE INDEX worktree_sessions_milestone ON worktree_sessions (milestone_id);
`;
