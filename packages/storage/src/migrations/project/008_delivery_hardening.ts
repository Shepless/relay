// project.db 008: delivery-hardening provenance, in one additive step. A check run keeps its exit code, how it was
// classified and whether its pass/fail counts were really read (`counts_known`, 0 for every existing row: their counts
// were never proven); a step dispatch keeps the commit it left, its review findings and its summary; a slice keeps its
// explicit place in the queue (`queued_seq`) and the commit range and paths it landed, so a rollback reverts exactly that.
// Existing rows take NULL (unknown) everywhere but `counts_known`. Forward-only: never edited.
export default `
ALTER TABLE check_runs ADD COLUMN exit_code INTEGER;
ALTER TABLE check_runs ADD COLUMN classification TEXT
  CHECK (classification IS NULL OR classification IN ('passed', 'tests_failed', 'did_not_run', 'timed_out'));
ALTER TABLE check_runs ADD COLUMN counts_known INTEGER NOT NULL DEFAULT 0 CHECK (counts_known IN (0, 1));

ALTER TABLE step_dispatches ADD COLUMN head_commit TEXT;
ALTER TABLE step_dispatches ADD COLUMN findings_json TEXT;
ALTER TABLE step_dispatches ADD COLUMN summary TEXT;

ALTER TABLE slices ADD COLUMN queued_seq INTEGER;
ALTER TABLE slices ADD COLUMN landed_from TEXT;
ALTER TABLE slices ADD COLUMN landed_to TEXT;
ALTER TABLE slices ADD COLUMN landed_paths_json TEXT;
-- state leads, constant inside the partial index, so the planner seeks it rather than sorting slices_active rows.
CREATE INDEX slices_queued_order ON slices (state, queued_seq, updated_at) WHERE state = 'queued' AND hold_code IS NULL;
`;
