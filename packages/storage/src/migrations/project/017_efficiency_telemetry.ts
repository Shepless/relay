// project.db 017: where every dollar figure came from, and the indexes the efficiency rollups read by time.
//   - `turns.cost_source` and `step_dispatches.cost_source` say whether a cost was reported by the runner ('reported') or
//     estimated from the pricing table ('estimated'); a dispatch that combined both is 'mixed'. NULL is uncosted.
//   - `turns_chat_created` reads chat turns (no dispatch) by time; `pipeline_events_at` reads queue and hold events by
//     time; `releases_timeline` lists releases newest first (queries must spell `coalesce(released_at, created_at) DESC,
//     id DESC` exactly for the planner to use it).
// Backfills, each true of the history it touches:
//   - Before 017 a turn only ever stored a runner-reported cost, so a costed turn is 'reported'.
//   - A costed dispatch with a costed turn summed reported cost; one with no costed turn was estimated from its tokens.
//   - Finished dispatches that never rolled their turns' tokens up (all zero) take them now; their cost stays as it was.
// Forward-only: never edited.
export default `
ALTER TABLE turns ADD COLUMN cost_source TEXT
  CHECK (cost_source IS NULL OR cost_source IN ('reported', 'estimated'));
ALTER TABLE step_dispatches ADD COLUMN cost_source TEXT
  CHECK (cost_source IS NULL OR cost_source IN ('reported', 'estimated', 'mixed'));

CREATE INDEX turns_chat_created ON turns (created_at) WHERE dispatch_id IS NULL;
CREATE INDEX pipeline_events_at ON pipeline_events (at, slice_id, id);
CREATE INDEX releases_timeline ON releases (coalesce(released_at, created_at) DESC, id DESC);

UPDATE turns SET cost_source = 'reported' WHERE cost_usd > 0 AND cost_source IS NULL;

UPDATE step_dispatches SET cost_source = CASE
    WHEN EXISTS (SELECT 1 FROM turns AS t WHERE t.dispatch_id = step_dispatches.id AND t.cost_usd > 0) THEN 'reported'
    ELSE 'estimated'
  END
WHERE cost_usd > 0 AND cost_source IS NULL;

UPDATE step_dispatches SET
  input_tokens = coalesce((SELECT sum(input_tokens) FROM turns WHERE dispatch_id = step_dispatches.id), 0),
  output_tokens = coalesce((SELECT sum(output_tokens) FROM turns WHERE dispatch_id = step_dispatches.id), 0),
  cache_read_tokens = coalesce((SELECT sum(cache_read_tokens) FROM turns WHERE dispatch_id = step_dispatches.id), 0),
  cache_write_tokens = coalesce((SELECT sum(cache_write_tokens) FROM turns WHERE dispatch_id = step_dispatches.id), 0),
  thought_tokens = coalesce((SELECT sum(thought_tokens) FROM turns WHERE dispatch_id = step_dispatches.id), 0),
  active_ms = CASE WHEN active_ms = 0
    THEN coalesce((SELECT sum(active_ms) FROM turns WHERE dispatch_id = step_dispatches.id), 0) ELSE active_ms END,
  wait_ms = CASE WHEN wait_ms = 0
    THEN coalesce((SELECT sum(wait_ms) FROM turns WHERE dispatch_id = step_dispatches.id), 0) ELSE wait_ms END
WHERE ended_at IS NOT NULL
  AND input_tokens = 0 AND output_tokens = 0 AND cache_read_tokens = 0
  AND EXISTS (SELECT 1 FROM turns AS t WHERE t.dispatch_id = step_dispatches.id
    AND (t.input_tokens > 0 OR t.output_tokens > 0 OR t.cache_read_tokens > 0));
`;
