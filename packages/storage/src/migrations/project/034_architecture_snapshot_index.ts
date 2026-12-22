// project.db 034: window-scoped snapshot index and `finding_count` tracking on `architecture_snapshots`.
//   - `finding_count` records total findings in the snapshot so sparkline history tracks `findingCount` alongside
//     `troubleCount` without parsing snapshot JSON.
//   - `architecture_snapshots_window_scanned` orders by `(window_days, scanned_at DESC, id DESC)` so latest-snapshot,
//     history, and pruning queries seek strictly within one window with zero cross-window `SCAN`.
// Forward-only: never edited.
export default `
ALTER TABLE architecture_snapshots ADD COLUMN finding_count INTEGER NOT NULL DEFAULT 0 CHECK (finding_count >= 0);
UPDATE architecture_snapshots
  SET finding_count = CASE
    WHEN json_type(snapshot_json, '$.findings') = 'array' THEN json_array_length(snapshot_json, '$.findings')
    ELSE 0
  END;
CREATE INDEX architecture_snapshots_window_scanned ON architecture_snapshots (window_days, scanned_at DESC, id DESC);
`;
