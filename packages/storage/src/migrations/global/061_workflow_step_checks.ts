// global.db 061: the names of the project checks a Checks or merge step runs, as a JSON array. NULL (every existing step): all of them.
export default `
ALTER TABLE workflow_steps ADD COLUMN check_names_json TEXT CHECK (check_names_json IS NULL OR json_valid(check_names_json));
`;
