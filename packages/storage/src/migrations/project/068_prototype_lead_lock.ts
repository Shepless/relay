// A prototype handed over to Lead is locked from this moment until the owner unlocks it; null means it is editable.
export default `
ALTER TABLE worktree_sessions ADD COLUMN locked_for_lead_at INTEGER;
`;
