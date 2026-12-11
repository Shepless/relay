// global.db 019: the `midnight` surface tint and the highlight accent presets are retired (the accent is now one fixed
// colour). A host still on `midnight` falls back to `original`; `highlight` has no index, CHECK or reference, so a plain
// DROP COLUMN keeps the rest of the settings row. Forward-only: once shipped, never edited.
export default `
UPDATE settings SET theme = 'original' WHERE theme NOT IN ('original', 'graphite', 'carbon');
ALTER TABLE settings DROP COLUMN highlight;
`;
