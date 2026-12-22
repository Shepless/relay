// project.db 036: `legacy_relay_mode` decides whether Relay still reads a repository's legacy `.relay/rules.md` and
// `.relay/release.json`: only under `keep`. A new project starts `paused`, so old files never steer it unasked. One already in
// use keeps reading them, as its rules and releases may rest on them: its first wake set `target_branch` (since 027), and
// one not woken since then has chats or slices.
// `onboarding_state_json` holds the first-run onboarding card's state (NULL until something is recorded).
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE project_settings ADD COLUMN legacy_relay_mode TEXT NOT NULL DEFAULT 'paused' CHECK (legacy_relay_mode IN ('paused', 'keep', 'migrated'));
ALTER TABLE project_settings ADD COLUMN onboarding_state_json TEXT CHECK (onboarding_state_json IS NULL OR json_valid(onboarding_state_json));
UPDATE project_settings SET legacy_relay_mode = 'keep'
  WHERE id = 1 AND (target_branch IS NOT NULL OR EXISTS (SELECT 1 FROM sessions) OR EXISTS (SELECT 1 FROM slices));
`;
