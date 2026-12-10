// project.db 019: the triggers that start a Playbook workflow on their own, from an internal Relay event or a cron schedule.
//   - A trigger fires on exactly one of `event_kind` or `cron_expr`; the CHECKs make both-set and neither-set unrepresentable.
//     `event_kind` is limited to the internal events Relay raises; widening it is a new migration.
//   - `last_fired_at` is the durable cooldown and cron catch-up clock, `last_run_id` the run it started. Deleting that run
//     keeps the trigger and clears the link.
//   - `workflow_triggers_enabled_event` and `workflow_triggers_enabled_cron` hold only enabled triggers, so an event or a
//     scheduler tick seeks them however many disabled ones exist (queries must spell `enabled = 1` and the NOT NULL
//     predicate exactly for the planner to use them). `workflow_triggers_created` lists them oldest first;
//     `workflow_triggers_last_run` keeps a run's delete from scanning the table.
// Forward-only: never edited.
export default `
CREATE TABLE workflow_triggers (
  id TEXT PRIMARY KEY,
  workflow_slug TEXT NOT NULL,
  objective TEXT NOT NULL,
  event_kind TEXT CHECK (event_kind IS NULL OR event_kind IN ('baseline_failed', 'preview_unhealthy', 'release_shipped')),
  cron_expr TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  cooldown_ms INTEGER NOT NULL DEFAULT 0 CHECK (cooldown_ms >= 0),
  last_fired_at INTEGER,
  last_run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((event_kind IS NULL) <> (cron_expr IS NULL))
) STRICT;
CREATE INDEX workflow_triggers_enabled_event ON workflow_triggers (event_kind, created_at, id)
  WHERE enabled = 1 AND event_kind IS NOT NULL;
CREATE INDEX workflow_triggers_enabled_cron ON workflow_triggers (created_at, id)
  WHERE enabled = 1 AND cron_expr IS NOT NULL;
CREATE INDEX workflow_triggers_created ON workflow_triggers (created_at, id);
CREATE INDEX workflow_triggers_last_run ON workflow_triggers (last_run_id);
`;
