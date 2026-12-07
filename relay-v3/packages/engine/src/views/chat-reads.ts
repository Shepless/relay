// Chats as `project.db` holds them, read for the `chat.*` procedures, the `chats` and `needs` views and the `chat`
// stream. A chat is a top-level session (not a worker's, not a helper's); a transcript turn is one visible message item
// of it, numbered by the item's ordinal within the session so a page or a stream resumes through `(session_id, ordinal)`.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';

type Conn = Pick<SqlConnection, 'prepare'>;
type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type Turn = RpcOutput<'chat.transcript'>['turns'][number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];

/** Reads a payload kept in `blobs/` by its hash. */
export type ReadBlob = (hash: string) => string;

/** How many rows a page holds when the caller names no `limit`. */
const PAGE = 50;

/** The message item kinds a transcript shows: what the owner (or Relay) asked, and what the agent answered. */
const AGENT_KINDS = "'assistant_message', 'agent_message_chunk'";
const MESSAGE_KINDS = `('user_message', ${AGENT_KINDS})`;

/** A page query twice over: its first page, and the page before cursor `?` (the second-to-last parameter). */
interface Paged {
  readonly first: string;
  readonly before: string;
}

/**
 * `SELECT … WHERE where [AND cursor < ?] tail`: two constant statements, so the cursor bounds the index seek rather
 * than an `?1 IS NULL OR` filter that SQLite cannot seek on.
 */
const paged = (select: string, where: string, cursor: string, tail: string): Paged => ({
  first: `${select} WHERE ${where} ${tail}`,
  before: `${select} WHERE ${where} AND ${cursor} < ? ${tail}`,
});

/** The Lead's chats are `lead` whatever the Lead agent is named (v2 and `ChatWrites` name it `Lead`). */
const SUMMARY_COLUMNS = `id AS sessionId, coalesce(nullif(title, ''), agent_name) AS title,
  CASE WHEN is_primary_lead = 1 OR lower(agent_name) = 'lead' THEN 'lead' ELSE agent_name END AS role,
  CASE WHEN state = 'closed' THEN 'closed' WHEN state = 'running' THEN 'running' WHEN state = 'needs_user' THEN 'waiting'
    ELSE 'idle' END AS state,
  ended_at IS NOT NULL AS done, NULL AS folder, updated_at AS updatedAt`;

/** A chat is a session nobody dispatched and no other chat started. */
const TOP = 'parent_session_id IS NULL AND dispatch_id IS NULL';

/** Open chats come newest first through the open-sessions index; with done ones too the table is read in that order. */
const LIST_OPEN = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions`, `ended_at IS NULL AND ${TOP}`, 'updated_at', 'ORDER BY updated_at DESC LIMIT ?');
const LIST_ALL = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions`, TOP, 'updated_at', 'ORDER BY updated_at DESC LIMIT ?');
const ONE = `SELECT ${SUMMARY_COLUMNS}, runner_kind AS runner, model_id AS model, effort FROM sessions WHERE id = ?`;

/** A message item with its author settled once its payload is read (inline, or from `blobs/`). */
const MESSAGE_COLUMNS = `i.kind IN (${AGENT_KINDS}) AS agent, json_extract(i.payload_json, '$.source') AS source,
  json_extract(i.payload_json, '$.text') AS text, b.hash AS hash
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id`;
const TURN_SELECT = `SELECT i.ordinal AS id, i.created_at AS at, ${MESSAGE_COLUMNS}`;
const VISIBLE = `i.session_id = ? AND i.kind IN ${MESSAGE_KINDS} AND i.hidden = 0`;
/** The newest turns before a turn, newest first; the caller turns them back into reading order. */
const TURNS_BEFORE = paged(TURN_SELECT, VISIBLE, 'i.ordinal', 'ORDER BY i.ordinal DESC LIMIT ?');
/** The oldest turns after `after`, oldest first. */
const TURNS_AFTER = `${TURN_SELECT} WHERE ${VISIBLE} AND i.ordinal > ? ORDER BY i.ordinal LIMIT ?`;

/**
 * What was typed into chats, newest first, numbered by item id. Relay's own inline messages are left out here; one
 * kept in `blobs/` is known only once read, so `sent` leaves it out then.
 */
const SENT = paged(`SELECT 0 AS agent, NULL AS source, json_extract(i.payload_json, '$.text') AS text, b.hash AS hash
  FROM items AS i LEFT JOIN item_blobs AS b ON b.item_id = i.id`,
`i.kind = 'user_message' AND coalesce(json_extract(i.payload_json, '$.source'), 'owner') <> 'system'`, 'i.id', 'ORDER BY i.id DESC LIMIT ?');

/**
 * What needs the owner: an open chat waiting on them (through the open-sessions index) and a slice held for them
 * (through the held-slices index). The id says which, so `chat.inbox` dismisses the right one.
 */
const NEEDS = `SELECT 'chat:' || id AS id, id AS sessionId, NULL AS sliceId, coalesce(nullif(title, ''), agent_name) AS title,
    updated_at AS at FROM sessions WHERE ended_at IS NULL AND state = 'needs_user'
  UNION ALL
  SELECT 'slice:' || id, NULL, id, title, updated_at FROM slices WHERE hold_kind = 'owner'
  ORDER BY at DESC, id`;

interface SummaryRow extends Omit<ChatSummary, 'done'> {
  readonly done: number;
}

/** A message item as stored: its text and source inline, or its whole payload in `blobs/` under `hash`. */
interface MessageRow {
  readonly agent: number;
  readonly source: string | null;
  readonly text: string | null;
  readonly hash: string | null;
}

interface TurnRow extends MessageRow {
  readonly id: number;
  readonly at: number;
}

const summary = ({ done, ...row }: SummaryRow): ChatSummary => ({ ...row, done: done === 1 });

/** Who wrote a message and what it says, its payload read from `blobs/` when it was too large to keep inline. */
function message(row: MessageRow, readBlob: ReadBlob): Pick<Turn, 'author' | 'text'> {
  const payload = row.hash === null ? row : JSON.parse(readBlob(row.hash)) as { source?: unknown; text?: unknown };
  const author = row.agent === 1 ? 'agent' : payload.source === 'system' ? 'system' : 'owner';
  return { author, text: typeof payload.text === 'string' ? payload.text : '' };
}

/** Up to `limit + 1` rows of `query` (the extra one says more remain), before cursor `before` when one is given. */
function page(conn: Conn, query: Paged, args: readonly (string | number)[], before: number | undefined, limit: number): unknown[] {
  return before === undefined
    ? conn.prepare(query.first).all(...args, limit + 1)
    : conn.prepare(query.before).all(...args, before, limit + 1);
}

export class ChatReads {
  constructor(
    private readonly conn: Conn,
    private readonly readBlob: ReadBlob,
  ) {}

  /** A page of chats, newest first (`before` an update time). Chats are not filed in folders here, so a folder holds none. */
  list(input: RpcInput<'chat.list'>): RpcOutput<'chat.list'> {
    if (input.folder !== undefined) return { chats: [], folders: [], more: false };
    const limit = input.limit ?? PAGE;
    const rows = page(this.conn, input.includeDone ? LIST_ALL : LIST_OPEN, [], input.before, limit) as unknown as SummaryRow[];
    return { chats: rows.slice(0, limit).map(summary), folders: [], more: rows.length > limit };
  }

  /** One chat with the options it runs on; an unknown chat throws. */
  item(sessionId: string): RpcOutput<'chat.item'> {
    const row = this.conn.prepare(ONE).get(sessionId) as (SummaryRow & { runner: string; model: string | null; effort: string | null }) | undefined;
    if (!row) throw new Error(`No chat ${sessionId}`);
    const { runner, model, effort, ...chat } = row;
    const options: Record<string, string> = { runner };
    if (model !== null) options['model'] = model;
    if (effort !== null) options['effort'] = effort;
    return { chat: summary(chat), options };
  }

  /** The newest turns before `before` (a turn id), in reading order, and whether older ones remain. */
  transcript(sessionId: string, before: number | undefined, limit = PAGE): RpcOutput<'chat.transcript'> {
    const rows = page(this.conn, TURNS_BEFORE, [sessionId], before, limit) as unknown as TurnRow[];
    return { turns: rows.slice(0, limit).reverse().map((row) => this.turn(row)), more: rows.length > limit };
  }

  /** The turns after turn `after`, oldest first, at most `limit`, and whether more follow. */
  turnsAfter(sessionId: string, after: number, limit = PAGE): RpcOutput<'chat.transcript'> {
    const rows = this.conn.prepare(TURNS_AFTER).all(sessionId, after, limit + 1) as unknown as TurnRow[];
    return { turns: rows.slice(0, limit).map((row) => this.turn(row)), more: rows.length > limit };
  }

  sent(input: RpcInput<'chat.sentHistory'>): RpcOutput<'chat.sentHistory'> {
    const limit = input.limit ?? PAGE;
    const rows = page(this.conn, SENT, [], input.before, limit) as unknown as MessageRow[];
    const typed = rows.slice(0, limit).map((row) => message(row, this.readBlob)).filter((sent) => sent.author === 'owner');
    return { messages: typed.map((sent) => sent.text), more: rows.length > limit };
  }

  needs(): RpcOutput<'chat.inbox'> {
    return { needs: this.conn.prepare(NEEDS).all() as unknown as Need[] };
  }

  private turn(row: TurnRow): Turn {
    return { id: row.id, ...message(row, this.readBlob), at: row.at };
  }
}
