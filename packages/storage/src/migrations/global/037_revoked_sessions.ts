// global.db 037: sign-in cookies logged out before they expire, so they stay refused across a restart. `expires_at` is
// the cookie's own expiry in epoch seconds. Forward-only: once shipped, never edited.
export default `
CREATE TABLE revoked_sessions (
  session_id TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;
`;
