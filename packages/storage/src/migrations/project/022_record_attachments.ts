// project.db 022: records (`records/designs/*.html`, `records/reports/*.md`, `records/qa/*.png`) attached to a
// milestone or a slice, each with an optional note.
//   - Each row belongs to exactly one milestone or one slice, and goes with it by cascade. A slice inherits its
//     milestone's attachments at read time (`UNION ALL`), so nothing is copied and nothing drifts.
//   - The kind is never stored: it is the path's folder (`recordKindOf` in `@relay-v3/contract`), so the two cannot disagree.
//   - The path CHECK mirrors `isRecordPath`: one visible file directly in its kind's folder, no backslash; the note's
//     bound is `ATTACHMENT_NOTE_MAX_CHARS`. The store validates first; these are the last line.
//   - The unique indexes are not partial: each serves its owner's cascade and reads (NULLs never collide), and the
//     per-owner unique path is the upsert target.
// Forward-only: never edited.
export default `
CREATE TABLE record_attachments (
  id INTEGER PRIMARY KEY,
  milestone_id TEXT REFERENCES milestones (id) ON DELETE CASCADE,
  slice_id TEXT REFERENCES slices (id) ON DELETE CASCADE,
  path TEXT NOT NULL CHECK (
    (path GLOB 'designs/?*.html' OR path GLOB 'reports/?*.md' OR path GLOB 'qa/?*.png')
    AND instr(substr(path, instr(path, '/') + 1), '/') = 0
    AND substr(path, instr(path, '/') + 1, 1) <> '.'
    AND instr(path, char(92)) = 0
    AND length(path) <= 220),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 280),
  created_at INTEGER NOT NULL,
  CHECK ((milestone_id IS NULL) <> (slice_id IS NULL))
) STRICT;
CREATE UNIQUE INDEX record_attachments_milestone ON record_attachments (milestone_id, path);
CREATE UNIQUE INDEX record_attachments_slice ON record_attachments (slice_id, path);
`;
