// The Inbox sources for what ran that needs the owner: a failed Playbook run, with why it failed, a scheduled reminder that
// came due, and a pairing workspace's reply (the owner is working elsewhere). Finished work, other replies and reports are
// not listed: they ask for no decision.
import { pairedSessionSql, QUESTION_CARDS } from '@relay-v3/storage';
import { OPEN_QUESTION } from './chat-queue';
import {
  capabilities, CHAT_TITLE, plain, openAction, sourceOf, statementsOf,
  type Candidate, type RunRef, type SessionRef, type Source,
} from './inbox-source';

const json = (column: string, path: string): string => `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;

/** Why run `r` failed, as its card in the chat says (a long card is not kept inline); else what its last failed step said. */
const FAILURE = `coalesce(
    (SELECT ${json(json('i.payload_json', '$.text'), '$.error')} FROM items AS i WHERE i.session_id = r.lead_session_id AND i.item_key = 'playbook:' || r.id),
    (SELECT f.summary FROM step_dispatches AS f WHERE f.rowid = (SELECT max(d.rowid) FROM step_dispatches AS d
      WHERE d.run_id = r.id AND d.outcome = 'failed')))`;

const FAILED = statementsOf({
  columns: `r.id AS runId, r.lead_session_id AS sessionId, ${json('r.pipeline_json', '$.title')} AS title,
    substr(r.objective, 1, 200) AS objective, substr(${FAILURE}, 1, 200) AS error`,
  table: 'runs AS r', index: 'runs_thinking_recent', where: "r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = 'failed'",
  at: 'r.updated_at', id: 'r.id', kind: "'playbook'", entityId: 'r.id', occurrence: "'Failed:' || r.updated_at", window: true,
});

interface FailedRow { runId: RunRef; occurrence: string; at: number; sessionId: SessionRef | null; title: string | null; objective: string; error: string | null }
const failedItem = (row: FailedRow): Candidate => ({
  kind: 'playbook', entityId: row.runId, occurrence: row.occurrence, title: plain(row.title, 'Playbook'),
  subtitle: `Failed: ${plain(row.error, plain(row.objective, ''))}`, occurredAt: row.at, runId: row.runId,
  ...(row.sessionId ? { sessionId: row.sessionId } : {}), ...capabilities('failed_run', [{ verb: 'retry', label: 'Run again' }]),
});

/** A top-level chat the owner can still open: the conditions the unread index is built on. */
const OPEN_CHAT = 'c.parent_session_id IS NULL AND c.dispatch_id IS NULL AND c.ended_at IS NULL AND c.archived_at IS NULL';
/** The turn chat `c`'s newest urgent reply came in. */
const URGENT_TURN = '(SELECT u.turn_id FROM items AS u WHERE u.session_id = c.id AND u.ordinal = c.last_urgent_ordinal)';
/** Whether any of chat `c`'s unread turns was woken by a reminder, so a later report never buries one. */
const REMINDED = `EXISTS (SELECT 1 FROM turns AS t CROSS JOIN agent_mail AS m INDEXED BY mail_turn ON m.wake_turn_id = t.id
    WHERE t.session_id = c.id AND m.kind = 'reminder' AND t.ordinal >= (SELECT f.ordinal FROM items AS u CROSS JOIN turns AS f ON f.id = u.turn_id
      WHERE u.session_id = c.id AND u.ordinal > c.last_read_ordinal ORDER BY u.ordinal LIMIT 1))`;

/** Unread reminders and pairing replies, but for one whose chat has a card still open from the newest urgent turn: the card is listed as itself. */
const REMINDERS = statementsOf({
  columns: `c.id AS sessionId, ${CHAT_TITLE} AS title, c.last_reply_preview AS preview, ${pairedSessionSql('c.id')} AS paired`,
  table: 'sessions AS c', index: 'sessions_urgent_unread', where: `${OPEN_CHAT} AND c.last_urgent_ordinal > c.last_read_ordinal`,
  at: 'c.updated_at', id: 'c.id', kind: "'chat'", entityId: 'c.id', occurrence: 'CAST(c.last_urgent_ordinal AS TEXT)', window: true,
  eligible: `(${REMINDED} OR ${pairedSessionSql('c.id')}) AND NOT EXISTS (SELECT 1 FROM worktree_sessions AS w WHERE w.session_id = c.id AND w.discarded_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM items AS i INDEXED BY items_open_questions
    WHERE i.session_id = c.id AND i.hidden = 0 AND ${OPEN_QUESTION} AND i.turn_id = ${URGENT_TURN})`,
});

interface ReminderRow { sessionId: SessionRef; title: string; preview: string | null; paired: number; occurrence: string; at: number }
const reminderItem = (row: ReminderRow): Candidate => ({
  kind: 'chat', entityId: row.sessionId, occurrence: row.occurrence, title: plain(row.title, 'Chat'),
  subtitle: plain(row.preview, row.paired ? 'Waiting for you' : 'Reminder due'), occurredAt: row.at, sessionId: row.sessionId,
  ...(row.paired ? { paired: true } : {}),
  ...capabilities('reminder', openAction(row.paired ? 'Open workspace' : 'Open chat'), row.paired ? 'Pairing reply' : undefined),
});

export const RESULT_SOURCES = {
  failedPlaybook: sourceOf('failedPlaybook', FAILED, failedItem, { kinds: ['playbook'], tables: ['runs'] }),
  urgentChat: sourceOf('urgentChat', REMINDERS, reminderItem, { kinds: ['chat'], tables: ['sessions', 'agent_mail', QUESTION_CARDS, 'worktree_sessions'] }),
} satisfies Record<string, Source>;
