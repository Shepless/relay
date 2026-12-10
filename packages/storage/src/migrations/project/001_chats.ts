// project.db 001, chat and mail tables. Part of a shipped migration: never edited.
import { FLAG, USAGE } from './001_columns';

export default `
-- ── Chats & mail ─────────────────────────────────────────────────────────────────────────────────────────────────

-- One agent conversation. external_thread_id is the runner's own id for it; at most one is the primary Lead chat.
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  agent_name TEXT NOT NULL CHECK (agent_name <> ''),
  runner_kind TEXT NOT NULL,
  model_id TEXT,
  effort TEXT,
  external_thread_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  ${FLAG('is_primary_lead')},
  draft_text TEXT NOT NULL DEFAULT '',
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  parent_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;
CREATE INDEX sessions_dispatch ON sessions (dispatch_id);
CREATE INDEX sessions_parent ON sessions (parent_session_id);
CREATE UNIQUE INDEX sessions_primary_lead ON sessions (is_primary_lead) WHERE is_primary_lead = 1;
CREATE INDEX sessions_open ON sessions (updated_at) WHERE ended_at IS NULL;

-- One prompt-and-answer exchange; dispatch_id attributes its cost to the step it ran for.
CREATE TABLE turns (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  dispatch_id TEXT REFERENCES step_dispatches (id) ON DELETE SET NULL,
  ordinal INTEGER NOT NULL,
  source TEXT NOT NULL,
  state TEXT NOT NULL,
  stop_reason TEXT,
  ${USAGE},
  context_used INTEGER,
  context_size INTEGER,
  telemetry_quality TEXT CHECK (telemetry_quality IN ('full', 'partial')),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  UNIQUE (session_id, ordinal)
) STRICT;
CREATE INDEX turns_dispatch ON turns (dispatch_id, ordinal);

-- The raw stream of a session; a payload too large to keep inline lives in blobs/ and is named by item_blobs.
CREATE TABLE items (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  turn_id INTEGER REFERENCES turns (id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  payload_json TEXT,
  ${FLAG('hidden')},
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (session_id, ordinal),
  UNIQUE (session_id, item_key)
) STRICT;
CREATE INDEX items_turn ON items (turn_id, ordinal);

-- Which blob holds an item's payload. The hash index lets a sweep find unreferenced blobs without reading items.
CREATE TABLE item_blobs (
  item_id INTEGER PRIMARY KEY REFERENCES items (id) ON DELETE CASCADE,
  hash TEXT NOT NULL CHECK (length(hash) = 64),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0)
) STRICT;
CREATE INDEX item_blobs_hash ON item_blobs (hash);

-- Messages between agents of a run; a system note has no sender session.
CREATE TABLE agent_mail (
  id INTEGER PRIMARY KEY,
  run_id TEXT REFERENCES runs (id) ON DELETE CASCADE,
  sender_session_id TEXT REFERENCES sessions (id) ON DELETE SET NULL,
  recipient_session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
) STRICT;
CREATE INDEX agent_mail_run ON agent_mail (run_id);
CREATE INDEX agent_mail_sender ON agent_mail (sender_session_id);
CREATE INDEX agent_mail_recipient ON agent_mail (recipient_session_id, id);
CREATE INDEX agent_mail_unread ON agent_mail (recipient_session_id, id) WHERE read_at IS NULL;
`;
