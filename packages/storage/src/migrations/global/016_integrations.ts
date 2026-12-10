// global.db 016: the host's connections to external integrations (`INTEGRATION_CATALOG` in `@relay-v3/contract`), and
// the one Relay's own self-update pulls with.
//   - Built-in integrations (`relay`, `local-docker`) need no row: only an external one the owner connects is stored.
//   - `secret_blob` is the sealed secret (the server encrypts it with the host key; `key_version` names that key), and
//     `secret_hint` its masked tail for display. Readers learn only whether a secret is held, never the blob.
//   - Removing a connection the self-update uses clears `settings.update_connection_id`, so updates fall back to
//     anonymous pulls rather than pointing at nothing.
// Forward-only: never edited.
export default `
CREATE TABLE integration_connections (
  id TEXT PRIMARY KEY,
  integration_key TEXT NOT NULL,
  label TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  secret_blob BLOB,
  secret_hint TEXT,
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  status TEXT NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'connected', 'error', 'needs_secret')),
  last_tested_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX integration_connections_key ON integration_connections (integration_key);

ALTER TABLE settings ADD COLUMN update_connection_id TEXT REFERENCES integration_connections (id) ON DELETE SET NULL;
CREATE INDEX settings_update_connection ON settings (update_connection_id);
`;
