// global.db 026: how this host listens and who may reach it, in its own singleton row so the sealed token and cookie
// secret never ride the `settings` row the engines receive. The CHECK is the fail-closed guard: a network listener
// needs token or Cloudflare auth. A host that already holds a project or subscription is stamped as onboarded, so an
// upgrade never meets the first-run wizard; a fresh file stays NULL. Forward-only: once shipped, never edited.
export default `
CREATE TABLE host_access (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  listen_mode TEXT NOT NULL DEFAULT 'local' CHECK (listen_mode IN ('local', 'network')),
  port INTEGER NOT NULL DEFAULT 4170 CHECK (port BETWEEN 1 AND 65535),
  auth_mode TEXT NOT NULL DEFAULT 'local' CHECK (auth_mode IN ('local', 'token', 'cloudflare')),
  token_blob BLOB,
  token_key_version INTEGER,
  token_hint TEXT,
  token_generation INTEGER NOT NULL DEFAULT 1 CHECK (token_generation >= 1),
  cookie_secret_blob BLOB,
  cookie_secret_key_version INTEGER,
  cf_team_domain TEXT,
  cf_audience_csv TEXT,
  cf_allowed_emails_csv TEXT,
  preview_domain TEXT,
  onboarding_dismissed_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0,
  CHECK (listen_mode = 'local' OR auth_mode IN ('token', 'cloudflare'))
) STRICT;

INSERT INTO host_access (id, onboarding_dismissed_at)
VALUES (
  1,
  CASE
    WHEN (SELECT count(*) FROM projects) > 0 OR (SELECT count(*) FROM subscriptions) > 0
    THEN CAST(strftime('%s', 'now') AS INTEGER) * 1000
    ELSE NULL
  END
);
`;
