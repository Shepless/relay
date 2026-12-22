// project.db 036: `legacy_relay_mode` decides whether Relay still reads a repository's legacy `.relay/rules.md` and
// `.relay/release.json`: only under `keep`. It starts `paused`, so old files never steer a project unasked.
// `onboarding_state_json` holds the first-run onboarding card's state (NULL until something is recorded).
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE project_settings ADD COLUMN legacy_relay_mode TEXT NOT NULL DEFAULT 'paused' CHECK (legacy_relay_mode IN ('paused', 'keep', 'migrated'));
ALTER TABLE project_settings ADD COLUMN onboarding_state_json TEXT CHECK (onboarding_state_json IS NULL OR json_valid(onboarding_state_json));
`;
