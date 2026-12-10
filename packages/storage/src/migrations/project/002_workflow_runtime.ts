// project.db 002: which workflow (Delivery, Thinking or Release) each run and dispatch ran on, a release run's link to
// its release, the 4-state review verdict, the dispatch heartbeat the watchdog sweeps, the state that keeps Lead wakes
// coalesced and safe, and the indexes the Workflow x Step x Model + Effort rankings read. Workflow definitions stay in
// global.db: a run keeps the snapshot it started on in runs.pipeline_json. Forward-only: never edited.
// As in 001, value sets the contract enforces at the RPC boundary (slice kinds, efforts, speeds) are not CHECKs; the
// workflow kind and the verdict, which rankings and the FSM branch on, are.
export default `
-- 1. A slice's explicit delivery workflow; NULL runs the workflow named by its slice_kind.
ALTER TABLE slices ADD COLUMN workflow_slug TEXT CHECK (workflow_slug IS NULL OR workflow_slug <> '');

-- 2. Workflow provenance on runs, and a release run's release (so an interrupted publish resumes by its idempotency key).
ALTER TABLE runs ADD COLUMN release_id TEXT REFERENCES releases (id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN workflow_id TEXT;
ALTER TABLE runs ADD COLUMN workflow_slug TEXT;
ALTER TABLE runs ADD COLUMN workflow_kind TEXT CHECK (workflow_kind IS NULL OR workflow_kind IN ('delivery', 'thinking', 'release'));
ALTER TABLE runs ADD COLUMN slice_kind TEXT;
CREATE INDEX runs_release ON runs (release_id);
CREATE INDEX runs_workflow_created ON runs (workflow_slug, created_at);

-- 3. Dispatches: models are chosen per workflow step, so the tier goes; provenance, speed, verdict, repair and heartbeat come.
ALTER TABLE step_dispatches DROP COLUMN tier;
ALTER TABLE step_dispatches ADD COLUMN workflow_id TEXT;
ALTER TABLE step_dispatches ADD COLUMN workflow_slug TEXT;
ALTER TABLE step_dispatches ADD COLUMN workflow_kind TEXT CHECK (workflow_kind IS NULL OR workflow_kind IN ('delivery', 'thinking', 'release'));
ALTER TABLE step_dispatches ADD COLUMN slice_kind TEXT;
ALTER TABLE step_dispatches ADD COLUMN speed TEXT;
ALTER TABLE step_dispatches ADD COLUMN verdict TEXT
  CHECK (verdict IS NULL OR verdict IN ('approve', 'approve_with_fixes', 'changes_needed', 'needs_decision'));
ALTER TABLE step_dispatches ADD COLUMN required_repair INTEGER NOT NULL DEFAULT 0 CHECK (required_repair IN (0, 1));
ALTER TABLE step_dispatches ADD COLUMN last_heartbeat_at INTEGER;

-- The watchdog reads only dispatches still running, however many have finished.
CREATE INDEX step_dispatches_heartbeat ON step_dispatches (last_heartbeat_at) WHERE ended_at IS NULL;

-- The rankings read only finished dispatches that ran on a model: by time window, or by workflow (and step).
CREATE INDEX step_dispatches_efficiency_time
  ON step_dispatches (created_at, workflow_slug, step_name, runner_kind, model_id, effort, speed)
  WHERE ended_at IS NOT NULL AND runner_kind IS NOT NULL;
CREATE INDEX step_dispatches_efficiency_workflow
  ON step_dispatches (workflow_slug, step_name, created_at, runner_kind, model_id, effort, speed)
  WHERE ended_at IS NOT NULL AND runner_kind IS NOT NULL;

-- 4. Lead wakes: a chat the owner stopped is never woken, and a runner that keeps failing to wake is not retried forever.
ALTER TABLE sessions ADD COLUMN speed TEXT;
ALTER TABLE sessions ADD COLUMN stopped_by_owner INTEGER NOT NULL DEFAULT 0 CHECK (stopped_by_owner IN (0, 1));
ALTER TABLE sessions ADD COLUMN wake_failures INTEGER NOT NULL DEFAULT 0 CHECK (wake_failures >= 0);

-- 5. Mail that wakes its recipient only when it is idle, so a burst of reports coalesces into one wake.
ALTER TABLE agent_mail ADD COLUMN only_if_idle INTEGER NOT NULL DEFAULT 0 CHECK (only_if_idle IN (0, 1));

-- 6. The Lead chat's speed, beside its runner, model and effort.
ALTER TABLE project_settings ADD COLUMN lead_speed TEXT;
`;
