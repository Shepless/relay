// global.db 044: the owner can pause a remote worker, so it takes no new jobs while those it runs finish.
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE workers ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1));
`;
