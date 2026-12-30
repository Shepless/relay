// project.db 058: thin links from a slice or milestone to an item in GitHub, Jira or Confluence (the offline snapshot, if any,
// is a `reports/external_*.md` file named by `record_path`), plus the project's Work Source and GitHub alert settings. Forward-only.
export default `
CREATE TABLE external_links (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'jira', 'confluence')),
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pr_fix', 'ticket', 'page')),
  remote_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  url TEXT NOT NULL,
  title_cache TEXT NOT NULL,
  status_cache TEXT,
  record_path TEXT,
  slice_id TEXT REFERENCES slices(id) ON DELETE CASCADE,
  milestone_id TEXT REFERENCES milestones(id) ON DELETE CASCADE,
  pr_number INTEGER,
  pr_branch TEXT,
  pr_head_sha TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta_json)),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX external_links_slice ON external_links (slice_id);
CREATE INDEX external_links_milestone ON external_links (milestone_id);
CREATE UNIQUE INDEX external_links_record_path ON external_links (record_path) WHERE record_path IS NOT NULL;
CREATE INDEX external_links_remote ON external_links (provider, scope_id, kind, remote_id);

ALTER TABLE project_settings ADD COLUMN work_source TEXT NOT NULL DEFAULT 'local' CHECK (work_source IN ('local', 'github', 'jira'));
ALTER TABLE project_settings ADD COLUMN github_pr_alerts INTEGER NOT NULL DEFAULT 1 CHECK (github_pr_alerts IN (0, 1));
ALTER TABLE project_settings ADD COLUMN github_issue_filter_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(github_issue_filter_json));
`;
