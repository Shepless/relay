// global.db 022: sealed per-subscription environment secrets (encrypted by the server with the host key; `secret_hint`
// is the masked tail for display) and updated default sign-in commands for untouched built-in subscriptions.
// Forward-only: once shipped, never edited.
export default `
CREATE TABLE subscription_secrets (
  subscription_id TEXT NOT NULL REFERENCES subscriptions (id) ON DELETE CASCADE,
  env_key TEXT NOT NULL CHECK (env_key <> ''),
  secret_blob BLOB NOT NULL,
  secret_hint TEXT NOT NULL CHECK (secret_hint <> ''),
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (subscription_id, env_key)
) STRICT;

UPDATE subscriptions SET sign_in_command = 'claude auth login'
  WHERE provider_key = 'claude' AND sign_in_command = 'claude';
UPDATE subscriptions SET sign_in_command = 'agy acp --login'
  WHERE provider_key = 'agy' AND sign_in_command = 'agy';
UPDATE subscriptions SET sign_in_command = 'codex login --device-auth'
  WHERE provider_key = 'codex' AND sign_in_command = 'codex login';
`;
