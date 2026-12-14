// global.db 027: host-wide daily token & cache burn ledger, maintained over IPC so System Settings -> Usage & Burn and
// /usage never wake cold project engines or open project.db. Forward-only: once shipped, never edited.
export default `
CREATE TABLE token_usage_daily (
  day_utc TEXT NOT NULL CHECK (length(day_utc) = 10),
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  subscription_id TEXT NOT NULL CHECK (subscription_id <> ''),
  runner TEXT NOT NULL CHECK (runner <> ''),
  model TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL CHECK (role IN ('lead', 'delivery', 'playbook', 'other')),
  turns INTEGER NOT NULL DEFAULT 0 CHECK (turns >= 0),
  input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  cache_denom_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_denom_tokens >= 0),
  output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  partial_turns INTEGER NOT NULL DEFAULT 0 CHECK (partial_turns >= 0),
  PRIMARY KEY (day_utc, project_id, subscription_id, runner, model, role)
) STRICT;
CREATE INDEX token_usage_daily_project ON token_usage_daily (project_id, day_utc);

-- Monotonic high-water mark per project: every terminal turn with id <= last_turn_id is already counted.
CREATE TABLE token_usage_watermarks (
  project_id TEXT PRIMARY KEY REFERENCES projects (id) ON DELETE CASCADE,
  last_turn_id INTEGER NOT NULL DEFAULT 0 CHECK (last_turn_id >= 0),
  updated_at INTEGER NOT NULL
) STRICT;

-- Turns above last_turn_id already counted while an older concurrent turn still ran; empty at rest.
CREATE TABLE token_usage_inflight_turns (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  turn_id INTEGER NOT NULL CHECK (turn_id >= 1),
  PRIMARY KEY (project_id, turn_id)
) STRICT;
`;
