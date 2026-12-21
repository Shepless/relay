// project.db 032: zero-token architecture scan snapshots (`architecture_snapshots`) and owner "Keep as-is"
// suppressions (`architecture_suppressions`).
//   - `architecture_snapshots` stores commit-stamped, window-scoped structural health summaries and the full
//     snapshot JSON for fast reads and trend sparklines without re-scanning on page open.
//   - `architecture_snapshots_scanned_at` orders by `(scanned_at DESC, id DESC)` so latest-snapshot and trend queries
//     never scan or sort.
//   - `architecture_suppressions` tracks findings the owner marked "Keep as-is" (1) or un-suppressed (0), keyed by a
//     stable `finding_key`.
// Forward-only: never edited.
export default `
CREATE TABLE architecture_snapshots (
  id TEXT PRIMARY KEY CHECK (length(trim(id)) > 0),
  commit_sha TEXT,
  window_days INTEGER NOT NULL DEFAULT 30 CHECK (window_days > 0),
  file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  health_pct INTEGER NOT NULL DEFAULT 100 CHECK (health_pct >= 0 AND health_pct <= 100),
  watch_pct INTEGER NOT NULL DEFAULT 0 CHECK (watch_pct >= 0 AND watch_pct <= 100),
  trouble_pct INTEGER NOT NULL DEFAULT 0 CHECK (trouble_pct >= 0 AND trouble_pct <= 100),
  trouble_count INTEGER NOT NULL DEFAULT 0 CHECK (trouble_count >= 0),
  watch_count INTEGER NOT NULL DEFAULT 0 CHECK (watch_count >= 0),
  cycle_count INTEGER NOT NULL DEFAULT 0 CHECK (cycle_count >= 0),
  outdated_doc_count INTEGER NOT NULL DEFAULT 0 CHECK (outdated_doc_count >= 0),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  scanned_at INTEGER NOT NULL CHECK (scanned_at >= 0)
) STRICT;
CREATE INDEX architecture_snapshots_scanned_at ON architecture_snapshots (scanned_at DESC, id DESC);

CREATE TABLE architecture_suppressions (
  finding_key TEXT PRIMARY KEY CHECK (length(trim(finding_key)) > 0),
  kept_as_is INTEGER NOT NULL DEFAULT 1 CHECK (kept_as_is IN (0, 1)),
  note TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;
`;
