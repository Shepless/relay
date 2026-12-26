// project.db 040: a standalone quick task is a slice with no milestone, so `slices.milestone_id` becomes nullable. SQLite
// cannot relax NOT NULL in place, so `slices` is rebuilt with every column, check and index as it stood after 039; the
// migration runs with foreign keys off (`disableForeignKeys`) so dropping it cascades into none of the tables that
// reference it, and the runner's `PRAGMA foreign_key_check` proves nothing dangles. Forward-only: never edited.
const COLUMNS = `id, milestone_id, title, position, slice_kind, state, current_step, hold_kind, hold_reason, release_id, revision,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thought_tokens, cost_usd, active_ms, wait_ms, held_ms,
  created_at, updated_at, spec_markdown, lanes_json, workflow_slug, hold_code, hold_message, hold_since, hold_detail_json,
  queued_seq, landed_from, landed_to, landed_paths_json, queued_by_session_id, delivery_branch, pr_number, pr_url, pr_state,
  landed_branch`;

export default `
CREATE TABLE slices_next (
  id TEXT PRIMARY KEY,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (title <> ''),
  position INTEGER NOT NULL,
  slice_kind TEXT NOT NULL DEFAULT 'feature',
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released')),
  current_step TEXT,
  hold_kind TEXT,
  hold_reason TEXT,
  release_id TEXT REFERENCES releases (id) ON DELETE SET NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  wait_ms INTEGER NOT NULL DEFAULT 0,
  held_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  spec_markdown TEXT NOT NULL DEFAULT '',
  lanes_json TEXT NOT NULL DEFAULT '[]',
  workflow_slug TEXT CHECK (workflow_slug IS NULL OR workflow_slug <> ''),
  hold_code TEXT,
  hold_message TEXT,
  hold_since INTEGER,
  hold_detail_json TEXT CHECK (
    (hold_code IS NULL AND hold_message IS NULL AND hold_since IS NULL AND hold_detail_json IS NULL)
    OR (hold_code IS NOT NULL AND hold_code IN ('waiting_owner', 'owner_requested', 'needs_decision', 'no_model', 'no_reviewer',
        'escalation_exhausted', 'check_did_not_run', 'merge_failed', 'quota', 'baseline_failing', 'stopped')
      AND hold_message IS NOT NULL AND hold_message <> '' AND hold_since IS NOT NULL
      AND (hold_detail_json IS NULL OR json_valid(hold_detail_json)))
  ),
  queued_seq INTEGER,
  landed_from TEXT,
  landed_to TEXT,
  landed_paths_json TEXT,
  queued_by_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  delivery_branch TEXT,
  pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1),
  pr_url TEXT,
  pr_state TEXT CHECK (pr_state IS NULL OR pr_state IN ('open', 'merged', 'closed')),
  landed_branch TEXT,
  CHECK (hold_kind IS NOT NULL OR hold_reason IS NULL)
) STRICT;
INSERT INTO slices_next (${COLUMNS}) SELECT ${COLUMNS} FROM slices;
DROP TABLE slices;
ALTER TABLE slices_next RENAME TO slices;
CREATE INDEX slices_milestone ON slices (milestone_id, position);
CREATE INDEX slices_release ON slices (release_id);
CREATE INDEX slices_active ON slices (state, hold_code, updated_at);
CREATE INDEX slices_held ON slices (hold_code, updated_at) WHERE hold_code IS NOT NULL;
CREATE INDEX slices_queued_order ON slices (state, queued_seq, updated_at) WHERE state = 'queued' AND hold_code IS NULL;
CREATE INDEX slices_queued_by ON slices (queued_by_session_id);
CREATE INDEX slices_done_recent ON slices (updated_at DESC, id DESC) WHERE state IN ('completed', 'released');
CREATE INDEX slices_unreleased_completed ON slices (milestone_id, position, id) WHERE state = 'completed' AND release_id IS NULL;
CREATE INDEX slices_open_pr ON slices (pr_number) WHERE pr_state = 'open';
CREATE INDEX owned_live_slices ON slices (queued_by_session_id, id)
  WHERE state IN ('queued', 'active', 'completed') OR hold_code IS NOT NULL;
CREATE INDEX slices_standalone ON slices (updated_at DESC, id DESC) WHERE milestone_id IS NULL;
`;
