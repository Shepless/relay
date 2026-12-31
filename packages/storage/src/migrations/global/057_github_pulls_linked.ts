export default `
CREATE INDEX github_pulls_linked ON github_pulls (project_id, repo, pr_number)
WHERE resolved_at IS NULL AND pr_kind IS NOT NULL;
`;
