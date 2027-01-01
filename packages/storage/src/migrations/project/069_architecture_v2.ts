// Unified project architecture storage: owner finding decisions, durable AI review runs, and pinned-commit enrichments.
export default `
CREATE TABLE architecture_finding_decisions (
  finding_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('open', 'ignored')),
  reason TEXT,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE architecture_stage2_runs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run_id TEXT,
  commit_sha TEXT,
  state TEXT NOT NULL CHECK (state IN ('idle', 'running', 'paused', 'complete', 'unavailable', 'error')),
  phase TEXT CHECK (phase IS NULL OR phase IN ('modules', 'concerns', 'smells')),
  done INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at INTEGER,
  current_item TEXT,
  phases_json TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE architecture_module_roles (
  commit_sha TEXT NOT NULL,
  module_id TEXT NOT NULL,
  plain_role TEXT NOT NULL,
  subsystem TEXT,
  cohesion TEXT NOT NULL CHECK (cohesion IN ('clean', 'mixed', 'god')),
  evidence_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (commit_sha, module_id)
) STRICT;

CREATE TABLE architecture_concerns (
  commit_sha TEXT NOT NULL,
  concern_id TEXT NOT NULL,
  label TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('one_owner', 'split', 'bypassed', 'inconsistent')),
  summary TEXT NOT NULL,
  owner_box_ids_json TEXT NOT NULL,
  participating_box_ids_json TEXT NOT NULL,
  bypass_edge_ids_json TEXT NOT NULL,
  where_json TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK (provenance IN ('static', 'static+ai', 'ai')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (commit_sha, concern_id)
) STRICT;

CREATE TABLE architecture_finding_enrichments (
  commit_sha TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  why_it_matters TEXT,
  how_to_fix TEXT NOT NULL,
  verify TEXT,
  provenance TEXT NOT NULL CHECK (provenance IN ('static', 'static+ai', 'ai')),
  box_ids_json TEXT NOT NULL,
  edge_ids_json TEXT NOT NULL,
  where_json TEXT NOT NULL,
  suppressed_as_expected INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (commit_sha, finding_id)
) STRICT;

CREATE TABLE architecture_stage2_checkpoints (
  commit_sha TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  unit_kind TEXT NOT NULL CHECK (unit_kind IN ('modules', 'concerns', 'smells')),
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  run_id TEXT NOT NULL,
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (commit_sha, unit_key)
) STRICT;
`;
