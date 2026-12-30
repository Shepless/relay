// Instant pull request alerts: host_access gains the server's public HTTPS address, and github_webhooks holds one row per
// repository (lower-case, like github_pulls) with the hook GitHub knows about and its sealed signing secret, so no separate
// secrets table or global rotation is needed. A registered or verified hook must have both its id and secret.
// Forward-only. Nothing references github_webhooks.
export default `
ALTER TABLE host_access ADD COLUMN public_url TEXT CHECK (public_url IS NULL OR public_url LIKE 'https://%');
CREATE TABLE github_webhooks (
  repo TEXT NOT NULL PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'registered', 'verified', 'blocked', 'removed')),
  problem TEXT,
  problem_detail TEXT,
  hook_id INTEGER,
  hook_url TEXT,
  secret_blob BLOB,
  secret_key_version INTEGER,
  last_response_code INTEGER,
  last_delivery_at INTEGER,
  last_sync_at INTEGER,
  next_sync_at INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  CHECK ((hook_id IS NULL) = (hook_url IS NULL)),
  CHECK ((secret_blob IS NULL) = (secret_key_version IS NULL)),
  CHECK (state NOT IN ('registered', 'verified') OR (hook_id IS NOT NULL AND secret_blob IS NOT NULL))
) STRICT;
CREATE INDEX github_webhooks_due ON github_webhooks (next_sync_at, repo) WHERE state <> 'removed';
CREATE INDEX github_webhooks_verified ON github_webhooks (repo) WHERE state = 'verified';
CREATE UNIQUE INDEX github_webhooks_hook ON github_webhooks (hook_id) WHERE hook_id IS NOT NULL;
`;
