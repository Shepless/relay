import type { Migration } from '../migrations';

/**
 * THE rule for an item the owner can see, as SQL over an `items` row (`row`: '' in a query, 'NEW.' or 'OLD.' in a
 * trigger): `lastShown`, `shownChats` and the chat's `has_shown` all use it. A change to it is a new migration that
 * makes the triggers below again and fills `has_shown` again.
 */
export const shownRule = (row = ''): string =>
  `${row}hidden = 0 AND ${row}kind IN ('user_message', 'assistant_message', 'reasoning', 'tool_call', 'edits', 'question')
  AND NOT (${row}kind = 'question' AND json_extract(${row}payload_json, '$.automatic') = 1)`;

/** The turn a usage limit stopped, as the chat's runner keeps it (`runner.limited`, the rule `limitedOf` reads). */
const LIMITED_TURN = `CASE WHEN json_type(runner_json, '$.limited.turnId') = 'text' AND json_type(runner_json, '$.limited.at') IN ('integer', 'real')
  THEN json_extract(runner_json, '$.limited.turnId') END`;

const anyShown = (sessionId: string) => `EXISTS (SELECT 1 FROM items WHERE session_id = ${sessionId} AND ${shownRule()})`;

export const CHAT_FACTS_MIGRATIONS: readonly Migration[] = [
  {
    // Two facts kept on the chat's row, so the chat list and the usage-limit check read them instead of every item and
    // every chat (register row 23): `has_shown`, whether the chat holds anything the owner can see, and
    // `limited_turn_id`, the turn a usage limit stopped.
    version: 77,
    sql: '',
    columns: [
      { table: 'sessions', name: 'has_shown', type: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'sessions', name: 'limited_turn_id', type: 'TEXT' },
    ],
  },
  {
    // Each fact is written by the store itself, in the same statement's transaction as its source, whatever writes it
    // (an item added, updated, hidden or taken back; the runner's facts written): it cannot drift. Filled in here as a
    // full read gives; the two lists read them by these indexes. With no ANALYZE statistics SQLite prefers an index whose
    // leading columns a query names by equality, so `sessions_shown` leads with the columns its query names (it would lose
    // to `sessions_internal_state` otherwise), and the limit read writes `+s.internal` so `sessions_internal_created` is
    // not a candidate (journal.test.ts checks both plans).
    version: 78,
    sql: `
CREATE TRIGGER IF NOT EXISTS items_shown_insert AFTER INSERT ON items WHEN ${shownRule('NEW.')}
BEGIN UPDATE sessions SET has_shown = 1 WHERE id = NEW.session_id AND has_shown = 0; END;
CREATE TRIGGER IF NOT EXISTS items_shown_update AFTER UPDATE OF hidden, kind, payload_json ON items WHEN (${shownRule('NEW.')}) IS NOT (${shownRule('OLD.')})
BEGIN UPDATE sessions SET has_shown = ${anyShown('NEW.session_id')} WHERE id = NEW.session_id; END;
CREATE TRIGGER IF NOT EXISTS items_shown_delete AFTER DELETE ON items WHEN ${shownRule('OLD.')}
BEGIN UPDATE sessions SET has_shown = ${anyShown('OLD.session_id')} WHERE id = OLD.session_id; END;
CREATE TRIGGER IF NOT EXISTS sessions_limited_turn AFTER UPDATE OF runner_json ON sessions
BEGIN UPDATE sessions SET limited_turn_id = ${LIMITED_TURN} WHERE id = NEW.id AND limited_turn_id IS NOT (${LIMITED_TURN}); END;
CREATE TRIGGER IF NOT EXISTS sessions_limited_turn_insert AFTER INSERT ON sessions WHEN NEW.runner_json IS NOT NULL
BEGIN UPDATE sessions SET limited_turn_id = ${LIMITED_TURN} WHERE id = NEW.id; END;
UPDATE sessions SET has_shown = ${anyShown('sessions.id')}, limited_turn_id = ${LIMITED_TURN};
CREATE INDEX IF NOT EXISTS sessions_shown ON sessions (internal, has_shown, id) WHERE internal = 0 AND has_shown = 1;
CREATE INDEX IF NOT EXISTS sessions_limited ON sessions (created_at) WHERE limited_turn_id IS NOT NULL;
`,
  },
];
