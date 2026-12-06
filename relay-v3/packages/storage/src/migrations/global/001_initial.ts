// global.db 001: the host-wide control plane relay-server alone owns. Forward-only: once shipped, never edited.
// Value sets the contract already enforces at the RPC boundary (themes, runners, efforts, preview states) are not
// repeated as CHECKs here, so a value the contract adds needs no table rebuild.
export default `
-- Times are epoch milliseconds; flags are 0 or 1.

-- Each project Relay manages, with the summary /all shows without waking its engine: relay-server writes it from the
-- engine's sync.summary and seeds it (title = name, counts 0) when the project is added.
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (name <> ''),
  path TEXT NOT NULL UNIQUE,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  title TEXT NOT NULL,
  active_count INTEGER NOT NULL DEFAULT 0 CHECK (active_count >= 0),
  queued_count INTEGER NOT NULL DEFAULT 0 CHECK (queued_count >= 0),
  needs_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_count >= 0),
  release_ready_count INTEGER NOT NULL DEFAULT 0 CHECK (release_ready_count >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX projects_position ON projects (position, id);

-- Each runner subscription and the usage the quota poller last read for it.
CREATE TABLE usage_limits (
  id TEXT PRIMARY KEY,
  runner TEXT NOT NULL CHECK (runner <> ''),
  label TEXT NOT NULL,
  signed_in INTEGER NOT NULL DEFAULT 0 CHECK (signed_in IN (0, 1)),
  used_percent REAL CHECK (used_percent >= 0),
  resets_at INTEGER,
  polled_at INTEGER
) STRICT;

-- The ordered "tool/model" entries of each autonomous model tier.
CREATE TABLE model_pools (
  id INTEGER PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier <> ''),
  position INTEGER NOT NULL CHECK (position >= 0),
  entry TEXT NOT NULL CHECK (entry <> ''),
  UNIQUE (tier, position)
) STRICT;

-- Global agent definitions: the built-in roles and the owner's own.
CREATE TABLE agents (
  name TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role <> ''),
  instructions TEXT NOT NULL,
  custom INTEGER NOT NULL DEFAULT 0 CHECK (custom IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;

-- Host-wide concurrency: one row per live holder of a slot in a scope; a row past expires_at holds nothing.
CREATE TABLE concurrency_leases (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope <> ''),
  holder TEXT NOT NULL CHECK (holder <> ''),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > acquired_at),
  UNIQUE (scope, holder)
) STRICT;
CREATE INDEX concurrency_leases_scope_expiry ON concurrency_leases (scope, expires_at);
CREATE INDEX concurrency_leases_project ON concurrency_leases (project_id);

-- Relay's own settings: exactly one typed row.
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  theme TEXT NOT NULL DEFAULT 'original',
  notify INTEGER NOT NULL DEFAULT 1 CHECK (notify IN (0, 1)),
  notify_questions INTEGER NOT NULL DEFAULT 1 CHECK (notify_questions IN (0, 1)),
  notify_failures INTEGER NOT NULL DEFAULT 1 CHECK (notify_failures IN (0, 1)),
  notify_usage_limit INTEGER NOT NULL DEFAULT 1 CHECK (notify_usage_limit IN (0, 1)),
  notify_release_ready INTEGER NOT NULL DEFAULT 1 CHECK (notify_release_ready IN (0, 1)),
  notify_milestone_released INTEGER NOT NULL DEFAULT 1 CHECK (notify_milestone_released IN (0, 1)),
  notify_slice_completed INTEGER NOT NULL DEFAULT 1 CHECK (notify_slice_completed IN (0, 1)),
  notify_update_available INTEGER NOT NULL DEFAULT 1 CHECK (notify_update_available IN (0, 1)),
  notify_preview_failed INTEGER NOT NULL DEFAULT 1 CHECK (notify_preview_failed IN (0, 1)),
  notify_lead_replied INTEGER NOT NULL DEFAULT 1 CHECK (notify_lead_replied IN (0, 1)),
  effort_fast TEXT,
  effort_standard TEXT,
  effort_deep TEXT
) STRICT;
INSERT INTO settings (id) VALUES (1);

-- Browsers subscribed to Web Push.
CREATE TABLE push_subscriptions (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- Each project's product preview; the partial index finds the running, unpinned ones idle auto-stop may stop.
CREATE TABLE previews (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'stopped',
  url TEXT,
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  recipe TEXT,
  last_active_at INTEGER
) STRICT;
CREATE INDEX previews_idle ON previews (last_active_at) WHERE state IN ('starting', 'running') AND pinned = 0;
`;
