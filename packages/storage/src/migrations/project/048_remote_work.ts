// project.db 048: work that can run on a remote worker.
//   - `worktrees.setup_pending`: the build copy was made without its dependencies; they are set up once, before the first
//     step on this computer uses it.
//   - `step_dispatches.worker_id`: the worker that ran the step; null for this computer. Workers live in global.db, so
//     there is no foreign key.
// Forward-only: never edited.
export default `
ALTER TABLE worktrees ADD COLUMN setup_pending INTEGER NOT NULL DEFAULT 0 CHECK (setup_pending IN (0, 1));
ALTER TABLE step_dispatches ADD COLUMN worker_id TEXT CHECK (worker_id IS NULL OR length(worker_id) BETWEEN 1 AND 128);
`;
