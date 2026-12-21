// global.db 032: `settings.notify_high_load` gates sustained high CPU/memory/disk load alerts (default on).
// Forward-only: once shipped, never edited.
export default `
ALTER TABLE settings ADD COLUMN notify_high_load INTEGER NOT NULL DEFAULT 1 CHECK (notify_high_load IN (0, 1));
`;
