// global.db 033: `projects.architecture_enabled` mirrors each project's opt-in flag from `sync.summary`
// so the sidebar and Cmd+K gate Architecture without waking cold engines.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE projects ADD COLUMN architecture_enabled INTEGER NOT NULL DEFAULT 0 CHECK (architecture_enabled IN (0, 1));
`;
