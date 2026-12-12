// project.db 024: the finished Playbook runs the work rail shows (the 4 last), found by seeking instead of walking history.
//   - `runs_created` holds every run, so the rail's newest-first read of finished Playbooks had to step over each slice
//     and release run between them. `runs_playbook_recent` holds only finished runs of no slice with a `thinking`
//     workflow, in the rail's order, so the read stops at its LIMIT in O(shown) however many runs the project has.
//   - Queries must spell this predicate exactly for the planner to use the partial index.
// Forward-only: never edited.
export default `
CREATE INDEX runs_playbook_recent ON runs (created_at DESC, id DESC)
  WHERE ended_at IS NOT NULL AND slice_id IS NULL AND workflow_kind = 'thinking';
`;
