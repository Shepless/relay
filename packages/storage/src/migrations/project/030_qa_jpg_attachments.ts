// project.db 030: a Visual QA annotation screenshot is a JPEG (`qa/annotate-<n>.jpg`), which 025's path CHECK refused.
//   - SQLite cannot widen a CHECK in place, so `record_attachments` is rebuilt exactly as 025 left it, with `qa/?*.jpg`
//     allowed beside `qa/?*.png`; every row keeps its id, owner, path and note, and the three indexes are recreated.
// Forward-only: never edited.
export default `
CREATE TABLE record_attachments_next (
  id INTEGER PRIMARY KEY,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE CASCADE,
  slice_id TEXT REFERENCES slices (id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (
    (path GLOB 'docs/?*.md' OR path GLOB 'designs/?*.html' OR path GLOB 'reports/?*.md' OR path GLOB 'qa/?*.png' OR path GLOB 'qa/?*.jpg'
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
`;
