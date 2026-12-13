// global.db 023: what each project's engine last told the server about its workflow triggers (`sync.triggers`), so a
// hibernated project's cron schedule and preview_unhealthy trigger survive a server restart without waking it. Sparse:
// a project with neither has no row. Forward-only: once shipped, never edited.
export default `
CREATE TABLE trigger_wake_hints (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  next_schedule_at INTEGER,
  has_preview_trigger INTEGER NOT NULL DEFAULT 0 CHECK (has_preview_trigger IN (0, 1)),
  CHECK (next_schedule_at IS NOT NULL OR has_preview_trigger = 1)
) STRICT;

CREATE INDEX trigger_wake_due ON trigger_wake_hints (next_schedule_at) WHERE next_schedule_at IS NOT NULL;
`;
