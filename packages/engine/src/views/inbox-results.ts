// The Inbox sources for what ran or was said: failed and finished Playbook runs, model comparisons, unread replies, trigger
// results, a failing main check and the Check Health alert. One run makes one card. A run Lead started is listed as itself
// until Lead has reported it, then as Lead's urgent reply; one still waiting on the owner stays listed as itself, and the
// reply that only reports it is not. A trigger's run is only ever listed through its trigger, told
// by how the run says it was started, so deleting a trigger never turns its old results into cards.
import { QUESTION_CARDS } from '@relay-v3/storage';
import { CHECK_ALERT_KEY } from '../efficiency/check-health';
import { OPEN_QUESTION } from './chat-queue';
import { OWNER_HELD } from './chat-reads';
import {
  capabilities, CHAT_TITLE, keptAttachment, keptBy, openAction, plain, sourceOf, statementsOf,
  type Candidate, type RunRef, type SessionRef, type Source, type Statements,
} from './inbox-source';

const json = (column: string, path: string): string => `CASE WHEN json_valid(${column}) THEN json_extract(${column}, '${path}') END`;
const PLAYBOOK_TITLE = json('r.pipeline_json', '$.title');
const startedBy = (path: string): string => `coalesce(${json('r.pipeline_json', path)}, '')`;

/**
 * Whether Lead has had run `r`'s final report, so Lead's reply now stands for the run: a finished turn carried it, or it
 * was read before reports were tied to the turn that carried them. One a worker sent with no such turn was dropped as
 * late (`WakeScheduler`), never shown to Lead.
 */
const REPORTED = `EXISTS (SELECT 1 FROM agent_mail AS m INDEXED BY agent_mail_run LEFT JOIN turns AS t ON t.id = m.wake_turn_id
    WHERE m.run_id = r.id AND m.kind = 'report' AND m.created_at >= r.ended_at
      AND ((t.state = 'done' AND coalesce(t.stop_reason, '') <> 'cancelled') OR (m.wake_turn_id IS NULL AND m.read_at IS NOT NULL AND m.sender_session_id IS NULL)))`;

const leadReported = (path: string): string => `(${startedBy(path)} = 'lead' AND ${REPORTED})`;

const PLAYBOOK_COLUMNS = `r.id AS runId, r.lead_session_id AS sessionId, ${PLAYBOOK_TITLE} AS title, substr(r.objective, 1, 200) AS objective`;
const playbooks = (state: 'failed' | 'completed', label: string, more: { columns?: string; eligible?: string; high?: string; normal?: string }): Statements => statementsOf({
  columns: `${PLAYBOOK_COLUMNS}${more.columns ?? ''}`,
  table: 'runs AS r', index: 'runs_thinking_recent', where: `r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = '${state}'`,
  at: 'r.updated_at', id: 'r.id', kind: "'playbook'", entityId: 'r.id', occurrence: `'${label}:' || r.updated_at`, window: true,
  ...(more.eligible ? { eligible: more.eligible } : {}), ...(more.high ? { high: more.high } : {}), ...(more.normal ? { normal: more.normal } : {}),
});

interface PlaybookRow { runId: RunRef; occurrence: string; at: number; sessionId: SessionRef | null; title: string | null; objective: string }
const playbookRefs = (row: PlaybookRow) => ({
  kind: 'playbook', entityId: row.runId, occurrence: row.occurrence, title: plain(row.title, 'Playbook'),
  occurredAt: row.at, runId: row.runId, ...(row.sessionId ? { sessionId: row.sessionId } : {}),
});

const failedItem = (row: PlaybookRow): Candidate => ({
  ...playbookRefs(row), subtitle: `Failed: ${plain(row.objective, '')}`,
  ...capabilities('failed_run', [{ verb: 'retry', label: 'Run again' }]),
});

const finishedItem = (row: PlaybookRow & { kept: string | null }): Candidate => {
  const attached = keptAttachment(row.kept);
  const badge = attached.attachment?.kind === 'design' ? 'Design ready' : attached.attachment ? undefined : 'Run finished';
  return {
    ...playbookRefs(row), subtitle: `Finished: ${plain(row.objective, '')}`, ...attached,
    ...capabilities('report', openAction('Open'), badge),
  };
};

/** A model comparison is a delivery run outside any slice and release, its card kept with it. A stopped one says nothing. */
const COMPARISONS = statementsOf({
  columns: `r.id AS runId, r.lead_session_id AS sessionId, r.state, ${json('r.pipeline_json', '$.card.workflowTitle')} AS title`,
  table: 'runs AS r', index: 'runs_comparison_recent', where: "r.slice_id IS NULL AND r.release_id IS NULL AND r.workflow_kind = 'delivery'",
  at: 'r.updated_at', id: 'r.id', kind: "'comparison'", entityId: 'r.id', occurrence: "r.state || ':' || r.updated_at", window: true, normal: '1',
  eligible: `r.state IN ('completed', 'failed') AND ${json('r.pipeline_json', '$.card.runId')} IS NOT NULL
    AND NOT ${leadReported('$.card.initiatedBy')}`,
});

interface ComparisonRow { runId: RunRef; occurrence: string; state: string; at: number; sessionId: SessionRef | null; title: string | null }
const comparisonItem = (row: ComparisonRow): Candidate => ({
  kind: 'comparison', entityId: row.runId, occurrence: row.occurrence, title: plain(row.title, 'Model comparison'),
  subtitle: row.state === 'completed' ? 'Model comparison finished' : 'Model comparison stopped with an error',
  occurredAt: row.at, runId: row.runId, ...(row.sessionId ? { sessionId: row.sessionId } : {}),
  ...capabilities('report', openAction('Open'), 'Comparison ready'),
});

/** A top-level chat the owner can still open: the conditions both unread indexes are built on. */
const OPEN_CHAT = 'c.parent_session_id IS NULL AND c.dispatch_id IS NULL AND c.ended_at IS NULL AND c.archived_at IS NULL';
const CHAT_COLUMNS = `c.id AS sessionId, ${CHAT_TITLE} AS title, c.last_reply_preview AS preview`;
/** The turn chat `c`'s newest urgent reply came in. */
const URGENT_TURN = '(SELECT u.turn_id FROM items AS u WHERE u.session_id = c.id AND u.ordinal = c.last_urgent_ordinal)';
const openCardIn = (turn: string): string => `EXISTS (SELECT 1 FROM items AS i INDEXED BY items_open_questions
    WHERE i.session_id = c.id AND i.hidden = 0 AND ${OPEN_QUESTION}${turn})`;
const CHAT_READ = {
  table: 'sessions AS c', at: 'c.updated_at', id: 'c.id', kind: "'chat'", entityId: 'c.id', occurrence: 'CAST(c.last_notify_ordinal AS TEXT)',
  window: true,
} as const;

/** Whether mail `m` is about a run whose gate, build or release still waits on the owner, which `inbox-waits.ts` lists (or its card does). */
const REPORTS_BLOCKER = `EXISTS (SELECT 1 FROM runs AS r LEFT JOIN slices AS s ON s.id = r.slice_id LEFT JOIN releases AS q ON q.id = r.release_id
    WHERE r.id = m.run_id AND ((r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = 'awaiting_gate') OR s.${OWNER_HELD}
      OR (q.released_at IS NULL AND q.state IN ('held', 'awaiting_gate'))))`;
/**
 * Whether chat `c`'s unread turns carried reports of such blockers and no other urgent mail. Every unread turn counts, not
 * just the newest: an earlier one may have brought a result that is listed nowhere but in this chat.
 */
const ONLY_BLOCKERS = `coalesce((SELECT min(m.kind = 'report' AND ${REPORTS_BLOCKER})
    FROM turns AS t CROSS JOIN agent_mail AS m INDEXED BY mail_turn ON m.wake_turn_id = t.id
    WHERE t.session_id = c.id AND m.kind IN ('reminder', 'report') AND t.ordinal >= (SELECT f.ordinal FROM items AS u CROSS JOIN turns AS f ON f.id = u.turn_id
      WHERE u.session_id = c.id AND u.ordinal > c.last_read_ordinal ORDER BY u.ordinal LIMIT 1)), 0)`;

/** Unread urgent replies, but for one whose turn asked a card that is still open, or that only reports live blockers: those are listed as themselves. */
const URGENT = statementsOf({
  ...CHAT_READ, index: 'sessions_urgent_unread',
  columns: `${CHAT_COLUMNS}, EXISTS (SELECT 1 FROM agent_mail WHERE wake_turn_id = ${URGENT_TURN} AND kind = 'reminder') AS reminder`,
  where: `${OPEN_CHAT} AND c.last_urgent_ordinal > c.last_read_ordinal`,
  eligible: `NOT ${openCardIn(` AND i.turn_id = ${URGENT_TURN}`)} AND NOT ${ONLY_BLOCKERS}`, high: '1',
});

/** Whether chat `c` holds an unread reply, by the rule that marks a chat unread (`REPLIED`), whose turn carried no urgent mail. */
const ORDINARY_REPLY = `EXISTS (SELECT 1 FROM items AS i CROSS JOIN turns AS t ON t.id = i.turn_id
    WHERE i.session_id = c.id AND i.ordinal > c.last_read_ordinal AND i.ordinal <= c.last_notify_ordinal AND i.hidden = 0
      AND i.kind IN ('assistant_message', 'agent_message_chunk') AND t.state = 'done' AND t.source <> 'compact'
      AND NOT EXISTS (SELECT 1 FROM agent_mail AS m INDEXED BY mail_turn WHERE m.wake_turn_id = t.id AND m.kind IN ('reminder', 'report')))`;

/**
 * Other unread replies, but for a chat whose open card is listed as itself. A chat `URGENT` passes over, as its urgent
 * replies only report live blockers, is still listed here for an ordinary reply unread beside them.
 */
const UNREAD = statementsOf({
  ...CHAT_READ, index: 'sessions_unread', columns: CHAT_COLUMNS, normal: '1',
  where: `${OPEN_CHAT} AND c.last_notify_ordinal > c.last_read_ordinal`,
  eligible: `(c.last_urgent_ordinal <= c.last_read_ordinal OR (${ONLY_BLOCKERS} AND ${ORDINARY_REPLY})) AND NOT ${openCardIn('')}`,
});

interface ChatRow { sessionId: SessionRef; title: string; preview: string | null; occurrence: string; at: number }
const chatRefs = (row: ChatRow) => ({
  kind: 'chat', entityId: row.sessionId, occurrence: row.occurrence, title: plain(row.title, 'Chat'),
  subtitle: plain(row.preview, 'New reply'), occurredAt: row.at, sessionId: row.sessionId,
});
const chatItem = (row: ChatRow): Candidate => ({ ...chatRefs(row), ...capabilities('reply', openAction('Open chat')) });
/** An urgent reply carries a reminder that came due or a finished report. */
const urgentItem = (row: ChatRow & { reminder: number }): Candidate => ({
  ...chatRefs(row), ...capabilities('reminder', openAction('Open chat'), row.reminder === 1 ? undefined : 'Reply'),
});

/** The newest result of each trigger not read since, but for a failed Playbook run, which is listed as itself. */
const TRIGGERS = statementsOf({
  columns: `t.id AS triggerId, coalesce(nullif(t.name, ''), t.workflow_slug) AS title, r.id AS runId, r.state, ${keptBy('r.id')} AS kept`,
  table: 'workflow_triggers AS t', index: 'workflow_triggers_unread',
  joins: `CROSS JOIN runs AS r ON r.id =
    (SELECT n.id FROM runs AS n WHERE n.trigger_id = t.id AND n.ended_at IS NOT NULL ORDER BY n.created_at DESC LIMIT 1)`,
  where: 't.last_result_at > coalesce(t.last_read_at, 0)', at: 't.last_result_at', id: 't.id', kind: "'trigger'", entityId: 't.id', occurrence: 'r.id',
  eligible: "NOT (r.state = 'failed' AND r.workflow_kind = 'thinking' AND r.slice_id IS NULL)", window: true, normal: '1',
});

interface TriggerRow { triggerId: string; occurrence: string; title: string; runId: RunRef; state: string; at: number; kept: string | null }
const triggerItem = (row: TriggerRow): Candidate => ({
  kind: 'trigger', entityId: row.triggerId, occurrence: row.occurrence, title: plain(row.title, 'Trigger'),
  subtitle: row.state === 'completed' ? 'Triggered run finished' : 'Triggered run did not finish', occurredAt: row.at, runId: row.runId,
  ...keptAttachment(row.kept), ...capabilities('report', openAction('Open'), 'Trigger result'),
});

/** The commit the main branch began failing at: the first recorded since the last one that passed. */
const FIRST_FAILING = `(SELECT f.commit_id FROM baselines AS f WHERE f.id <= b.id AND f.id > coalesce(
    (SELECT p.id FROM baselines AS p WHERE p.id < b.id AND p.outcome <> 'failed' ORDER BY p.id DESC LIMIT 1), 0) ORDER BY f.id LIMIT 1)`;
/** The project's main branch failing its check, as the newest recorded check left it: once, however many builds it pauses or commits it lasts. */
const MAIN_CHECK = statementsOf({
  columns: 'b.commit_id AS commitId', table: 'baselines AS b', where: "b.id = (SELECT max(id) FROM baselines) AND b.outcome = 'failed'",
  at: 'b.created_at', id: 'b.id', kind: "'main_check'", entityId: "'main'", occurrence: FIRST_FAILING,
  match: "'main' IN (SELECT value FROM json_each(?))", normal: '1',
});

const mainCheckItem = (row: { commitId: string; occurrence: string; at: number }): Candidate => ({
  kind: 'main_check', entityId: 'main', occurrence: row.occurrence, title: 'The main branch check is failing',
  subtitle: `At commit ${row.commitId.slice(0, 8)}`, occurredAt: row.at, ...capabilities('check_health', openAction('Open'), 'Main check'),
});

/** The Check Health alert, at most one row: dismissing takes it down, and a later check raises it again for a new or worse finding. */
const found = (kind: string): string => `CASE WHEN json_valid(h.value) THEN json_array_length(h.value, '$.health.${kind}') END AS ${kind}`;
const CHECKS = statementsOf({
  columns: `${found('waits')}, ${found('slowdowns')}, ${found('flakes')}`,
  table: 'standing_consents AS h', index: 'sqlite_autoindex_standing_consents_1', where: `h.key = '${CHECK_ALERT_KEY}'`,
  at: 'h.created_at', id: 'h.key', kind: "'checks'", entityId: 'h.key', occurrence: 'CAST(h.created_at AS TEXT)', normal: '1',
});

/** The counts are null when the alert was too long to keep whole. */
interface ChecksRow { occurrence: string; at: number; waits: number | null; slowdowns: number | null; flakes: number | null }
function checksItem(row: ChecksRow): Candidate {
  const findings = [
    row.waits ? `${row.waits} mostly waiting` : '',
    row.slowdowns ? `${row.slowdowns} got slower` : '',
    row.flakes ? `${row.flakes} flaky test ${row.flakes === 1 ? 'file' : 'files'}` : '',
  ].filter(Boolean).join(' · ');
  return {
    kind: 'checks', entityId: CHECK_ALERT_KEY, occurrence: row.occurrence, title: 'Your checks could run better',
    subtitle: findings || 'Several checks need attention', occurredAt: row.at,
    ...capabilities('check_health', [{ verb: 'fix_checks', label: 'Fix it' }, { verb: 'ask_checks', label: 'Ask Lead' }]),
  };
}

/** A run or reply changes with its run, the chat a report reached and the mail that carried it. */
const RUN_TABLES = ['runs', 'sessions', 'agent_mail'];
/** An unread chat also changes with the blockers its replies report. */
const CHAT_TABLES = ['sessions', 'agent_mail', QUESTION_CARDS, 'runs', 'slices', 'releases'];

export const RESULT_SOURCES = {
  failedPlaybook: sourceOf('failedPlaybook', playbooks('failed', 'Failed', { high: '1', eligible: `NOT ${leadReported('$.initiatedBy')}` }), failedItem, {
    kinds: ['playbook'], tables: RUN_TABLES,
  }),
  finishedPlaybook: sourceOf('finishedPlaybook', playbooks('completed', 'Finished', {
    columns: `, ${keptBy('r.id')} AS kept`,
    eligible: `r.trigger_id IS NULL AND ${startedBy('$.initiatedBy')} <> 'trigger' AND NOT ${leadReported('$.initiatedBy')}`,
    normal: '1',
  }), finishedItem, { kinds: ['playbook'], tables: RUN_TABLES }),
  comparison: sourceOf('comparison', COMPARISONS, comparisonItem, { kinds: ['comparison'], tables: RUN_TABLES }),
  urgentChat: sourceOf('urgentChat', URGENT, urgentItem, { kinds: ['chat'], tables: CHAT_TABLES }),
  chat: sourceOf('chat', UNREAD, chatItem, { kinds: ['chat'], tables: CHAT_TABLES }),
  trigger: sourceOf('trigger', TRIGGERS, triggerItem, { kinds: ['trigger'], tables: ['workflow_triggers', 'runs'] }),
  mainCheck: sourceOf('mainCheck', MAIN_CHECK, mainCheckItem, { kinds: ['main_check'], tables: ['baselines'] }),
  checks: sourceOf('checks', CHECKS, checksItem, { kinds: ['checks'], tables: ['standing_consents'] }),
} satisfies Record<string, Source>;
