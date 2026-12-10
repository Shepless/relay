// project.db 020: trigger names, unread read-watermarks, and durable per-trigger run history.
//   - `workflow_triggers.name`: optional owner-given title (empty string falls back to the workflow title in the UI).
//   - `workflow_triggers.last_read_at`: epoch ms when the owner last viewed the trigger's output. Viewing never bumps
//     `updated_at`, so it never advances the cron catch-up cursor `max(last_fired_at, updated_at)`.
//   - `runs.trigger_id`: links every triggered run back to its trigger; deleting the trigger keeps the run history and
//     clears the link. `runs_trigger_created` is non-partial with `trigger_id` leading, so a trigger's delete and its
//     bounded newest-first history (`ORDER BY created_at DESC LIMIT n`) seek the index with no scan and no sort.
//   - Backfill: the run each trigger last started (`last_run_id`, a primary-key lookup) is linked back to it.
// Forward-only: never edited.
export default `
ALTER TABLE workflow_triggers ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE workflow_triggers ADD COLUMN last_read_at INTEGER CHECK (last_read_at IS NULL OR last_read_at >= 0);
ALTER TABLE runs ADD COLUMN trigger_id TEXT REFERENCES workflow_triggers (id) ON DELETE SET NULL;
CREATE INDEX runs_trigger_created ON runs (trigger_id, created_at DESC);

UPDATE runs
SET trigger_id = (SELECT t.id FROM workflow_triggers AS t WHERE t.last_run_id = runs.id LIMIT 1)
WHERE id IN (SELECT last_run_id FROM workflow_triggers WHERE last_run_id IS NOT NULL);
`;
