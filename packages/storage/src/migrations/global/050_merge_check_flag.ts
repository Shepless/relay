// check_before_merge: NULL = on (default), 0 = off, 1 = explicitly on. A merge step now runs the checks, so its limit
// must cover the project-check step it replaces; an uncapped enabled check leaves the merge uncapped.
export default `
ALTER TABLE workflow_steps ADD COLUMN check_before_merge INTEGER CHECK (check_before_merge IN (0, 1));
UPDATE workflow_steps SET timeout_ms = CASE
    WHEN EXISTS (SELECT 1 FROM workflow_steps AS c WHERE c.workflow_id = workflow_steps.workflow_id
      AND c.adapter = 'project-check' AND c.enabled = 1 AND c.timeout_ms IS NULL) THEN NULL
    ELSE MAX(timeout_ms, 1200000, COALESCE((SELECT MAX(c.timeout_ms) FROM workflow_steps AS c
      WHERE c.workflow_id = workflow_steps.workflow_id AND c.adapter = 'project-check'), 0))
  END
  WHERE step_type = 'merge' AND timeout_ms IS NOT NULL
    AND workflow_id IN (SELECT id FROM workflows WHERE kind = 'delivery');
UPDATE workflow_steps SET step_name = step_name || '_step' WHERE step_name IN ('check_repair', 'post_rebase_repair');
`;
