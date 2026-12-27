// project.db 047: the Inbox lists a finished model comparison.
//   - A comparison is a delivery run outside any slice and release; `runs_comparison_recent` seeks those newest first,
//     whatever the number of other runs. A query spells its predicate exactly.
// Forward-only: never edited.
export default `
CREATE INDEX runs_comparison_recent ON runs (updated_at DESC, id DESC)
  WHERE slice_id IS NULL AND release_id IS NULL AND workflow_kind = 'delivery';
`;
