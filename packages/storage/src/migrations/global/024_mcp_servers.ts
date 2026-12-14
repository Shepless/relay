export default `
-- global.db 024: external MCP servers (host-wide), their sealed values, OAuth state, and each project's opt-in.
-- Forward-only: once shipped, never edited.
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (name <> ''),
  -- the ACP server name agents see; never Relay's own
  slug TEXT NOT NULL CHECK (slug <> '' AND slug <> 'relay' AND slug NOT LIKE 'relay-%'),
  transport TEXT NOT NULL CHECK (transport IN ('http', 'stdio')),
  url TEXT,
  -- which HTTP flavour the last successful probe found
  http_kind TEXT NOT NULL DEFAULT 'http' CHECK (http_kind IN ('http', 'sse')),
  auth_mode TEXT NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'oauth', 'headers')),
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]',
  default_scope TEXT NOT NULL DEFAULT 'lead_and_playbooks' CHECK (default_scope IN ('lead_and_playbooks', 'all_agents')),
  status TEXT NOT NULL DEFAULT 'untested' CHECK (status IN ('untested', 'connected', 'error')),
  tool_count INTEGER CHECK (tool_count IS NULL OR tool_count >= 0),
  tool_names_json TEXT NOT NULL DEFAULT '[]',
  last_tested_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((transport = 'http' AND url IS NOT NULL AND command IS NULL)
      OR (transport = 'stdio' AND command IS NOT NULL AND url IS NULL AND auth_mode = 'none'))
) STRICT;
CREATE UNIQUE INDEX mcp_servers_slug ON mcp_servers (slug);

CREATE TABLE mcp_server_secrets (
  server_id TEXT NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('header', 'env', 'oauth')),
  -- header name, env name, or 'access_token' | 'refresh_token' | 'client_secret'
  key TEXT NOT NULL CHECK (key <> ''),
  secret_blob BLOB NOT NULL,
  secret_hint TEXT NOT NULL CHECK (secret_hint <> ''),
  -- 0: the owner left the row unlocked, so its value may be read back in the sheet (never for kind 'oauth')
  sealed INTEGER NOT NULL DEFAULT 1 CHECK (sealed IN (0, 1) AND (kind <> 'oauth' OR sealed = 1)),
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, kind, key)
) STRICT;

CREATE TABLE mcp_oauth (
  server_id TEXT PRIMARY KEY REFERENCES mcp_servers (id) ON DELETE CASCADE,
  auth_status TEXT NOT NULL CHECK (auth_status IN ('connected', 'auth_required', 'error')),
  issuer TEXT,
  authorization_endpoint TEXT,
  token_endpoint TEXT,
  registration_endpoint TEXT,
  resource TEXT,
  client_id TEXT,
  client_registration TEXT CHECK (client_registration IN ('dynamic', 'manual')),
  -- a dynamic registration is bound to this; a sign-in from another origin registers again
  redirect_uri TEXT,
  scope TEXT,
  obtained_at INTEGER,
  expires_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

-- A row is the opt-in: no row, not enabled.
CREATE TABLE project_mcp_servers (
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  server_id TEXT NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('lead_and_playbooks', 'all_agents')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, server_id)
) STRICT;
CREATE INDEX project_mcp_servers_server ON project_mcp_servers (server_id);
`;
