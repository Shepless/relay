// A run keeps the workflow snapshot it started on in runs.pipeline_json. The review-only `parallelReviewers` step field
// became `parallelModels`; open runs are rewritten so they keep their two-reviewer behaviour. Forward-only.
export default `
UPDATE runs SET pipeline_json = replace(pipeline_json, '"parallelReviewers"', '"parallelModels"')
  WHERE pipeline_json LIKE '%"parallelReviewers"%' AND json_valid(pipeline_json) AND ended_at IS NULL;
`;
