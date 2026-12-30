// project.db 057: checks moved into the merge step, so a delivery slice still in flight (queued or active, held or
// stopped) is upgraded off the legacy Test step. A slice standing on a `project-check` step moves to its next enabled
// model or gate step (read from the run's own snapshot before it is stripped); one on the legacy `rebase_repair` moves
// to `post_rebase_repair`. Its run copy (the run its pipeline_runtime points at) drops the Test step, and its merge step
// checks before merging with a time limit lifted to cover the old Test limit (unlimited stays unlimited). Completed and
// released slices, their runs, dispatches, holds and counters are not touched; release runs keep their own check step.
// Forward-only: never edited.
const IN_FLIGHT_RUNS = `SELECT p.run_id FROM pipeline_runtime AS p JOIN slices AS s ON s.id = p.slice_id JOIN runs AS r ON r.id = p.run_id
  WHERE s.state IN ('queued', 'active') AND r.release_id IS NULL AND json_valid(r.pipeline_json)`;
const TEST_STEPS = `json_each(runs.pipeline_json, '$.steps') WHERE json_extract(value, '$.adapter') = 'project-check'`;

export default `
-- 1. Slices standing on the legacy Test step move to the next enabled step that is not a command or a repair.
UPDATE slices SET current_step = coalesce((
  SELECT json_extract(nxt.value, '$.step_name')
  FROM runs AS r, json_each(r.pipeline_json, '$.steps') AS cur, json_each(r.pipeline_json, '$.steps') AS nxt
  WHERE r.id = (SELECT run_id FROM pipeline_runtime WHERE slice_id = slices.id)
    AND json_extract(cur.value, '$.step_name') = slices.current_step AND json_extract(cur.value, '$.adapter') = 'project-check'
    AND nxt.key > cur.key AND json_extract(nxt.value, '$.enabled') = 1
    AND json_extract(nxt.value, '$.step_type') NOT IN ('command', 'repair')
  ORDER BY nxt.key LIMIT 1), current_step)
WHERE state IN ('queued', 'active') AND current_step IS NOT NULL AND id IN (SELECT slice_id FROM pipeline_runtime WHERE run_id IN (${IN_FLIGHT_RUNS}));

-- 2. The legacy merge repair is the post-rebase repair now.
UPDATE slices SET current_step = 'post_rebase_repair' WHERE state IN ('queued', 'active') AND current_step = 'rebase_repair';

-- 3. Run copies: drop the Test step, keep the order, and let the merge step check with a limit that covers the old one.
UPDATE runs SET pipeline_json = json_set(pipeline_json, '$.steps', json((
  SELECT json_group_array(json(CASE WHEN json_extract(v, '$.step_type') = 'merge' THEN json_set(v, '$.checkBeforeMerge', json('true'), '$.timeout_ms',
    CASE WHEN json_extract(v, '$.timeout_ms') IS NULL THEN NULL
      WHEN EXISTS (SELECT 1 FROM ${TEST_STEPS} AND json_extract(value, '$.enabled') = 1 AND json_extract(value, '$.timeout_ms') IS NULL) THEN NULL
      ELSE max(json_extract(v, '$.timeout_ms'), 1200000, coalesce((SELECT max(json_extract(value, '$.timeout_ms')) FROM ${TEST_STEPS} AND json_extract(value, '$.enabled') = 1), 0)) END)
    ELSE v END))
  FROM (SELECT value AS v FROM json_each(runs.pipeline_json, '$.steps') WHERE json_extract(value, '$.adapter') IS NOT 'project-check' ORDER BY key))))
WHERE id IN (${IN_FLIGHT_RUNS}) AND EXISTS (SELECT 1 FROM ${TEST_STEPS});
`;
