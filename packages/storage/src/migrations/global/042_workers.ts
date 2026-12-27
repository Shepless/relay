// global.db 042: the remote worker machines paired with this host, which projects each may work for, and how each project
// routes its work. A credential is kept only as its SHA-256 (the CHECK refuses anything else). A one-time pairing code
// lives in the server's memory, never here. Forward-only: once shipped, never edited.
export default `
CREATE TABLE workers (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL CHECK (name <> ''),
  credential_hash   TEXT NOT NULL UNIQUE CHECK (length(credential_hash) = 64 AND credential_hash NOT GLOB '*[^0-9a-f]*'),
  status            TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('offline', 'online', 'revoked')),
  capabilities_json TEXT CHECK (json_valid(capabilities_json)),
  created_at        INTEGER NOT NULL,
  last_seen_at      INTEGER
) STRICT;

CREATE TABLE worker_projects (
  worker_id  TEXT NOT NULL REFERENCES workers (id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  PRIMARY KEY (worker_id, project_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX worker_projects_project ON worker_projects (project_id);

ALTER TABLE projects ADD COLUMN remote_mode TEXT NOT NULL DEFAULT 'local' CHECK (remote_mode IN ('local', 'prefer_remote', 'remote_only'));
ALTER TABLE projects ADD COLUMN remote_needs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(remote_needs_json));
`;
