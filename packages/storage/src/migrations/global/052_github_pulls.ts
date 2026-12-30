// One row per Relay-managed pull request, host-wide, so the server can watch every project without waking its engine.
// A fingerprint is an opaque digest of what the owner would be alerted about; an alert shows while its fingerprint
// differs from the dismissed one. Resolved rows linger (resolved_at) for the recent-history list, then are pruned.
export default `
CREATE TABLE github_pulls (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_kind TEXT NOT NULL CHECK (pr_kind IN ('slice', 'milestone')),
  local_id TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  branch TEXT NOT NULL,
  head_sha TEXT,
  ci_fingerprint TEXT,
  ci_dismissed TEXT,
  review_fingerprint TEXT,
  review_dismissed TEXT,
  conflict_fingerprint TEXT,
  conflict_dismissed TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  last_checked_at INTEGER,
  next_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  PRIMARY KEY (project_id, pr_number)
) STRICT;
CREATE INDEX github_pulls_due ON github_pulls (next_at, project_id, pr_number) WHERE resolved_at IS NULL;
CREATE INDEX github_pulls_resolved ON github_pulls (resolved_at) WHERE resolved_at IS NOT NULL;
`;
