// global.db 031: `mcp_oauth.granted_at` is when the owner last signed in interactively. `obtained_at` moves on every background access-token
// rotation, so it cannot tell a new grant from a routine refresh. Existing rows start with their `obtained_at` (the best known grant time).
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE mcp_oauth ADD COLUMN granted_at INTEGER;
UPDATE mcp_oauth SET granted_at = obtained_at;
`;
