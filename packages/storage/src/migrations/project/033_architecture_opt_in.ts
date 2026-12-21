// project.db 033: `project_settings.architecture_enabled` makes the Architecture map opt-in per project.
// Projects that already have a snapshot are automatically opted in.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE project_settings ADD COLUMN architecture_enabled INTEGER NOT NULL DEFAULT 0 CHECK (architecture_enabled IN (0, 1));
UPDATE project_settings SET architecture_enabled = 1 WHERE id = 1 AND EXISTS (SELECT 1 FROM architecture_snapshots);
`;
