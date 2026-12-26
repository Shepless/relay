// The project's one Inbox reader, projected live from the tables that own each item: open question and approval cards,
// owner holds, parked and failed Playbook runs, releases waiting on the owner, finished work, unread chats, trigger
// results and the Check Health alert. Each source is one statement that seeks an index newest first, joins the owner's sparse `inbox_state` by
// primary key and reads only inline columns (never `blobs/`). Rows not to be listed (snoozed, done, or ineligible in a
// way no index can tell) are passed over a page at a time, up to a bound; a source that stops there or fills its share
// says where, so the next read carries on from that place. For the host's totals, SQL alone counts what waits on the owner
// past that. Nothing here writes: state kept for an earlier occurrence of an item is simply ignored. `inboxStanding`
// answers from the same sources which occurrence of one item is current, and whether it still waits on the owner.
import { cleanPlainText, INBOX_HEAD_CAP, isId, sliceStatusOf, type InboxCursor, type InboxHead, type InboxItem, type LifecycleState, type ProjectInbox, type SliceHold } from '@relay-v3/contract';
import { QUESTION_CARDS, type SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { CHECK_ALERT_KEY } from '../efficiency/check-health';
import { NEXT_TRAIN_HEAD, RELEASE_NOT_YET, readySlice, workFinished } from '../release/store';
import { OPEN_QUESTION } from './chat-queue';
import { OWNER_HELD } from './chat-reads';
import type { Changes, ViewSource } from './hub';

type Conn = Pick<SqlConnection, 'prepare'>;
/** Every source here still files its items in the legacy bucket, which the listing and the counts order by. */
type Candidate = Omit<InboxItem, 'readAt' | 'bucket'> & { readonly bucket: NonNullable<InboxItem['bucket']> };
type AsideSource = 'archived' | 'snoozed';
type SourceName = Exclude<InboxCursor['source'], AsideSource>;
const isAside = (source: InboxCursor['source']): source is AsideSource => source === 'archived' || source === 'snoozed';

/** The most items one source lists at a time. */
const LISTED = 50;
/** The most finished slices listed at a time. */
const FINISHED = 25;
/** Rows one statement reads, and how many statements one read of a source may take to pass over what is not listed. */
const PAGE = 100;
const PAGES = 5;
const TITLE_CHARS = 200;
/** Before every row: a first page starts here. */
const NEWEST = { at: Number.MAX_SAFE_INTEGER, id: '' };

const card = (path: string): string => `CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '${path}') END`;
/** A card in a chat the owner can still answer in. */
const ANSWERABLE = 'i.hidden = 0 AND c.ended_at IS NULL AND c.archived_at IS NULL';

/** The open cards of chats the owner can still answer, through `items_open_questions`. */
export const OPEN_CARDS_FROM = `FROM items AS i INDEXED BY items_open_questions CROSS JOIN sessions AS c ON c.id = i.session_id
  WHERE ${OPEN_QUESTION} AND ${ANSWERABLE}`;

/**
 * Whether an open approval card is bound to target `id` alone and `matches` the very wait the target is in, so the card
 * stands for it. A card about several targets carries no single binding, so it never does. The unary `+` drops the id
 * column's text affinity: the index is on an expression, which has none, and is only sought by a value without one.
 */
const askedBy = (kind: 'slice' | 'playbook' | 'release', id: string, matches: string): string => `EXISTS (
    SELECT 1 FROM items AS i INDEXED BY items_open_bindings CROSS JOIN sessions AS c ON c.id = i.session_id
    WHERE ${card('$.binding.id')} = +${id} AND ${OPEN_QUESTION} AND ${card('$.binding.kind')} = '${kind}' AND ${ANSWERABLE} AND ${matches})`;

/** Whether an open card asks about the hold slice `s` is under now. */
export const HOLD_ASKED = askedBy('slice', 's.id',
  `${card('$.approval.hold.code')} = s.hold_code AND ${card('$.approval.hold.since')} = s.hold_since`);

/**
 * Whether an open card asks about the gate run `r` is parked at: the card's gate has not passed since, and was sent back
 * as often as when the card went up. A card put up before cards kept their gate stands for any (as in `card-reconciler.ts`).
 */
const GATE_STEP = `d.run_id = r.id AND d.step_name = ${card('$.approval.gate.gateStep')}`;
const GATE_ASKED = askedBy('playbook', 'r.id', `(${card('$.approval.gate')} IS NULL OR (
    ${card('$.approval.gate.revision')} = (SELECT count(*) FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'revised')
    AND NOT EXISTS (SELECT 1 FROM step_dispatches AS d WHERE ${GATE_STEP} AND d.outcome = 'succeeded')))`);

/** Whether an open card asks to let release `r` go; it is bound by the milestone's id when the release has one. */
const RELEASE_ASKED = askedBy('release', 'coalesce(r.milestone_id, r.id)', `${card('$.approval.releaseId')} = r.id`);

const CHAT_TITLE = "coalesce(nullif(c.title, ''), c.agent_name)";

/** One source's rows as SQL: a seek of one index, newest first by `at` then `id`. */
interface Read {
  readonly columns: string;
  readonly table: string;
  /** The index a page seeks; a lookup of rows by `id` leaves the choice to the planner. */
  readonly index: string;
  readonly joins?: string;
  /** What the index holds: a row it excludes is never visited. */
  readonly where: string;
  readonly at: string;
  readonly id: string;
  /** The item's kind and entity id, as `inbox_state` keys it. */
  readonly kind: string;
  readonly entityId: string;
  /** Which version of the item the row is, as `inbox_state` keeps it: what the owner did with another one no longer holds. */
  readonly occurrence: string;
  /** What the index cannot tell: a row for which this is not true is visited, counted against the page and passed over. */
  readonly eligible?: string;
  /** For rows that make one item together: the id of the one it stands as, sought without passing over the ineligible. */
  readonly head?: string;
  /** Of rows that wait on the owner, which need them rather than being ready to land; all, when not given. */
  readonly needs?: string;
}

interface Statements {
  readonly page: string;
  /** The rows items `?` (a JSON array of entity ids) stand as, whatever the owner did with them. */
  readonly rows: string;
  /** How many rows are listed in all, needed and ready to land: the page's own conditions, with no row read out. */
  readonly totals: string;
}

function statementsOf({ columns, table, index, joins = '', where, at, id, kind, entityId, occurrence, eligible = '1', head, needs = '1' }: Read): Statements {
  const select = `SELECT ${columns}, ${at} AS at, ${id} AS cursorId, ${occurrence} AS occurrence, coalesce(${eligible}, 0) AS eligible`;
  const from = `FROM ${table} INDEXED BY ${index} ${joins} LEFT JOIN inbox_state AS x ON x.kind = ${kind} AND x.entity_id = ${entityId}`;
  const same = `x.occurrence = ${occurrence}`;
  const hidden = `coalesce(${same} AND (x.archived_at IS NOT NULL OR x.snoozed_until > $now), 0)`;
  return {
    page: `${select}, ${hidden} AS hidden, CASE WHEN ${same} THEN x.read_at END AS readAt, x.snoozed_until AS snoozedUntil, x.archived_at AS archivedAt
  ${from}
  WHERE ${where} AND (${at}, ${id}) < (?, ?) ORDER BY ${at} DESC, ${id} DESC LIMIT ${PAGE}`,
    rows: `${select} FROM ${table} ${joins} WHERE ${where} AND ${head === undefined ? id : `${id} = ${head} AND ${entityId}`} IN (SELECT value FROM json_each(?))`,
    totals: `SELECT count(*) FILTER (WHERE ${needs}) AS needs, count(*) FILTER (WHERE NOT (${needs})) AS ready
  ${from} WHERE ${where} AND ${at} < ${NEWEST.at} AND (${eligible}) AND NOT ${hidden}`,
  };
}

const QUESTION_KIND = `CASE WHEN ${card('$.questionKind')} = 'approval' THEN 'approval' ELSE 'question' END`;
const QUESTION_COLUMNS = `i.id, i.session_id AS sessionId, ${card('$.title')} AS title, ${QUESTION_KIND} AS kind, ${CHAT_TITLE} AS chat,
    ${card('$.binding.kind')} AS boundKind, ${card('$.binding.id')} AS boundId`;
const QUESTION_OCCURRENCE = "i.updated_at || ':' || i.revision";
const QUESTIONS = statementsOf({
  columns: QUESTION_COLUMNS,
  table: 'items AS i', index: 'items_open_recent', joins: 'CROSS JOIN sessions AS c ON c.id = i.session_id',
  where: OPEN_QUESTION, at: 'i.updated_at', id: 'i.id', kind: QUESTION_KIND, entityId: 'CAST(i.id AS TEXT)', eligible: ANSWERABLE,
  occurrence: QUESTION_OCCURRENCE,
});

const HELD = statementsOf({
  columns: 's.id AS sliceId, s.title, s.state, s.hold_code AS code, s.hold_message AS reason, s.hold_since AS since',
  table: 'slices AS s', index: 'slices_hold_recent', where: 's.hold_code IS NOT NULL', at: 's.hold_since', id: 's.id',
  kind: "'slice'", entityId: 's.id', eligible: `s.${OWNER_HELD} AND NOT ${HOLD_ASKED}`,
  occurrence: "s.hold_code || ':' || s.hold_since",
});

const playbooks = (state: 'awaiting_gate' | 'failed', label: string, eligible = '1'): Statements => statementsOf({
  columns: `r.id AS runId, r.lead_session_id AS sessionId, '${label}' AS label,
    CASE WHEN json_valid(r.pipeline_json) THEN json_extract(r.pipeline_json, '$.title') END AS title, substr(r.objective, 1, ${TITLE_CHARS}) AS objective`,
  table: 'runs AS r', index: 'runs_thinking_recent', where: `r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = '${state}'`,
  at: 'r.updated_at', id: 'r.id', kind: "'playbook'", entityId: 'r.id', occurrence: `'${label}:' || r.updated_at`, eligible,
});

const RELEASE_HELD = "r.state = 'held'";
const RELEASES = statementsOf({
  columns: "r.id AS releaseId, r.state, coalesce(m.title, r.title) AS title, nullif(r.version, '') AS version",
  table: 'releases AS r', index: 'releases_open_recent', joins: 'LEFT JOIN milestones AS m ON m.id = r.milestone_id',
  where: 'r.released_at IS NULL', at: 'r.updated_at', id: 'r.id', kind: "'release'", entityId: 'r.id',
  occurrence: "r.state || ':' || r.updated_at", needs: RELEASE_HELD,
  eligible: `${RELEASE_HELD} OR (r.state = 'awaiting_gate' AND NOT (${RELEASE_NOT_YET}) AND NOT ${RELEASE_ASKED})`,
});

/** The newest ready slice of a finished milestone or quick task, only while no release is open. */
const TRAIN = statementsOf({
  columns: 'coalesce(m.title, s.title) AS title', table: 'slices AS s', index: 'slices_unpinned_recent',
  joins: 'LEFT JOIN milestones AS m ON m.id = s.milestone_id',
  where: `s.state = 'completed' AND s.release_id IS NULL AND (s.pr_state IS NULL OR s.pr_state = 'merged')
    AND NOT EXISTS (SELECT 1 FROM releases INDEXED BY releases_open WHERE released_at IS NULL AND updated_at >= 0)`,
  at: 's.completed_at', id: 's.id', kind: "'train'", entityId: "'next'", eligible: `${readySlice('s')} AND ${workFinished('s')}`, head: NEXT_TRAIN_HEAD,
  occurrence: "s.id || ':' || s.completed_at",
});

const COMPLETED = statementsOf({
  columns: 's.id AS sliceId, s.title, s.pr_state AS prState, s.milestone_id AS milestoneId, m.title AS milestone',
  table: 'slices AS s', index: 'slices_completed_recent', joins: 'LEFT JOIN milestones AS m ON m.id = s.milestone_id',
  where: "s.state IN ('completed', 'released')", at: 's.completed_at', id: 's.id', kind: "'completion'", entityId: 's.id',
  occurrence: 'CAST(s.completed_at AS TEXT)',
});

/** Unread replies, but for a chat whose open card is listed as itself. */
const UNREAD = statementsOf({
  columns: `c.id AS sessionId, ${CHAT_TITLE} AS title`,
  table: 'sessions AS c', index: 'sessions_unread',
  where: `c.parent_session_id IS NULL AND c.dispatch_id IS NULL AND c.ended_at IS NULL AND c.archived_at IS NULL
    AND c.last_notify_ordinal > c.last_read_ordinal`,
  at: 'c.updated_at', id: 'c.id', kind: "'chat'", entityId: 'c.id', occurrence: 'CAST(c.last_notify_ordinal AS TEXT)',
  eligible: `NOT EXISTS (SELECT 1 FROM items AS i INDEXED BY items_open_questions WHERE i.session_id = c.id AND i.hidden = 0 AND ${OPEN_QUESTION})`,
});

/** The newest result of each trigger not read since, but for a failed Playbook run, which is listed as itself. */
const TRIGGERS = statementsOf({
  columns: "t.id AS triggerId, coalesce(nullif(t.name, ''), t.workflow_slug) AS title, r.id AS runId, r.state",
  table: 'workflow_triggers AS t', index: 'workflow_triggers_unread',
  joins: `CROSS JOIN runs AS r ON r.id =
    (SELECT n.id FROM runs AS n WHERE n.trigger_id = t.id AND n.ended_at IS NOT NULL ORDER BY n.created_at DESC LIMIT 1)`,
  where: 't.last_result_at > coalesce(t.last_read_at, 0)', at: 't.last_result_at', id: 't.id', kind: "'trigger'", entityId: 't.id', occurrence: 'r.id',
  eligible: "NOT (r.state = 'failed' AND r.workflow_kind = 'thinking' AND r.slice_id IS NULL)",
});

/** The Check Health alert, at most one row: dismissing takes it down, and a later check raises it again for a new or worse finding. */
const found = (kind: string): string => `CASE WHEN json_valid(h.value) THEN json_array_length(h.value, '$.health.${kind}') END AS ${kind}`;
const CHECKS = statementsOf({
  columns: `${found('waits')}, ${found('slowdowns')}, ${found('flakes')}`,
  table: 'standing_consents AS h', index: 'sqlite_autoindex_standing_consents_1', where: `h.key = '${CHECK_ALERT_KEY}'`,
  at: 'h.created_at', id: 'h.key', kind: "'checks'", entityId: 'h.key', occurrence: 'CAST(h.created_at AS TEXT)',
});

const plain = (text: string | null, fallback: string): string => cleanPlainText(text ?? '').slice(0, TITLE_CHARS) || fallback;

type SessionRef = NonNullable<Candidate['sessionId']>;
type SliceRef = NonNullable<Candidate['sliceId']>;
type RunRef = NonNullable<Candidate['runId']>;

/** What a card about one build or playbook also opens, as it stands for that item. */
function boundTo(kind: string | null, id: string | null): Pick<Candidate, 'sliceId' | 'runId'> {
  if (id === null) return {};
  if (kind === 'slice' && isId('slice', id)) return { sliceId: id };
  return kind === 'playbook' && isId('run', id) ? { runId: id } : {};
}

interface QuestionRow {
  id: number; occurrence: string; sessionId: SessionRef; at: number; title: string | null; kind: 'question' | 'approval'; chat: string; boundKind: string | null; boundId: string | null;
}
const questionItem = (row: QuestionRow): Candidate => ({
  kind: row.kind, entityId: String(row.id), occurrence: row.occurrence, bucket: 'needs_you',
  title: plain(row.title, row.kind === 'approval' ? 'Approval needed' : 'Question'), subtitle: plain(row.chat, ''), occurredAt: row.at,
  sessionId: row.sessionId, ...boundTo(row.boundKind, row.boundId),
});

type HeldRow = SliceHold & { occurrence: string; sliceId: SliceRef; title: string; state: LifecycleState };
const heldItem = (row: HeldRow): Candidate => ({
  kind: 'slice', entityId: row.sliceId, occurrence: row.occurrence, bucket: 'needs_you', title: plain(row.title, 'Build'),
  subtitle: sliceStatusOf({ ...row, hold: row }).label, occurredAt: row.since, sliceId: row.sliceId,
});

interface PlaybookRow { runId: RunRef; occurrence: string; label: string; at: number; sessionId: SessionRef | null; title: string | null; objective: string }
const playbookItem = (bucket: Candidate['bucket']) => (row: PlaybookRow): Candidate => ({
  kind: 'playbook', entityId: row.runId, occurrence: row.occurrence, bucket, title: plain(row.title, 'Playbook'),
  subtitle: `${row.label}: ${plain(row.objective, '')}`, occurredAt: row.at, runId: row.runId, ...(row.sessionId ? { sessionId: row.sessionId } : {}),
});

interface ReleaseRow { releaseId: string; occurrence: string; state: string; at: number; title: string; version: string | null }
const releaseItem = (row: ReleaseRow): Candidate => ({
  kind: 'release', entityId: row.releaseId, occurrence: row.occurrence, bucket: row.state === 'held' ? 'needs_you' : 'ready_to_land',
  title: plain(row.version === null ? row.title : `${row.title} ${row.version}`, 'Release'),
  subtitle: row.state === 'held' ? 'Release is on hold' : 'Release is waiting for your go-ahead', occurredAt: row.at, releaseId: row.releaseId,
});

const trainItem = (row: { occurrence: string; title: string; at: number }): Candidate => ({
  kind: 'train', entityId: 'next', occurrence: row.occurrence, bucket: 'ready_to_land',
  title: 'Finished work is ready to release', subtitle: plain(row.title, ''), occurredAt: row.at,
});

interface CompletedRow { sliceId: SliceRef; occurrence: string; title: string; at: number; prState: string | null; milestoneId: string | null; milestone: string | null }
const completedItem = (row: CompletedRow): Candidate => {
  const place = row.milestoneId === null ? 'Quick task' : plain(row.milestone, '');
  return {
    kind: 'completion', entityId: row.sliceId, occurrence: row.occurrence, bucket: 'activity', title: plain(row.title, 'Build'),
    subtitle: row.prState === 'open' ? `${place} · Pull request open` : place, occurredAt: row.at, sliceId: row.sliceId,
  };
};

const chatItem = (row: { sessionId: SessionRef; title: string; occurrence: string; at: number }): Candidate => ({
  kind: 'chat', entityId: row.sessionId, occurrence: row.occurrence, bucket: 'activity', title: plain(row.title, 'Chat'),
  subtitle: 'New reply', occurredAt: row.at, sessionId: row.sessionId,
});

/** The counts are null when the alert was too long to keep whole. */
interface ChecksRow { occurrence: string; at: number; waits: number | null; slowdowns: number | null; flakes: number | null }
function checksItem(row: ChecksRow): Candidate {
  const found = [
    row.waits ? `${row.waits} mostly waiting` : '',
    row.slowdowns ? `${row.slowdowns} got slower` : '',
    row.flakes ? `${row.flakes} flaky test ${row.flakes === 1 ? 'file' : 'files'}` : '',
  ].filter(Boolean).join(' · ');
  return {
    kind: 'checks', entityId: CHECK_ALERT_KEY, occurrence: row.occurrence, bucket: 'needs_you', title: 'Your checks could run better',
    subtitle: found || 'Several checks need attention', occurredAt: row.at,
  };
}

const triggerItem = (row: { triggerId: string; occurrence: string; title: string; runId: RunRef; state: string; at: number }): Candidate => ({
  kind: 'trigger', entityId: row.triggerId, occurrence: row.occurrence, bucket: 'activity', title: plain(row.title, 'Trigger'),
  subtitle: row.state === 'completed' ? 'Triggered run finished' : 'Triggered run did not finish', occurredAt: row.at, runId: row.runId,
});

interface PageRow {
  readonly at: number;
  readonly cursorId: string | number;
  readonly eligible: number;
  /** Whether the owner marked this occurrence done or snoozed it past now. */
  readonly hidden: number;
  readonly readAt: number | null;
  readonly snoozedUntil: number | null;
  readonly archivedAt: number | null;
}

type SnoozedItem = InboxItem & { readonly snoozedUntil: number };

/** How many items wait on the owner, however few are listed. */
type Totals = Pick<InboxHead['counts'], 'needs' | 'ready'>;

/** What one source lists, and where its next page starts when it was not read to its end. */
interface Part {
  readonly items: readonly InboxItem[];
  /** The rows passed over as still snoozed, for the host's head. */
  readonly snoozed: readonly SnoozedItem[];
  readonly more: InboxCursor | null;
  /** The rows it could have listed, hidden by the owner or not: for the questions, the cards that can stand for another item. */
  readonly eligible: readonly (string | number)[];
  /** What it holds in all, when that was asked for and is more than it lists. */
  readonly totals?: Totals;
}

interface Source {
  /** The tables whose changes can alter what it lists. */
  readonly tables: readonly string[];
  /** Whether an open card can stand for one of its items, so a change to the open cards alters it too. */
  readonly folds?: true;
  /** Whether it holds only open work that waits on the owner, never history, so that all of it is worth counting. */
  readonly waiting?: true;
  read(conn: Conn, now: number, after?: InboxCursor): Part;
  totals(conn: Conn, now: number): Totals;
  /** The kinds of the items it lists. */
  readonly kinds: readonly string[];
  /** Its items among `entityIds` as they now stand, hidden by the owner or not, without those it would not list. */
  find(conn: Conn, entityIds: readonly string[]): Candidate[];
}

/** A hidden row that is not done is snoozed: the host's head carries it, to bring it back while the engine sleeps. */
const snoozedOf = (row: PageRow, item: Candidate): SnoozedItem[] =>
  (row.archivedAt === null && row.snoozedUntil !== null ? [{ ...item, readAt: row.readAt, snoozedUntil: row.snoozedUntil }] : []);

/** The source `name` whose rows are `sql`'s pages, each drawn by `itemOf`, listing up to `limit` at a time. */
function sourceOf<Row extends object>(
  name: SourceName, sql: Statements, itemOf: (row: Row) => Candidate, options: Pick<Source, 'tables' | 'folds' | 'waiting' | 'kinds'> & { readonly limit?: number },
): Source {
  const { limit = LISTED, ...listens } = options;
  const read = (conn: Conn, now: number, after: Pick<InboxCursor, 'at' | 'id'> = NEWEST): Part => {
    const items: InboxItem[] = [];
    const snoozed: SnoozedItem[] = [];
    const eligible: (string | number)[] = [];
    let last = after;
    for (let page = 0; page < PAGES; page += 1) {
      const rows = conn.prepare(sql.page).all({ $now: now }, last.at, last.id) as unknown as (Row & PageRow)[];
      for (const row of rows) {
        const cursor = { at: row.at, id: String(row.cursorId) };
        if (!row.eligible) {
          last = cursor;
          continue;
        }
        if (!row.hidden && items.length === limit) return { items, snoozed, eligible, more: { source: name, ...last } };
        const candidate = itemOf(row);
        if (!row.hidden) items.push({ ...candidate, readAt: row.readAt });
        else if (snoozed.length < limit) snoozed.push(...snoozedOf(row, candidate));
        eligible.push(row.cursorId);
        // Older slices are never separate hints, even when the newest hint is hidden.
        if (name === 'train') return { items, snoozed, eligible, more: null };
        last = cursor;
      }
      if (rows.length < PAGE) return { items, snoozed, eligible, more: null };
    }
    return { items, snoozed, eligible, more: { source: name, ...last } };
  };
  const find = (conn: Conn, entityIds: readonly string[]): Candidate[] =>
    (conn.prepare(sql.rows).all(JSON.stringify(entityIds)) as unknown as (Row & PageRow)[]).filter((row) => row.eligible).map(itemOf);
  const totals = (conn: Conn, now: number): Totals => conn.prepare(sql.totals).get({ $now: now }) as unknown as Totals;
  return { ...listens, read, find, totals };
}

const SOURCES: Readonly<Record<SourceName, Source>> = {
  question: sourceOf('question', QUESTIONS, questionItem, { kinds: ['question', 'approval'], tables: [QUESTION_CARDS, 'sessions'], waiting: true }),
  slice: sourceOf('slice', HELD, heldItem, { kinds: ['slice'], tables: ['slices'], folds: true, waiting: true }),
  parkedPlaybook: sourceOf('parkedPlaybook', playbooks('awaiting_gate', 'Waiting for approval', `NOT ${GATE_ASKED}`), playbookItem('needs_you'), { kinds: ['playbook'], tables: ['runs'], folds: true, waiting: true }),
  failedPlaybook: sourceOf('failedPlaybook', playbooks('failed', 'Failed'), playbookItem('activity'), { kinds: ['playbook'], tables: ['runs'] }),
  release: sourceOf('release', RELEASES, releaseItem, { kinds: ['release'], tables: ['releases', 'milestones'], folds: true, waiting: true }),
  train: sourceOf('train', TRAIN, trainItem, { kinds: ['train'], tables: ['slices', 'releases', 'milestones', 'project_settings'] }),
  completion: sourceOf('completion', COMPLETED, completedItem, { kinds: ['completion'], tables: ['slices', 'milestones'], limit: FINISHED }),
  chat: sourceOf('chat', UNREAD, chatItem, { kinds: ['chat'], tables: ['sessions', QUESTION_CARDS] }),
  trigger: sourceOf('trigger', TRIGGERS, triggerItem, { kinds: ['trigger'], tables: ['workflow_triggers', 'runs'] }),
  checks: sourceOf('checks', CHECKS, checksItem, { kinds: ['checks'], tables: ['standing_consents'] }),
};
/** `question` comes first: whether it changed says whether the sources its cards stand in for must be read again. */
const NAMES = Object.keys(SOURCES) as SourceName[];

/**
 * The occurrence item `(kind, entityId)` now stands at, hidden by the owner or not, and whether it is a live blocker
 * (it may be snoozed, never marked done); null when the Inbox would not list it.
 */
export function inboxStanding(conn: Conn, kind: string, entityId: string): { readonly occurrence: string; readonly blocker: boolean } | null {
  for (const source of Object.values(SOURCES)) {
    if (!source.kinds.includes(kind)) continue;
    const item = source.find(conn, [entityId]).find((each) => each.kind === kind && each.entityId === entityId);
    if (item) return { occurrence: item.occurrence, blocker: source.waiting === true };
  }
  return null;
}

const BUCKETS = ['needs_you', 'ready_to_land', 'activity'] as const;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const rank = ({ bucket = 'activity' }: InboxItem): number => BUCKETS.indexOf(bucket);
const order = (a: InboxItem, b: InboxItem): number => rank(a) - rank(b)
  || b.occurredAt - a.occurredAt || compare(a.kind, b.kind) || compare(a.entityId, b.entityId);

/** What `parts` hold: a part's own totals where it has them, else what it lists. */
function countsOf(parts: readonly Part[]): InboxHead['counts'] {
  const counts = { needs: 0, ready: 0, unread: 0 };
  for (const { items, totals } of parts) {
    counts.needs += totals?.needs ?? items.filter((item) => item.bucket === 'needs_you').length;
    counts.ready += totals?.ready ?? items.filter((item) => item.bucket === 'ready_to_land').length;
    counts.unread += items.filter((item) => item.bucket === 'activity' && item.readAt === null).length;
  }
  return counts;
}

function combined(parts: readonly Part[]): ProjectInbox {
  return {
    items: parts.flatMap((part) => part.items).sort(order), counts: countsOf(parts),
    more: parts.flatMap((part) => part.more ?? []), done: [], snoozed: [],
  };
}

/** What the host keeps of the Inbox: the most important items, snoozed ones included, under the engine's own counts. */
function headOf(parts: readonly Part[]): InboxHead {
  const items = [
    ...parts.flatMap((part) => part.items).map((item) => ({ ...item, snoozedUntil: null })),
    ...parts.flatMap((part) => part.snoozed),
  ];
  return { items: items.sort(order).slice(0, INBOX_HEAD_CAP), counts: countsOf(parts) };
}

/** The newest `source` lists, with its totals when it was not read to its end: one that was has listed all it counts. */
function readCounted(source: Source, conn: Conn, now: number): Part {
  const part = source.read(conn, now);
  return source.waiting && part.more ? { ...part, totals: source.totals(conn, now) } : part;
}

/** Whether `changes` can alter what `source` lists; `cardsMoved`: whether the open cards that may stand for its items changed. */
const altered = ({ tables, folds }: Source, changes: Changes, cardsMoved: boolean): boolean =>
  changes.has('inbox_state') || (folds === true && cardsMoved) || tables.some((table) => changes.has(table));

/**
 * The newest of every source, or the one page `after` names, as `draw` puts it together. It keeps what each source last
 * listed, so a commit reads again only the sources it can alter, and answers a new value only when that value differs.
 * With `totals`, it also counts what waits on the owner past what is listed.
 */
function projection<V>(
  conn: Conn, now: () => number, draw: (parts: readonly Part[]) => V, { after, totals = false }: { readonly after?: InboxCursor | undefined; readonly totals?: boolean } = {},
): ViewSource<V> {
  // Set-aside pages can include any source. Watch all their tables without reading their open lists.
  const names = after === undefined ? NAMES : isAside(after.source) ? [] : [after.source];
  const parts = new Map<SourceName, Part>();
  /** Reads `name` again; answers whether what it lists changed, and whether what it could list did. */
  const refresh = (name: SourceName): { readonly listed: boolean; readonly eligible: boolean } => {
    const before = parts.get(name);
    const next = totals ? readCounted(SOURCES[name], conn, now()) : SOURCES[name].read(conn, now(), after);
    parts.set(name, next);
    return {
      listed: !isDeepStrictEqual([next.items, next.snoozed, next.more, next.totals], [before?.items, before?.snoozed, before?.more, before?.totals]), eligible: !isDeepStrictEqual(next.eligible, before?.eligible),
    };
  };
  const value = (): V => draw([...parts.values()]);
  return {
    tables: new Set(['inbox_state', ...(names.length ? names : NAMES).flatMap((name) => [...SOURCES[name].tables, ...(SOURCES[name].folds ? [QUESTION_CARDS, 'sessions'] : [])])]),
    load() {
      for (const name of names) refresh(name);
      return value();
    },
    update(current, changes: Changes) {
      // A chat that ends or is archived takes its cards with it: the questions show that, unless they were not all read.
      let cardsMoved = changes.has(QUESTION_CARDS) || (after !== undefined && changes.has('sessions'));
      let changed = false;
      for (const name of names) {
        if (!altered(SOURCES[name], changes, cardsMoved)) continue;
        const moved = refresh(name);
        changed ||= moved.listed;
        if (name === 'question') cardsMoved ||= moved.eligible || parts.get(name)?.more !== null;
      }
      if (!changed) return current;
      const next = value();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

/** What the owner did with an item, and when: marked it done at `at`, or snoozed it until then. */
interface SetAside { readonly id: string; readonly kind: string; readonly entityId: string; readonly occurrence: string; readonly readAt: number | null; readonly at: number }
// Both time indexes break ties by ascending rowid. Seek the remainder of a tie and the following times separately.
const SET_ASIDE = 'SELECT CAST(rowid AS TEXT) AS id, kind, entity_id AS entityId, occurrence, read_at AS readAt';
const DONE = `${SET_ASIDE}, archived_at AS at FROM inbox_state INDEXED BY inbox_state_archived
  WHERE archived_at IS NOT NULL`;
const SNOOZED = `${SET_ASIDE}, snoozed_until AS at FROM inbox_state INDEXED BY inbox_state_snooze
  WHERE snoozed_until > $now AND archived_at IS NULL`;
function asidePage(conn: Conn, source: AsideSource, now: number, after?: InboxCursor) {
  if (after && after.source !== source) return { entries: [], more: [] };
  const archived = source === 'archived';
  const base = archived ? DONE : SNOOZED;
  const time = archived ? 'archived_at' : 'snoozed_until';
  const orderBy = `ORDER BY ${time} ${archived ? 'DESC' : 'ASC'}, rowid`;
  const query = after === undefined ? `${base} ${orderBy}` : `
    SELECT * FROM (${base} AND ${time} = $at AND rowid > $id ORDER BY rowid)
    UNION ALL SELECT * FROM (${base} AND ${time} ${archived ? '<' : '>'} $at ${orderBy})`;
  const params = { ...(archived ? {} : { $now: now }), ...(after && { $at: after.at, $id: after.id }) };
  const rows = conn.prepare(`${query} LIMIT ${LISTED + 1}`).all(params) as unknown as SetAside[];
  const last = rows[LISTED - 1];
  // Advance by raw states even if every occurrence on this page has gone stale.
  const more = last && rows.length > LISTED ? [{ source, at: last.at, id: last.id }] : [];
  return { entries: heldAside(conn, rows.slice(0, LISTED)), more };
}
const ANSWERED = `SELECT ${QUESTION_COLUMNS}, i.updated_at AS at, ${QUESTION_OCCURRENCE} AS occurrence, substr(${card('$.answer')}, 1, ${TITLE_CHARS}) AS answer
  FROM items AS i INDEXED BY items_answered_recent CROSS JOIN sessions AS c ON c.id = i.session_id
  WHERE i.kind = 'question' AND ${card('$.state')} = 'answered' AND i.updated_at >= 0 AND i.hidden = 0 ORDER BY i.updated_at DESC, i.id DESC LIMIT ${LISTED}`;

/** The items `states` still hold for, in their order: one that changed or went since is no longer set aside. One lookup a source. */
function heldAside(conn: Conn, states: readonly SetAside[]): { readonly item: InboxItem; readonly at: number }[] {
  const items = new Map(Object.values(SOURCES).flatMap((source) => {
    const ids = states.filter((state) => source.kinds.includes(state.kind)).map((state) => state.entityId);
    return ids.length === 0 ? [] : source.find(conn, ids).map((item) => [`${item.kind}:${item.entityId}`, item] as const);
  }));
  return states.flatMap(({ kind, entityId, occurrence, readAt, at }) => {
    const item = items.get(`${kind}:${entityId}`);
    return item?.occurrence === occurrence ? [{ item: { ...item, readAt }, at }] : [];
  });
}

function setAside(conn: Conn, now: number, listed: ProjectInbox, after?: InboxCursor): ProjectInbox {
  const archives = asidePage(conn, 'archived', now, after);
  const snoozes = asidePage(conn, 'snoozed', now, after);
  const done = archives.entries.map((entry) => ({ ...entry, how: 'done' as const }));
  const answered = after ? [] : (conn.prepare(ANSWERED).all() as unknown as (QuestionRow & { answer: string | null })[]).map((row) => {
    const answer = plain(row.answer, '');
    return { item: { ...questionItem(row), readAt: null }, at: row.at, how: 'answered' as const, ...(answer === '' ? {} : { answer }) };
  });
  return {
    ...listed,
    more: [...listed.more, ...archives.more, ...snoozes.more],
    done: [...done, ...answered].sort((a, b) => b.at - a.at),
    snoozed: snoozes.entries.map(({ item, at }) => ({ item, until: at })),
  };
}

/** The earliest snooze still ahead at `now`: when the view must be read again though nothing is written. */
export const earliestSnooze = (conn: Conn, now: number): number | null =>
  (conn.prepare('SELECT min(snoozed_until) AS at FROM inbox_state WHERE snoozed_until > ?').get(now) as { at: number | null }).at;

/** The `inbox` view: the newest of every source and what the owner set aside, or the one page `after` names. */
export function inboxSource(conn: Conn, now: () => number, after?: InboxCursor): ViewSource<ProjectInbox> {
  const open = projection(conn, now, combined, { after });
  if (after && !isAside(after.source)) return open;
  let listed: ProjectInbox;
  const value = (): ProjectInbox => setAside(conn, now(), listed, after);
  return {
    tables: open.tables,
    load() {
      listed = open.load();
      return value();
    },
    update(current, changes) {
      listed = open.update(listed, changes);
      const next = value();
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}

/**
 * Sends the newest offered value once the one before it has flushed: at most one is in flight and one waits, which a
 * newer one replaces, so a stalled host never leaves superseded values queued. `flushed` resolves once none is left.
 */
export function latestSender<T>(send: (value: T) => Promise<void>): { offer(value: T): void; flushed(): Promise<void> } {
  let pending: { readonly value: T } | undefined;
  let sending: Promise<void> | undefined;
  const pump = async (): Promise<void> => {
    while (pending) {
      const { value } = pending;
      pending = undefined;
      try {
        await send(value);
      } catch (error) {
        console.error('relay-engine: reporting the Inbox failed:', error);
      }
    }
    sending = undefined;
  };
  return {
    offer(value) {
      pending = { value };
      sending ??= pump();
    },
    flushed: () => sending ?? Promise.resolve(),
  };
}

/** The head the engine reports to the host, kept up to date the same way as the view. */
export const inboxHeadSource = (conn: Conn, now: () => number): ViewSource<InboxHead> => projection(conn, now, headOf, { totals: true });
