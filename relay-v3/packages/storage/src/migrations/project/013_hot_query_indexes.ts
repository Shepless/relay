// project.db 013: two hot reads walk an index in their own order, with no scan and no sort. The chat list reads
// top-level chats (no parent, not dispatched) newest first, by page, through a partial index that holds only those
// chats, so worker and consult sessions never maintain it. A run's dispatches are read newest first, ties by rowid
// newest first: an ascending index walked backwards gives that order, rowid included. Forward-only.
export default `
CREATE INDEX sessions_top_updated ON sessions (updated_at DESC) WHERE parent_session_id IS NULL AND dispatch_id IS NULL;
CREATE INDEX step_dispatches_run_created ON step_dispatches (run_id, created_at);
`;
