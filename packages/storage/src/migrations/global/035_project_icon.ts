// global.db 035: `projects.icon_version` and `icon_mime` describe a custom icon whose bytes the host keeps in
// `<home>/project-icons/<projectId>` (both null: none). Forward-only: once shipped, never edited.
export default `
ALTER TABLE projects ADD COLUMN icon_version TEXT CHECK (icon_version IS NULL OR icon_version <> '');
ALTER TABLE projects ADD COLUMN icon_mime TEXT CHECK (icon_mime IS NULL OR icon_mime <> '');
`;
