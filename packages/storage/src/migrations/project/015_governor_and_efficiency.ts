// project.db 015: what the resource governor and the bad-actor rules of the Efficiency Advisor read, in one additive step.
//   - A check run keeps how long it waited for its lease, the CPU budget it was granted, the CPU time it used, its peak
//     memory and process count, and the host's load before it and at its peak. NULL for every existing run: never measured.
//   - A step dispatch keeps how it failed (`failure_kind`), from exactly the kinds `FAILURE_KINDS` in the contract names.
//   - A slice in flight counts the merge-conflict resolutions it has spent (`conflict_resolutions`).
// `check_runs_created` reads check runs by time window; `step_dispatches_step_time` reads every finished dispatch, model
// steps and `command` / `merge` steps alike, by time window and step. Forward-only: never edited.
export default `
ALTER TABLE check_runs ADD COLUMN lease_wait_ms INTEGER CHECK (lease_wait_ms IS NULL OR lease_wait_ms >= 0);
ALTER TABLE check_runs ADD COLUMN cpu_budget INTEGER CHECK (cpu_budget IS NULL OR cpu_budget >= 1);
ALTER TABLE check_runs ADD COLUMN cpu_ms INTEGER CHECK (cpu_ms IS NULL OR cpu_ms >= 0);
ALTER TABLE check_runs ADD COLUMN peak_rss_mb INTEGER CHECK (peak_rss_mb IS NULL OR peak_rss_mb >= 0);
ALTER TABLE check_runs ADD COLUMN peak_procs INTEGER CHECK (peak_procs IS NULL OR peak_procs >= 0);
ALTER TABLE check_runs ADD COLUMN host_load_before REAL CHECK (host_load_before IS NULL OR host_load_before >= 0);
ALTER TABLE check_runs ADD COLUMN host_load_peak REAL CHECK (host_load_peak IS NULL OR host_load_peak >= 0);

ALTER TABLE step_dispatches ADD COLUMN failure_kind TEXT CHECK (failure_kind IS NULL OR failure_kind IN (
  'tests_failed', 'did_not_run', 'timed_out', 'merge_conflict', 'empty_build', 'scope_violation',
  'no_verdict', 'runner_error', 'tool_blocked_blank'));

ALTER TABLE pipeline_runtime ADD COLUMN conflict_resolutions INTEGER NOT NULL DEFAULT 0 CHECK (conflict_resolutions >= 0);

CREATE INDEX check_runs_created ON check_runs (created_at);
CREATE INDEX step_dispatches_step_time ON step_dispatches (created_at, workflow_slug, step_name) WHERE ended_at IS NOT NULL;
`;
