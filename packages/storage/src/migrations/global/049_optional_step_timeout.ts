// Replace only the column so model slots stay attached to their step ids.
export default `
ALTER TABLE workflow_steps ADD COLUMN timeout_ms_next INTEGER CHECK (timeout_ms_next IS NULL OR timeout_ms_next > 0);
UPDATE workflow_steps SET timeout_ms_next = timeout_ms WHERE step_type NOT IN ('agent', 'review', 'repair');
UPDATE workflow_steps SET idle_timeout_ms = 1200000
  WHERE step_type IN ('agent', 'review', 'repair') AND idle_timeout_ms < 1200000;
ALTER TABLE workflow_steps DROP COLUMN timeout_ms;
ALTER TABLE workflow_steps RENAME COLUMN timeout_ms_next TO timeout_ms;
`;
