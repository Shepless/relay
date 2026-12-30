// project.db 060: worktrees.setup_pending is replaced by each workspace's own commit-and-settings setup stamp. Forward-only.
export default `
ALTER TABLE worktrees DROP COLUMN setup_pending;
`;
