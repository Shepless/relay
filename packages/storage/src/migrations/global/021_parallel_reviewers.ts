// global.db 021: a review step may run its top two models at once. `parallel_reviewers` is NULL (one reviewer, as every
// stored step was) or 2; the contract's validation keeps it to review steps. Forward-only: once shipped, never edited.
export default `
ALTER TABLE workflow_steps ADD COLUMN parallel_reviewers INTEGER CHECK (parallel_reviewers IN (1, 2));
`;
