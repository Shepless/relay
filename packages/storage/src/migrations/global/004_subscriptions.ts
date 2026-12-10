// global.db 004: first-class subscriptions separate from their child quota windows; retires the conflated
// usage_limits (one row per runner window). Forward-only: once shipped, never edited.
export default `
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY CHECK (id <> ''),
  label TEXT NOT NULL CHECK (label <> ''),
  provider_key TEXT NOT NULL CHECK (provider_key <> ''),
  launch_command TEXT NOT NULL CHECK (launch_command <> ''),
  launch_args_json TEXT NOT NULL DEFAULT '[]',
  launch_env_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'probing', 'updating', 'auth_required', 'error')),
  last_error TEXT,
  last_probed_at INTEGER,
  signed_in INTEGER NOT NULL DEFAULT 0 CHECK (signed_in IN (0, 1)),
  account_json TEXT,
  sign_in_command TEXT,
  auth_methods_json TEXT NOT NULL DEFAULT '[]',
  capabilities_json TEXT NOT NULL DEFAULT '{"loadSession":false,"resumeSession":false,"closeSession":false,"images":false,"steer":false,"additionalDirectories":false}',
  options_json TEXT NOT NULL DEFAULT '[]',
  version_current TEXT,
  version_available TEXT,
  version_package_name TEXT,
  version_update_kind TEXT NOT NULL DEFAULT 'own'
    CHECK (version_update_kind IN ('npm', 'uvx', 'cli', 'own')),
  version_trying TEXT,
  version_note_json TEXT,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX subscriptions_provider_key ON subscriptions (provider_key);
CREATE INDEX subscriptions_label ON subscriptions (label, id);

-- Child quota windows owned by a subscription. UNIQUE (subscription_id, window_key) indexes the FK.
CREATE TABLE subscription_quota_windows (
  id INTEGER PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES subscriptions (id) ON DELETE CASCADE,
  window_key TEXT NOT NULL CHECK (window_key <> ''),
  label TEXT NOT NULL CHECK (label <> ''),
  scope TEXT,
  used_percent REAL NOT NULL CHECK (used_percent >= 0),
  resets_at INTEGER,
  status TEXT,
  polled_at INTEGER NOT NULL,
  UNIQUE (subscription_id, window_key)
) STRICT;

-- One canonical subscription per runner the old rows named.
INSERT INTO subscriptions (
  id, label, provider_key, launch_command, launch_args_json,
  signed_in, sign_in_command, version_package_name, version_update_kind,
  created_at, updated_at
)
SELECT
  runner,
  CASE runner WHEN 'claude' THEN 'Claude Code' WHEN 'agy' THEN 'Antigravity' WHEN 'codex' THEN 'Codex' ELSE runner END,
  runner,
  CASE runner WHEN 'agy' THEN 'agy' WHEN 'claude' THEN 'npx' WHEN 'codex' THEN 'npx' ELSE runner END,
  CASE runner
    WHEN 'claude' THEN '["-y","@agentclientprotocol/claude-agent-acp"]'
    WHEN 'agy' THEN '["acp"]'
    WHEN 'codex' THEN '["-y","@zed-industries/codex-acp"]'
    ELSE '[]'
  END,
  MAX(signed_in),
  CASE runner WHEN 'claude' THEN 'claude' WHEN 'agy' THEN 'agy' WHEN 'codex' THEN 'codex login' ELSE NULL END,
  CASE runner
    WHEN 'claude' THEN '@agentclientprotocol/claude-agent-acp'
    WHEN 'agy' THEN 'agy'
    WHEN 'codex' THEN '@zed-industries/codex-acp'
    ELSE NULL
  END,
  CASE runner WHEN 'claude' THEN 'npm' WHEN 'agy' THEN 'cli' WHEN 'codex' THEN 'npm' ELSE 'own' END,
  COALESCE(MIN(polled_at), 0),
  COALESCE(MAX(polled_at), 0)
FROM usage_limits
GROUP BY runner;

-- Every recorded reading becomes a child window of its runner's subscription; the freshest wins on a repeated label.
INSERT INTO subscription_quota_windows (subscription_id, window_key, label, scope, used_percent, resets_at, status, polled_at)
SELECT
  runner,
  CASE WHEN trim(label) <> '' THEN trim(label) ELSE id END,
  CASE WHEN trim(label) <> '' THEN trim(label) ELSE 'Usage' END,
  CASE WHEN instr(trim(label), ' · ') > 1 THEN substr(trim(label), 1, instr(trim(label), ' · ') - 1) ELSE NULL END,
  used_percent,
  resets_at,
  NULL,
  COALESCE(polled_at, 0)
FROM usage_limits
WHERE used_percent IS NOT NULL
ORDER BY COALESCE(polled_at, 0) DESC
ON CONFLICT (subscription_id, window_key) DO NOTHING;

DROP TABLE usage_limits;
`;
