// project.db 001, git, check, release, knowledge and ops tables. Part of a shipped migration: never edited.

export default `
-- ── Git, checks & releases ───────────────────────────────────────────────────────────────────────────────────────

-- Build worktrees and pooled look clones; a removed one keeps its row for history, so a path is unique only among live ones.
CREATE TABLE worktrees (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('build', 'look')),
  path TEXT NOT NULL,
  branch TEXT,
  base_commit TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  removed_at INTEGER
) STRICT;
CREATE INDEX worktrees_run ON worktrees (run_id);
CREATE INDEX worktrees_live ON worktrees (kind, state) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX worktrees_live_path ON worktrees (path) WHERE removed_at IS NULL;

-- Each run of a check command (the project check, an acceptance proof, a baseline) and how it went; its output, when
-- kept, is a blob in blobs/ by output_hash.
CREATE TABLE check_runs (
  id INTEGER PRIMARY KEY,
  slice_id TEXT REFERENCES slices (id) ON DELETE CASCADE,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  acceptance_check_id INTEGER REFERENCES acceptance_checks (id) ON DELETE SET NULL,
  command TEXT NOT NULL,
  outcome TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 0 CHECK (passed >= 0),
  failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  output_hash TEXT CHECK (output_hash IS NULL OR length(output_hash) = 64),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX check_runs_slice ON check_runs (slice_id, id);
CREATE INDEX check_runs_dispatch ON check_runs (dispatch_id);
CREATE INDEX check_runs_acceptance ON check_runs (acceptance_check_id);
CREATE INDEX check_runs_output_hash ON check_runs (output_hash) WHERE output_hash IS NOT NULL;

-- Each file a turn changed; it outlives the turn's raw items.
CREATE TABLE file_changes (
  id INTEGER PRIMARY KEY,
  turn_id INTEGER NOT NULL REFERENCES turns (id) ON DELETE CASCADE,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  slice_id TEXT REFERENCES slices (id) ON DELETE SET NULL,
  path TEXT NOT NULL CHECK (path <> ''),
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  why TEXT,
  at INTEGER NOT NULL,
  UNIQUE (turn_id, path)
) STRICT;
CREATE INDEX file_changes_dispatch ON file_changes (dispatch_id);
CREATE INDEX file_changes_slice ON file_changes (slice_id, id);
CREATE INDEX file_changes_path ON file_changes (path);

-- A milestone's release; idempotency_key lets an interrupted release resume without repeating itself.
CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones (id) ON DELETE RESTRICT,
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
CREATE INDEX releases_milestone ON releases (milestone_id, created_at);
CREATE INDEX releases_open ON releases (updated_at) WHERE released_at IS NULL;

-- ── Knowledge & ops ──────────────────────────────────────────────────────────────────────────────────────────────

-- Which version of which pack a session was already given, so it is not sent twice.
CREATE TABLE knowledge_deliveries (
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  pack_name TEXT NOT NULL,
  pack_hash TEXT NOT NULL,
  delivered_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, pack_name, pack_hash)
) STRICT;

-- A question looked into for a milestone, numbered within it, with its answer once it has one.
CREATE TABLE investigations (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones (id) ON DELETE CASCADE,
  n INTEGER NOT NULL CHECK (n >= 1),
  question TEXT NOT NULL CHECK (question <> ''),
  mode TEXT NOT NULL,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  agent TEXT,
  answer TEXT,
  short_answer TEXT,
  report_path TEXT,
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  UNIQUE (milestone_id, n)
) STRICT;
CREATE INDEX investigations_dispatch ON investigations (dispatch_id);
CREATE INDEX investigations_open ON investigations (milestone_id) WHERE answered_at IS NULL;

-- A decision taken for a milestone, numbered within it, optionally answering an investigation.
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones (id) ON DELETE CASCADE,
  n INTEGER NOT NULL CHECK (n >= 1),
  sentence TEXT NOT NULL CHECK (sentence <> ''),
  reason TEXT NOT NULL,
  investigation_id TEXT REFERENCES investigations (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (milestone_id, n)
) STRICT;
CREATE INDEX decisions_investigation ON decisions (investigation_id);

-- What a worker proposes (a note, a knowledge change) for the project to take or leave.
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
) STRICT;
CREATE INDEX proposals_session ON proposals (session_id);
CREATE INDEX proposals_pending ON proposals (created_at) WHERE resolved_at IS NULL;

-- The project check as it stands on a base commit, so a build's failures are told apart from ones already there.
CREATE TABLE baselines (
  id INTEGER PRIMARY KEY,
  commit_id TEXT NOT NULL UNIQUE,
  check_run_id INTEGER REFERENCES check_runs (id) ON DELETE SET NULL,
  outcome TEXT NOT NULL,
  failures_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX baselines_check_run ON baselines (check_run_id);

-- Answers the owner gave once to stand for every later time the same question comes up.
CREATE TABLE standing_consents (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- Child processes alive now; a row is deleted when its process exits, so restart finds only what it must reap.
CREATE TABLE active_processes (
  pid INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  command TEXT NOT NULL,
  started_at INTEGER NOT NULL
) STRICT;
CREATE INDEX active_processes_dispatch ON active_processes (dispatch_id);
CREATE INDEX active_processes_session ON active_processes (session_id);

-- The project's own settings: exactly one typed row.
CREATE TABLE project_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  check_command TEXT,
  release_target TEXT,
  lead_runner TEXT,
  lead_model TEXT,
  lead_effort TEXT,
  worker_retention_days INTEGER NOT NULL DEFAULT 14 CHECK (worker_retention_days >= 1),
  inline_payload_max_bytes INTEGER NOT NULL DEFAULT 4096 CHECK (inline_payload_max_bytes > 0)
) STRICT;
INSERT INTO project_settings (id) VALUES (1);
`;
