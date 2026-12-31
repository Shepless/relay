export default `
CREATE INDEX github_pulls_active ON github_pulls (project_id, pr_number)
WHERE resolved_at IS NULL AND (
  (ci_fingerprint IS NOT NULL AND ci_fingerprint IS NOT ci_dismissed) OR
  (review_fingerprint IS NOT NULL AND review_fingerprint IS NOT review_dismissed) OR
  (conflict_fingerprint IS NOT NULL AND conflict_fingerprint IS NOT conflict_dismissed)
);
`;
