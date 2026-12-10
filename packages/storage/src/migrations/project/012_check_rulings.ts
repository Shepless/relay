// project.db 012: who ruled an acceptance check met or not, when, and why: a reviewer's
// `verdict` ruling (its review step's name and reason) or a passing check proving the test-proved checks. Rows ruled before
// this keep NULLs. Forward-only: never edited.
export default `
ALTER TABLE acceptance_checks ADD COLUMN ruled_reason TEXT;
ALTER TABLE acceptance_checks ADD COLUMN ruled_by TEXT;
ALTER TABLE acceptance_checks ADD COLUMN ruled_at INTEGER;
`;
