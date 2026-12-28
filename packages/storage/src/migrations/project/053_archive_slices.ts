// Slices and standalone quick tasks can be archived like milestones: `archived_at` is NULL for every existing row, so
// nothing starts archived, and no run, cost or efficiency history is touched. Partial indexes keep both lists
// (live, newest-archived-first) reading only what they show.
export default `
ALTER TABLE slices ADD COLUMN archived_at INTEGER;
CREATE INDEX slices_active_quick ON slices (updated_at DESC, id DESC) WHERE archived_at IS NULL AND milestone_id IS NULL;
CREATE INDEX slices_archived ON slices (archived_at DESC, id DESC) WHERE archived_at IS NOT NULL;
`;
