// project.db 021: a slice in flight counts the post-rebase repairs it has spent (`rebase_repairs`), beside its
// merge-conflict resolutions: a merge whose rebased build fails its tests is repaired on that build a bounded number of
// times, then held, rather than retried blind against a stale commit. Existing rows start at 0 (nothing spent).
// Forward-only: never edited.
export default `
ALTER TABLE pipeline_runtime ADD COLUMN rebase_repairs INTEGER NOT NULL DEFAULT 0 CHECK (rebase_repairs >= 0);
`;
