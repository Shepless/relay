// Lets a pull request be tracked without being a Relay slice or milestone (one the owner opened by hand, or took over), so
// pr_kind/local_id become optional together and adopted_at records an explicit takeover. Repository names are stored
// lower-case because GitHub treats them case-insensitively. github_project_repos says which repository each project watches
// (a row exists only while alerts are on) and since when, so older comments can be told from new ones.
// Forward-only. Nothing references github_pulls, so the rebuild needs no foreign-key pause.
export default `
CREATE TABLE github_pulls_next (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_kind TEXT CHECK (pr_kind IN ('slice', 'milestone')),
  local_id TEXT,
  adopted_at INTEGER,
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
  PRIMARY KEY (project_id, pr_number),
  CHECK ((pr_kind IS NULL) = (local_id IS NULL))
) STRICT;
INSERT INTO github_pulls_next (project_id, repo, pr_number, pr_kind, local_id, adopted_at, title, url, branch, head_sha,
  ci_fingerprint, ci_dismissed, review_fingerprint, review_dismissed, conflict_fingerprint, conflict_dismissed,
  summary_json, last_checked_at, next_at, failures, resolved_at)
SELECT project_id, lower(repo), pr_number, pr_kind, local_id, NULL, title, url, branch, head_sha,
  ci_fingerprint, ci_dismissed, review_fingerprint, review_dismissed, conflict_fingerprint, conflict_dismissed,
  summary_json, last_checked_at, next_at, failures, resolved_at FROM github_pulls;
DROP TABLE github_pulls;
ALTER TABLE github_pulls_next RENAME TO github_pulls;
CREATE INDEX github_pulls_due ON github_pulls (next_at, project_id, pr_number) WHERE resolved_at IS NULL;
CREATE INDEX github_pulls_resolved ON github_pulls (resolved_at) WHERE resolved_at IS NOT NULL;
CREATE INDEX github_pulls_repo ON github_pulls (repo, pr_number) WHERE resolved_at IS NULL;

CREATE TABLE github_project_repos (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  repo TEXT NOT NULL CHECK (repo <> ''),
  watched_since INTEGER NOT NULL
) STRICT;
CREATE INDEX github_project_repos_repo ON github_project_repos (repo, watched_since, project_id);
INSERT INTO github_project_repos (project_id, repo, watched_since)
SELECT project_id, min(repo), CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM github_pulls WHERE resolved_at IS NULL GROUP BY project_id;
`;
