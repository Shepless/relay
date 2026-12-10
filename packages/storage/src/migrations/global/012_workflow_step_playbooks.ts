// global.db 012: a model step's playbook — its `brief` (extra instructions its task carries) and the `output` it
// leaves behind — both nullable, so every stored workflow and override keeps working as it was. The built-in thinking
// workflows' steps (and overrides of them) get the outputs their templates now ship, only where none is set yet.
// As in 002, the value set the contract enforces (output kinds) is not repeated as a CHECK. Forward-only: never edited.
export default `
ALTER TABLE workflow_steps ADD COLUMN brief TEXT;
ALTER TABLE workflow_steps ADD COLUMN output TEXT;

UPDATE workflow_steps SET output = d.output
FROM (
  SELECT column1 AS slug, column2 AS step_name, column3 AS output FROM (VALUES
    ('research', 'investigate', 'report'),
    ('architecture', 'design', 'report'),
    ('ui_design', 'design', 'design'),
    ('security_audit', 'audit', 'report'),
    ('spike', 'work', 'code'),
    ('spike', 'report', 'report'))
) AS d
JOIN workflows AS w ON w.slug = d.slug AND w.built_in = 1 AND w.kind = 'thinking'
WHERE workflow_steps.workflow_id = w.id AND workflow_steps.step_name = d.step_name
  AND workflow_steps.step_type = 'agent' AND workflow_steps.output IS NULL;
`;
