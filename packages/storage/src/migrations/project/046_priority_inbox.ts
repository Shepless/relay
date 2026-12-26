// project.db 046: what the Priority Inbox keeps about a chat's reply, and blockers put back on the list.
//   - `sessions.last_urgent_ordinal` is the position of the newest urgent reply (0: none); unread while it is past
//     `last_read_ordinal`. `sessions.last_reply_preview` is one plain line of the newest reply.
//   - `sessions_urgent_unread` seeks the unread urgent replies newest first, so they are counted and aged by date without
//     visiting the routine ones. A query spells its predicate exactly.
//   - Work that still stops something could be marked done, which hid it. That mark is cleared, keeping what was read or
//     snoozed. A `playbook` row is a blocker only while parked: its occurrence names which wait it was about.
// Forward-only: never edited.
export default `
ALTER TABLE sessions ADD COLUMN last_urgent_ordinal INTEGER NOT NULL DEFAULT 0 CHECK (last_urgent_ordinal >= 0);
ALTER TABLE sessions ADD COLUMN last_reply_preview TEXT CHECK (last_reply_preview IS NULL OR length(last_reply_preview) <= 240);
CREATE INDEX sessions_urgent_unread ON sessions (updated_at DESC, id DESC)
  WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL AND last_urgent_ordinal > last_read_ordinal;

UPDATE inbox_state SET archived_at = NULL
  WHERE archived_at IS NOT NULL
    AND (kind IN ('question', 'approval', 'slice', 'release') OR (kind = 'playbook' AND occurrence LIKE 'Waiting for approval:%'));
`;
