// project.db 041: the commit Relay last pushed to a slice's or milestone's pull request branch. A re-push leases against
// exactly this commit, so a fetch that advanced the remote-tracking ref cannot let it overwrite someone else's work.
// Null for pull requests pushed before this migration. Forward-only: never edited.
export default `
ALTER TABLE slices ADD COLUMN pr_pushed_sha TEXT;
ALTER TABLE milestones ADD COLUMN pr_pushed_sha TEXT;
`;
