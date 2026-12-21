// project.db 031: durable reminders for Lead and chat sessions (`chat_reminders`).
//   - Each reminder belongs to a session (`ON DELETE CASCADE`) and wakes it via `agent_mail` when `due_at` arrives.
//   - An active reminder (`enabled = 1`) always has a non-null `due_at`; a fired one-shot or disabled reminder clears
//     `due_at` and sets `enabled = 0`. A recurring reminder keeps `cron_expr` and advances `due_at` to its next future slot.
//   - `chat_reminders_session` leads with `session_id` so session deletion and session-scoped listing never scan.
//   - `chat_reminders_due` is a partial index matching the exact due and next-schedule predicates (`WHERE enabled = 1 AND due_at IS NOT NULL`).
// Forward-only: never edited.
export default `
CREATE TABLE chat_reminders (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  note TEXT NOT NULL CHECK (length(trim(note)) > 0),
  cron_expr TEXT,
  due_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  fire_count INTEGER NOT NULL DEFAULT 0 CHECK (fire_count >= 0),
  last_fired_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (enabled = 0 OR due_at IS NOT NULL)
) STRICT;
CREATE INDEX chat_reminders_session ON chat_reminders (session_id, enabled, due_at, id);
CREATE INDEX chat_reminders_due ON chat_reminders (due_at, id)
  WHERE enabled = 1 AND due_at IS NOT NULL;
`;
