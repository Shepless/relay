// global.db 003: the highlight colour preset shown with the theme's surface tint ('tint' follows the tint's own
// highlight). Forward-only: never edited. As in 001, the value set the contract enforces is not repeated as a CHECK.
export default `
ALTER TABLE settings ADD COLUMN highlight TEXT NOT NULL DEFAULT 'tint';
`;
