// project.db 025: one table of attachments for all 5 project file kinds, and a retention window for unlinked files.
//   - `record_attachments` now also takes a Living Doc (`docs/*.md`) and an upload (`uploads/*`, never a `.relay-media`
//     sidecar). SQLite cannot widen a CHECK in place, so the table is rebuilt; every row keeps its id, owner, path and note.
//   - The path CHECK is otherwise 022's: one visible file directly in its kind's folder, no backslash, at most 220 chars.
//   - `record_attachments_path` lets a file be found, listed in path order and detached by path without a scan.
//   - `file_retention_days` is how long an unlinked screenshot or upload is kept before auto-clean; NULL is Off.
// Forward-only: never edited.
export default `
CREATE TABLE record_attachments_next (
  id INTEGER PRIMARY KEY,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE CASCADE,
  slice_id TEXT REFERENCES slices (id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (
    (path GLOB 'docs/?*.md' OR path GLOB 'designs/?*.html' OR path GLOB 'reports/?*.md' OR path GLOB 'qa/?*.png'
      OR (path GLOB 'uploads/?*' AND path NOT GLOB 'uploads/*.relay-media'))
    AND instr(substr(path, instr(path, '/') + 1), '/') = 0
    AND substr(path, instr(path, '/') + 1, 1) <> '.'
    AND instr(path, char(92)) = 0
    AND length(path) <= 220),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 280),
  created_at INTEGER NOT NULL,
  CHECK ((milestone_id IS NULL) <> (slice_id IS NULL))
) STRICT;
INSERT INTO record_attachments_next (id, milestone_id, slice_id, path, note, created_at)
  SELECT id, milestone_id, slice_id, path, note, created_at FROM record_attachments;
DROP TABLE record_attachments;
ALTER TABLE record_attachments_next RENAME TO record_attachments;
CREATE UNIQUE INDEX record_attachments_milestone ON record_attachments (milestone_id, path);
CREATE UNIQUE INDEX record_attachments_slice ON record_attachments (slice_id, path);
CREATE INDEX record_attachments_path ON record_attachments (path);

ALTER TABLE project_settings ADD COLUMN file_retention_days INTEGER DEFAULT 30
  CHECK (file_retention_days IS NULL OR file_retention_days >= 1);
`;
