// project.db 027: a release no longer needs a milestone (a train release ships every completed, unreleased slice), so
// `releases.milestone_id` becomes nullable (ON DELETE SET NULL). SQLite cannot relax NOT NULL in place, so `releases` is
// rebuilt; the migration runs with foreign keys off (`disableForeignKeys`) so dropping it does not null out
// `slices.release_id` / `runs.release_id`, and the runner's `PRAGMA foreign_key_check` proves nothing dangles. Also adds
// the per-project delivery and release policy, the slices' PR / landed branch tracking, and the milestones' branch / PR
// tracking. Existing settings carry over: merge_pull_requests -> 'pull_request', release_by_itself -> 'auto_on_milestone'.
// Forward-only: never edited.
export default `
CREATE TABLE releases_next (
  id TEXT PRIMARY KEY,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  target TEXT NOT NULL,
  state TEXT NOT NULL,
  version TEXT,
  notes TEXT NOT NULL DEFAULT '',
  commit_id TEXT,
  data_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  released_at INTEGER
) STRICT;
INSERT INTO releases_next (id, milestone_id, idempotency_key, title, target, state, version, notes, commit_id, data_json, created_at, updated_at, released_at)
  SELECT id, milestone_id, idempotency_key, title, target, state, version, notes, commit_id, data_json, created_at, updated_at, released_at FROM releases;
DROP TABLE releases;
ALTER TABLE releases_next RENAME TO releases;
CREATE INDEX releases_milestone ON releases (milestone_id, created_at);
CREATE INDEX releases_open ON releases (updated_at) WHERE released_at IS NULL;
CREATE INDEX releases_recent ON releases (released_at DESC, id DESC) WHERE released_at IS NOT NULL;
CREATE INDEX releases_timeline ON releases (coalesce(released_at, created_at) DESC, id DESC);

ALTER TABLE project_settings ADD COLUMN target_branch TEXT CHECK (target_branch IS NULL OR target_branch <> '');
ALTER TABLE project_settings ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'direct' CHECK (delivery_mode IN ('direct', 'pull_request', 'milestone_branch'));
ALTER TABLE project_settings ADD COLUMN pr_merge_mode TEXT NOT NULL DEFAULT 'manual' CHECK (pr_merge_mode IN ('manual', 'auto'));
ALTER TABLE project_settings ADD COLUMN milestone_merge_mode TEXT NOT NULL DEFAULT 'direct' CHECK (milestone_merge_mode IN ('direct', 'pull_request'));
ALTER TABLE project_settings ADD COLUMN release_policy TEXT NOT NULL DEFAULT 'manual' CHECK (release_policy IN ('manual', 'auto_on_milestone'));
UPDATE project_settings SET delivery_mode = 'pull_request' WHERE id = 1 AND merge_pull_requests = 1;
UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1 AND release_by_itself = 1;

ALTER TABLE slices ADD COLUMN delivery_branch TEXT;
ALTER TABLE slices ADD COLUMN pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1);
ALTER TABLE slices ADD COLUMN pr_url TEXT;
ALTER TABLE slices ADD COLUMN pr_state TEXT CHECK (pr_state IS NULL OR pr_state IN ('open', 'merged', 'closed'));
ALTER TABLE slices ADD COLUMN landed_branch TEXT;
CREATE INDEX slices_unreleased_completed ON slices (milestone_id, position, id) WHERE state = 'completed' AND release_id IS NULL;
CREATE INDEX slices_open_pr ON slices (pr_number) WHERE pr_state = 'open';

ALTER TABLE milestones ADD COLUMN branch_name TEXT;
ALTER TABLE milestones ADD COLUMN pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1);
ALTER TABLE milestones ADD COLUMN pr_url TEXT;
ALTER TABLE milestones ADD COLUMN pr_state TEXT CHECK (pr_state IS NULL OR pr_state IN ('open', 'merged', 'closed'));
`;
