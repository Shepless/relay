// global.db 048: a step may run up to three models at once, so `parallel_reviewers` (NULL or 1..2) becomes
// `parallel_models` (NULL or 1..3), same meaning, wider range. A thinking workflow's step that carried 2 was never run
// in parallel (only delivery review steps were), so it resets to 1 rather than quietly starting to cost twice as much.
// Added and dropped in place, so step ids, order and model slots keep their rows. Forward-only: once shipped, never edited.
export default `
ALTER TABLE workflow_steps ADD COLUMN parallel_models INTEGER CHECK (parallel_models IN (1, 2, 3));
UPDATE workflow_steps SET parallel_models = CASE
  WHEN parallel_reviewers IS NULL THEN NULL
  WHEN workflow_id IN (SELECT id FROM workflows WHERE kind = 'thinking') THEN 1
  ELSE parallel_reviewers END;
ALTER TABLE workflow_steps DROP COLUMN parallel_reviewers;
`;
