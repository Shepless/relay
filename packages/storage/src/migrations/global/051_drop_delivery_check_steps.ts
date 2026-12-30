// global.db 051: a delivery workflow checks inside its merge step, so the separate project-check step is dropped from the
// host's delivery workflows and every project's overrides, and the steps behind it close up so `position` stays 0..N-1.
// Thinking and release workflows (a release's verify step) are untouched. Forward-only: once shipped, never edited.
// `position` is CHECKed >= 0 and UNIQUE per workflow, so closing a gap lifts the rows far out of the way first.
const LIFT = 1_000_000;

export default `
DELETE FROM workflow_steps
WHERE step_type = 'command' AND adapter = 'project-check'
  AND workflow_id IN (SELECT id FROM workflows WHERE kind = 'delivery');

UPDATE workflow_steps SET position = position + ${LIFT}
WHERE workflow_id IN (SELECT id FROM workflows WHERE kind = 'delivery');

WITH ranked AS MATERIALIZED (
  SELECT id, row_number() OVER (PARTITION BY workflow_id ORDER BY position) - 1 AS position
  FROM workflow_steps WHERE position >= ${LIFT}
)
UPDATE workflow_steps SET position = (SELECT ranked.position FROM ranked WHERE ranked.id = workflow_steps.id)
WHERE position >= ${LIFT};
`;
