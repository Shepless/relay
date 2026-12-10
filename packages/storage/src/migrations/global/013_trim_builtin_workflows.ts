// global.db 013: `spike` and `security_audit` stop being built-in workflows. A host that never touched them loses the
// shipped rows (their steps and auto-seeded models go with them by ON DELETE CASCADE); one that edited the workflow,
// any of its steps, or overrode it in a project keeps every row, now an ordinary owner-managed workflow (built_in = 0).
// "Untouched" is compared against exactly what the templates shipped, models excluded. Forward-only: never edited.
export default `
WITH shipped_workflows (slug, title, uses_worktree) AS (
  VALUES ('security_audit', 'Security Audit', 0), ('spike', 'Spike', 1)
), shipped_steps (slug, position, step_name, role, max_retries, timeout_ms, idle_timeout_ms, output) AS (
  VALUES ('security_audit', 0, 'audit', 'security', 1, 2700000, 600000, 'report'),
         ('spike', 0, 'work', 'researcher', 1, 5400000, 900000, 'code'),
         ('spike', 1, 'report', 'researcher', 1, 1800000, 600000, 'report')
)
DELETE FROM workflows
WHERE project_id IS NULL AND built_in = 1 AND kind = 'thinking' AND on_failure = 'pause_owner'
  AND (slug, title, uses_worktree) IN (SELECT slug, title, uses_worktree FROM shipped_workflows)
  AND NOT EXISTS (SELECT 1 FROM workflows AS o WHERE o.project_id IS NOT NULL AND o.slug = workflows.slug)
  AND (SELECT COUNT(*) FROM workflow_steps AS s WHERE s.workflow_id = workflows.id)
    = (SELECT COUNT(*) FROM shipped_steps AS d WHERE d.slug = workflows.slug)
  AND NOT EXISTS (
    SELECT 1 FROM shipped_steps AS d
    WHERE d.slug = workflows.slug AND NOT EXISTS (
      SELECT 1 FROM workflow_steps AS s
      WHERE s.workflow_id = workflows.id AND s.position = d.position AND s.step_name = d.step_name AND s.step_type = 'agent'
        AND s.role = d.role AND s.adapter IS NULL AND s.enabled = 1 AND s.max_retries = d.max_retries
        AND s.timeout_ms = d.timeout_ms AND s.idle_timeout_ms = d.idle_timeout_ms AND s.token_or_cost_cap IS NULL
        AND s.brief IS NULL AND (s.output IS NULL OR s.output = d.output)));

UPDATE workflows SET built_in = 0 WHERE built_in = 1 AND slug IN ('spike', 'security_audit');
`;
