// project.db 001, roadmap and pipeline tables. Part of a shipped migration: never edited.
import { FLAG, SPLIT_TIME, USAGE } from './001_columns';

export default `
-- ── Roadmap ──────────────────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE milestones (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE,
  title TEXT NOT NULL CHECK (title <> ''),
  goal TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX milestones_position ON milestones (position, id);

-- One row per slice across plan and execution: where it stands, its rolled-up cost, and its plan. The unbounded plan
-- text comes last so reading the hot columns never walks its overflow pages.
CREATE TABLE slices (
  id TEXT PRIMARY KEY,
  milestone_id TEXT NOT NULL REFERENCES milestones (id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (title <> ''),
  position INTEGER NOT NULL,
  slice_kind TEXT NOT NULL DEFAULT 'feature',
  state TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'queued', 'active', 'awaiting_gate', 'completed', 'released')),
  current_step TEXT,
  hold_kind TEXT,
  hold_reason TEXT,
  release_id TEXT REFERENCES releases (id) ON DELETE SET NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  ${USAGE},
  ${SPLIT_TIME},
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  spec_markdown TEXT NOT NULL DEFAULT '',
  lanes_json TEXT NOT NULL DEFAULT '[]',
  CHECK (hold_kind IS NOT NULL OR hold_reason IS NULL)
) STRICT;
CREATE INDEX slices_milestone ON slices (milestone_id, position);
CREATE INDEX slices_release ON slices (release_id);
CREATE INDEX slices_active ON slices (state, updated_at) WHERE state IN ('queued', 'active', 'awaiting_gate');
CREATE INDEX slices_held ON slices (hold_kind) WHERE hold_kind IS NOT NULL;

CREATE TABLE slice_dependencies (
  slice_id TEXT NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
  depends_on_id TEXT NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
  PRIMARY KEY (slice_id, depends_on_id),
  CHECK (slice_id <> depends_on_id)
) STRICT;
CREATE INDEX slice_dependencies_depends_on ON slice_dependencies (depends_on_id);

-- A slice's task list (its plan), distinct from the step dispatches that execute it.
CREATE TABLE slice_checklist (
  id INTEGER PRIMARY KEY,
  slice_id TEXT NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text TEXT NOT NULL CHECK (text <> ''),
  ${FLAG('done')}
) STRICT;
CREATE INDEX slice_checklist_slice ON slice_checklist (slice_id, position);

-- What a slice must prove, by a key unique within it; check_runs records each attempt to prove it.
CREATE TABLE acceptance_checks (
  id INTEGER PRIMARY KEY,
  slice_id TEXT NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
  check_key TEXT NOT NULL CHECK (check_key <> ''),
  position INTEGER NOT NULL,
  text TEXT NOT NULL CHECK (text <> ''),
  proof TEXT NOT NULL DEFAULT 'tests',
  ${FLAG('met')},
  UNIQUE (slice_id, check_key)
) STRICT;
CREATE INDEX acceptance_checks_slice ON acceptance_checks (slice_id, position);

-- ── Pipeline ─────────────────────────────────────────────────────────────────────────────────────────────────────

-- One execution of a slice (or a Lead-delegated run with no slice), with the pipeline it was started on.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  slice_id TEXT REFERENCES slices (id) ON DELETE RESTRICT,
  lead_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  objective TEXT NOT NULL,
  pipeline_json TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX runs_slice ON runs (slice_id, created_at);
CREATE INDEX runs_lead_session ON runs (lead_session_id);
CREATE INDEX runs_open ON runs (created_at) WHERE ended_at IS NULL;

-- One attempt at one step of a run, on exactly one (runner, model, effort).
CREATE TABLE step_dispatches (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  step_name TEXT NOT NULL CHECK (step_name <> ''),
  step_type TEXT NOT NULL,
  role TEXT,
  attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  tier TEXT,
  runner_kind TEXT,
  model_id TEXT,
  effort TEXT,
  worktree_id TEXT REFERENCES worktrees (id) ON DELETE SET NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  last_error TEXT,
  ${USAGE},
  ${SPLIT_TIME},
  telemetry_quality TEXT CHECK (telemetry_quality IN ('full', 'partial')),
  config_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (run_id, step_name, attempt)
) STRICT;
CREATE INDEX step_dispatches_worktree ON step_dispatches (worktree_id);
CREATE INDEX step_dispatches_active ON step_dispatches (run_id, updated_at) WHERE ended_at IS NULL;

-- What the pipeline needs after a crash, one row per slice in flight: routes tried, retries, the replan, merge order.
CREATE TABLE pipeline_runtime (
  slice_id TEXT PRIMARY KEY REFERENCES slices (id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
  tried_routes_json TEXT NOT NULL DEFAULT '[]',
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  last_retry_at INTEGER,
  next_retry_at INTEGER,
  replan_dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  merge_queue_seq INTEGER,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX pipeline_runtime_run ON pipeline_runtime (run_id);
CREATE INDEX pipeline_runtime_replan ON pipeline_runtime (replan_dispatch_id);
CREATE UNIQUE INDEX pipeline_runtime_merge_queue ON pipeline_runtime (merge_queue_seq) WHERE merge_queue_seq IS NOT NULL;
CREATE INDEX pipeline_runtime_retry_due ON pipeline_runtime (next_retry_at) WHERE next_retry_at IS NOT NULL;

-- Append-only audit of every lifecycle move and step event, written in the same transaction as the move.
CREATE TABLE pipeline_events (
  id INTEGER PRIMARY KEY,
  slice_id TEXT NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind <> ''),
  from_state TEXT,
  to_state TEXT,
  actor TEXT NOT NULL DEFAULT 'relay',
  data_json TEXT,
  at INTEGER NOT NULL
) STRICT;
CREATE INDEX pipeline_events_slice ON pipeline_events (slice_id, id);
CREATE INDEX pipeline_events_run ON pipeline_events (run_id);
CREATE INDEX pipeline_events_dispatch ON pipeline_events (dispatch_id);
`;
