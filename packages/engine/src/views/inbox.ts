// The project's one Inbox reader, projected live from the tables that own each item: open question and approval cards,
// owner holds, parked and failed Playbook runs, releases waiting on the owner, finished work, unread chats and trigger
// results. Each source is one statement through an index, capped, reading only inline columns (never `blobs/`); the
// owner's sparse `inbox_state` is then joined by primary key. Nothing here writes: state kept for an earlier occurrence
// of an item is simply ignored.
import { cleanPlainText, sliceStatusOf, type InboxItem, type LifecycleState, type ProjectInbox, type SliceHold } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { isDeepStrictEqual } from 'node:util';
import { RELEASE_NOT_YET, readySlice } from '../release/store';
import { OPEN_QUESTION } from './chat-queue';
import { OWNER_HELD } from './chat-reads';
import type { Changes, ViewSource } from './hub';

type Conn = Pick<SqlConnection, 'prepare'>;
type Candidate = Omit<InboxItem, 'readAt'>;

/** The most rows one source contributes. */
const ARM = 50;
/** The most finished slices listed. */
const FINISHED = 25;
const TITLE_CHARS = 200;

/** The open cards of chats the owner can still answer, through `items_open_questions`: the Inbox and `/all` count these. */
export const OPEN_CARDS_FROM = `FROM items AS i INDEXED BY items_open_questions CROSS JOIN sessions AS s ON s.id = i.session_id
  WHERE ${OPEN_QUESTION} AND i.hidden = 0 AND s.ended_at IS NULL AND s.archived_at IS NULL`;

const card = (path: string): string => `CASE WHEN json_valid(i.payload_json) THEN json_extract(i.payload_json, '${path}') END`;
const CHAT_TITLE = "coalesce(nullif(s.title, ''), s.agent_name)";

const QUESTIONS = `SELECT i.id, i.session_id AS sessionId, i.updated_at AS at, ${card('$.title')} AS title,
    ${card('$.questionKind')} AS questionKind, ${CHAT_TITLE} AS chat
  ${OPEN_CARDS_FROM} ORDER BY i.updated_at DESC, i.id DESC LIMIT ${ARM}`;

/* The `>= 0` bounds below turn an ordered walk of a partial index into a seek of it. */
const HELD = `SELECT s.id AS sliceId, s.title, s.state, s.hold_code AS code, s.hold_message AS reason, s.hold_since AS since
  FROM slices AS s INDEXED BY slices_hold_recent
  WHERE s.hold_code IS NOT NULL AND s.hold_since >= 0 AND s.${OWNER_HELD}
  ORDER BY s.hold_since DESC, s.id DESC LIMIT ${ARM}`;

const playbooks = (state: 'awaiting_gate' | 'failed'): string => `SELECT r.id AS runId, r.updated_at AS at, r.lead_session_id AS sessionId,
    CASE WHEN json_valid(r.pipeline_json) THEN json_extract(r.pipeline_json, '$.title') END AS title, substr(r.objective, 1, ${TITLE_CHARS}) AS objective
  FROM runs AS r INDEXED BY runs_thinking_recent
  WHERE r.slice_id IS NULL AND r.workflow_kind = 'thinking' AND r.state = '${state}' AND r.updated_at >= 0
  ORDER BY r.updated_at DESC, r.id DESC LIMIT ${ARM}`;
const PARKED = playbooks('awaiting_gate');
const FAILED = playbooks('failed');

const RELEASES = `SELECT r.id AS releaseId, r.state, r.updated_at AS at, coalesce(m.title, r.title) AS title, nullif(r.version, '') AS version
  FROM releases AS r INDEXED BY releases_open LEFT JOIN milestones AS m ON m.id = r.milestone_id
  WHERE r.released_at IS NULL AND r.updated_at >= 0 AND (r.state = 'held' OR (r.state = 'awaiting_gate' AND NOT (${RELEASE_NOT_YET})))
  ORDER BY r.updated_at DESC LIMIT ${ARM}`;

/** The newest finished slice a train cut now would carry, only while no release is open. */
const TRAIN = `SELECT s.id AS sliceId, s.title, s.updated_at AS at FROM slices AS s INDEXED BY slices_unpinned_recent
  WHERE s.state = 'completed' AND s.release_id IS NULL AND s.updated_at >= 0 AND ${readySlice('s')}
    AND NOT EXISTS (SELECT 1 FROM releases INDEXED BY releases_open WHERE released_at IS NULL AND updated_at >= 0)
  ORDER BY s.updated_at DESC, s.id DESC LIMIT 1`;

/** Each finished slice's occurrence is its completion event, which a later pin or release does not move. */
const COMPLETED = `SELECT s.id AS sliceId, s.title, s.updated_at AS updatedAt, s.pr_state AS prState,
    s.milestone_id AS milestoneId, m.title AS milestone, e.id AS eventId, e.at AS completedAt
  FROM slices AS s INDEXED BY slices_done_recent LEFT JOIN milestones AS m ON m.id = s.milestone_id
  LEFT JOIN pipeline_events AS e ON e.id = (SELECT n.id FROM pipeline_events AS n
    WHERE n.slice_id = s.id AND n.to_state = 'completed' AND n.from_state IS NOT 'completed' ORDER BY n.id DESC LIMIT 1)
  WHERE s.state IN ('completed', 'released') AND s.updated_at >= 0
  ORDER BY s.updated_at DESC, s.id DESC LIMIT ${FINISHED}`;

const UNREAD = `SELECT s.id AS sessionId, ${CHAT_TITLE} AS title, s.last_notify_ordinal AS ordinal, s.updated_at AS at
  FROM sessions AS s INDEXED BY sessions_unread
  WHERE s.parent_session_id IS NULL AND s.dispatch_id IS NULL AND s.ended_at IS NULL AND s.archived_at IS NULL
    AND s.last_notify_ordinal > s.last_read_ordinal AND s.updated_at >= 0
  ORDER BY s.updated_at DESC, s.id DESC LIMIT ${ARM}`;

/** Triggers whose newest ended run the owner has not seen; bounded by the triggers they made. */
const TRIGGERS = `SELECT t.id AS triggerId, coalesce(nullif(t.name, ''), t.workflow_slug) AS title, r.id AS runId, r.state, r.ended_at AS at
  FROM workflow_triggers AS t INDEXED BY workflow_triggers_created
  JOIN runs AS r ON r.id = (SELECT n.id FROM runs AS n WHERE n.trigger_id = t.id AND n.ended_at IS NOT NULL ORDER BY n.created_at DESC LIMIT 1)
  WHERE t.created_at >= 0 AND r.ended_at > coalesce(t.last_read_at, 0)
  ORDER BY t.created_at DESC LIMIT ${ARM}`;

/** The owner's state for the items `?` (a JSON array of `[kind, entityId]`), each by primary key. */
const STATES = `SELECT s.kind, s.entity_id AS entityId, s.occurrence, s.read_at AS readAt, s.snoozed_until AS snoozedUntil,
    s.archived_at AS archivedAt
  FROM json_each(?) AS k CROSS JOIN inbox_state AS s ON s.kind = k.value ->> 0 AND s.entity_id = k.value ->> 1`;

/** Whether any item of ids `?` is a question or approval card, by rowid. */
export const CARD_PROBE = "SELECT 1 FROM items WHERE id IN (SELECT value FROM json_each(?)) AND +kind = 'question' LIMIT 1";

const plain = (text: string | null, fallback: string): string => cleanPlainText(text ?? '').slice(0, TITLE_CHARS) || fallback;

function rows<T>(conn: Conn, sql: string): T[] {
  return conn.prepare(sql).all() as unknown as T[];
}

function questions(conn: Conn): Candidate[] {
  type Row = { id: number; sessionId: NonNullable<Candidate['sessionId']>; at: number; title: string | null; questionKind: string | null; chat: string };
  return rows<Row>(conn, QUESTIONS).map((row) => {
    const approval = row.questionKind === 'approval';
    return {
      kind: approval ? 'approval' : 'question', entityId: String(row.id), occurrence: String(row.at), bucket: 'needs_you',
      title: plain(row.title, approval ? 'Approval needed' : 'Question'), subtitle: plain(row.chat, ''), occurredAt: row.at, sessionId: row.sessionId,
    };
  });
}

function heldSlices(conn: Conn): Candidate[] {
  type Row = SliceHold & { sliceId: NonNullable<Candidate['sliceId']>; title: string; state: LifecycleState };
  return rows<Row>(conn, HELD).map(({ sliceId, title, state, code, reason, since }) => ({
    kind: 'slice', entityId: sliceId, occurrence: `${code}:${since}`, bucket: 'needs_you', title: plain(title, 'Build'),
    subtitle: sliceStatusOf({ state, hold: { code, reason, since } }).label, occurredAt: since, sliceId,
  }));
}

function playbookRuns(conn: Conn): Candidate[] {
  type Row = { runId: NonNullable<Candidate['runId']>; at: number; sessionId: Candidate['sessionId'] | null; title: string | null; objective: string };
  const of = (sql: string, bucket: Candidate['bucket'], label: string): Candidate[] => rows<Row>(conn, sql).map((row) => ({
    kind: 'playbook', entityId: row.runId, occurrence: `${label}:${row.at}`, bucket, title: plain(row.title, 'Playbook'),
    subtitle: `${label}: ${plain(row.objective, '')}`, occurredAt: row.at, runId: row.runId,
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
  }));
  return [...of(PARKED, 'needs_you', 'Waiting for approval'), ...of(FAILED, 'activity', 'Failed')];
}

function releases(conn: Conn): Candidate[] {
  type Row = { releaseId: string; state: string; at: number; title: string; version: string | null };
  const open = rows<Row>(conn, RELEASES).map((row): Candidate => ({
    kind: 'release', entityId: row.releaseId, occurrence: `${row.state}:${row.at}`, bucket: row.state === 'held' ? 'needs_you' : 'ready_to_land',
    title: plain(row.version === null ? row.title : `${row.title} ${row.version}`, 'Release'),
    subtitle: row.state === 'held' ? 'Release is on hold' : 'Release is waiting for your go-ahead', occurredAt: row.at, releaseId: row.releaseId,
  }));
  const train = rows<{ sliceId: string; title: string; at: number }>(conn, TRAIN).map((row): Candidate => ({
    kind: 'train', entityId: 'next', occurrence: `${row.sliceId}:${row.at}`, bucket: 'ready_to_land',
    title: 'Finished work is ready to release', subtitle: plain(row.title, ''), occurredAt: row.at,
  }));
  return [...open, ...train];
}

function finished(conn: Conn): Candidate[] {
  type Row = {
    sliceId: NonNullable<Candidate['sliceId']>; title: string; updatedAt: number; prState: string | null; milestoneId: string | null;
    milestone: string | null; eventId: number | null; completedAt: number | null;
  };
  return rows<Row>(conn, COMPLETED).map((row) => {
    const place = row.milestoneId === null ? 'Quick task' : plain(row.milestone, '');
    return {
      kind: 'completion', entityId: row.sliceId, occurrence: String(row.eventId ?? 'imported'), bucket: 'activity', title: plain(row.title, 'Build'),
      subtitle: row.prState === 'open' ? `${place} · Pull request open` : place, occurredAt: row.completedAt ?? row.updatedAt, sliceId: row.sliceId,
    };
  });
}

/** One unread reply per chat, except a chat whose open card is already listed, and one result per trigger not already listed. */
function unread(conn: Conn, listed: readonly Candidate[]): Candidate[] {
  const asking = new Set(listed.flatMap((item) => (item.kind === 'question' || item.kind === 'approval' ? [item.sessionId] : [])));
  const shownRuns = new Set(listed.flatMap((item) => item.runId ?? []));
  type Chat = { sessionId: NonNullable<Candidate['sessionId']>; title: string; ordinal: number; at: number };
  type Trigger = { triggerId: string; title: string; runId: NonNullable<Candidate['runId']>; state: string; at: number };
  const chats = rows<Chat>(conn, UNREAD).filter((row) => !asking.has(row.sessionId)).map((row): Candidate => ({
    kind: 'chat', entityId: row.sessionId, occurrence: String(row.ordinal), bucket: 'activity', title: plain(row.title, 'Chat'),
    subtitle: 'New reply', occurredAt: row.at, sessionId: row.sessionId,
  }));
  const triggers = rows<Trigger>(conn, TRIGGERS).filter((row) => !shownRuns.has(row.runId)).map((row): Candidate => ({
    kind: 'trigger', entityId: row.triggerId, occurrence: row.runId, bucket: 'activity', title: plain(row.title, 'Trigger'),
    subtitle: row.state === 'completed' ? 'Triggered run finished' : 'Triggered run did not finish', occurredAt: row.at, runId: row.runId,
  }));
  return [...chats, ...triggers];
}

interface State {
  readonly kind: string;
  readonly entityId: string;
  readonly occurrence: string;
  readonly readAt: number | null;
  readonly snoozedUntil: number | null;
  readonly archivedAt: number | null;
}

const keyOf = (item: Pick<Candidate, 'kind' | 'entityId'>): string => JSON.stringify([item.kind, item.entityId]);

/** `candidates` as the owner sees them at `now`: without the done and still-snoozed ones, each with when it was read. */
function withState(conn: Conn, candidates: readonly Candidate[], now: number): InboxItem[] {
  const keys = JSON.stringify(candidates.map((item) => [item.kind, item.entityId]));
  const states = new Map((conn.prepare(STATES).all(keys) as unknown as State[]).map((state) => [keyOf(state), state]));
  return candidates.flatMap((item) => {
    const kept = states.get(keyOf(item));
    const state = kept?.occurrence === item.occurrence ? kept : undefined;
    if (state && (state.archivedAt !== null || (state.snoozedUntil ?? 0) > now)) return [];
    return [{ ...item, readAt: state?.readAt ?? null }];
  });
}

const BUCKETS = ['needs_you', 'ready_to_land', 'activity'] as const;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const order = (a: InboxItem, b: InboxItem): number => BUCKETS.indexOf(a.bucket) - BUCKETS.indexOf(b.bucket)
  || b.occurredAt - a.occurredAt || compare(a.kind, b.kind) || compare(a.entityId, b.entityId);

function readInbox(conn: Conn, now: number): ProjectInbox {
  const listed = [...questions(conn), ...heldSlices(conn), ...playbookRuns(conn), ...releases(conn), ...finished(conn)];
  const items = withState(conn, [...listed, ...unread(conn, listed)], now).sort(order);
  const inBucket = (bucket: InboxItem['bucket']): InboxItem[] => items.filter((item) => item.bucket === bucket);
  return {
    items,
    counts: {
      needs: inBucket('needs_you').length, ready: inBucket('ready_to_land').length,
      unread: inBucket('activity').filter((item) => item.readAt === null).length,
    },
  };
}

/** `items` is not here: a chat streams into it, so its changes count only when a card is among them. */
const TABLES = ['slices', 'milestones', 'runs', 'releases', 'sessions', 'workflow_triggers', 'project_settings', 'inbox_state'];

/** The `inbox` view, re-read on a change to a source and published only when what it lists differs. */
export function inboxSource(conn: Conn, now: () => number): ViewSource<ProjectInbox> {
  const touched = (changes: Changes): boolean => TABLES.some((table) => changes.has(table))
    || (changes.has('items') && conn.prepare(CARD_PROBE).get(JSON.stringify([...changes.get('items')!])) !== undefined);
  return {
    tables: new Set([...TABLES, 'items']),
    load: () => readInbox(conn, now()),
    update(current, changes) {
      if (!touched(changes)) return current;
      const next = readInbox(conn, now());
      return isDeepStrictEqual(next, current) ? current : next;
    },
  };
}
