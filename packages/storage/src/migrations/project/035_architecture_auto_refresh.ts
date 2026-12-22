// project.db 035: the daily AI refresh of the Architecture review. `architecture_auto_refresh` is the per-project toggle;
// `architecture_last_auto_refresh_at` is when the last one started, so merges can start at most one a day.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE project_settings ADD COLUMN architecture_auto_refresh INTEGER NOT NULL DEFAULT 1 CHECK (architecture_auto_refresh IN (0, 1));
ALTER TABLE project_settings ADD COLUMN architecture_last_auto_refresh_at INTEGER;
`;
