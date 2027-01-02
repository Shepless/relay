// project.db 070: a check may carry a short name that workflow steps pick it by. Forward-only; existing checks stay unnamed.
export default `
ALTER TABLE project_checks ADD COLUMN name TEXT CHECK (name IS NULL OR length(trim(name)) > 0);
`;
