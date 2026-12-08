// Chats as `project.db` holds them, read for the `chat.*` procedures, the `chats` and `needs` views and the `chat`
// stream. A chat is a top-level session (not a worker's, not a helper's); its transcript is its visible items, numbered
// by ordinal within the session so a page or a stream resumes through `(session_id, ordinal)`. A message still queued
// is not in it yet: it is given in the chat's queue instead (`ChatQueue`).
import { OWNER_HOLD_CODES, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { searchChatItems, type SqlConnection } from '@relay-v3/storage';
import { chatItem, chunkOf, ITEM_COLUMNS, SHOWN_KINDS, type ItemRow, type ReadBlob } from './chat-items';
import { queuedMessages } from './chat-queue';

type Conn = Pick<SqlConnection, 'prepare'>;
type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type RunningAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type Transcript = RpcOutput<'chat.transcript'>;
type TurnMeta = NonNullable<Transcript['turnMeta']>[number];
type ChatContext = RpcOutput<'chat.item'>['context'];

/** How many rows a page holds when the caller names no `limit`. */
const PAGE = 50;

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
  ended_at IS NOT NULL AS done, NULL AS folder, updated_at AS updatedAt, last_notify_ordinal > last_read_ordinal AS unread`;

/** A chat is a session nobody dispatched and no other chat started. */
const TOP = 'parent_session_id IS NULL AND dispatch_id IS NULL';

/** Open chats come newest first through the open-sessions index; with done ones too the table is read in that order. */
const LIST_OPEN = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions`, `ended_at IS NULL AND ${TOP}`, 'updated_at', 'ORDER BY updated_at DESC LIMIT ?');
const LIST_ALL = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions`, TOP, 'updated_at', 'ORDER BY updated_at DESC LIMIT ?');
const ONE = `SELECT ${SUMMARY_COLUMNS}, runner_kind AS runner, model_id AS model, effort, draft_text AS draftText FROM sessions WHERE id = ?`;

const ITEM_SELECT = `SELECT ${ITEM_COLUMNS}`;
/** The items of chat `session` (an SQL parameter) a transcript shows: none of a message still queued. */
const visible = (session: string): string =>
  `i.session_id = ${session} AND i.kind IN ${SHOWN_KINDS} AND i.hidden = 0 AND t.state IS NOT 'queued'`;
const VISIBLE = visible('?');
/** The newest items before an ordinal, newest first; the caller turns them back into reading order. */
const ITEMS_BEFORE = paged(ITEM_SELECT, VISIBLE, 'i.ordinal', 'ORDER BY i.ordinal DESC LIMIT ?');
/** Items past ordinal `?2`, oldest first, at most `?3`: one seek of the chat's ordinal range, stopping at the limit. */
const ITEMS_AFTER = `${ITEM_SELECT} WHERE ${visible('?1')} AND i.ordinal > ?2 ORDER BY i.ordinal LIMIT ?3`;
/**
 * `ITEMS_AFTER`, and the items revised since last read (ids as the JSON array `?3`), oldest first, at most `?4`: two
 * bounded seeks (the chat's ordinal range up to the limit, the revised ids by rowid) rather than an `OR` that would walk
 * every item of the chat. The unary `+` on the second branch's `i.session_id` keeps SQLite on the rowids there.
 */
const ITEMS_SINCE = `SELECT * FROM (${ITEM_SELECT} WHERE ${visible('?1')} AND i.ordinal > ?2 ORDER BY i.ordinal LIMIT ?4)
  UNION SELECT * FROM (${ITEM_SELECT} WHERE i.id IN (SELECT value FROM json_each(?3)) AND +${visible('?1')})
  ORDER BY ordinal LIMIT ?4`;
/** The chat of each item committed (ids `?1`) or in a turn changed (ids `?2`): by rowid, and through `items_turn`. */
const REVISED = `SELECT id, session_id AS sessionId FROM items WHERE id IN (SELECT value FROM json_each(?1))
  UNION SELECT id, session_id FROM items WHERE turn_id IN (SELECT value FROM json_each(?2))`;

/**
 * Each turn of ids `?` (a JSON array) as `turnMeta`, by primary key. A v2 turn's own state words read as the nearest
 * the contract knows; a turn that ran before its quality was recorded has none.
 */
const TURN_META = `SELECT id AS turnId, runner_kind AS runner, model_id AS model, effort,
    CASE WHEN state IN ('queued', 'running', 'done', 'failed', 'stopped') THEN state
      WHEN state IN ('cancelled', 'interrupted') THEN 'stopped' ELSE 'done' END AS state,
    started_at AS startedAt, ended_at AS endedAt, active_ms AS activeMs, wait_ms AS waitMs, input_tokens AS inputTokens,
    output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
    thought_tokens AS thoughtTokens, context_used AS contextUsed, context_size AS contextSize, telemetry_quality AS telemetryQuality,
    replaced_kind AS replacedKind, supersedes_turn_id AS supersedesTurnId
  FROM turns WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`;
/** How full the chat's context window was after its latest turn that said: one reverse seek of its turns by ordinal. */
const CONTEXT = `SELECT context_used AS used, context_size AS size, coalesce(telemetry_quality, 'partial') AS quality FROM turns
  WHERE session_id = ? AND context_used IS NOT NULL AND context_size IS NOT NULL ORDER BY ordinal DESC LIMIT 1`;

/**
 * What was typed into chats (`SENT_ALL`) or into one chat (`SENT_IN`, through its user-message index), newest first,
 * numbered by item id; Relay's own messages are left out once read.
 */
const TYPED = `i.kind = 'user_message' AND i.hidden = 0 AND coalesce(json_extract(i.payload_json, '$.source'), 'owner') <> 'system'`;
const SENT_ALL = paged(ITEM_SELECT, TYPED, 'i.id', 'ORDER BY i.id DESC LIMIT ?');
const SENT_IN = paged(ITEM_SELECT, `i.session_id = ? AND ${TYPED}`, 'i.id', 'ORDER BY i.id DESC LIMIT ?');

/**
 * The live agent sessions of Lead's work, newest first, at most `?`: each worker of an open coordinated run (no slice:
 * slice builds show on the board) through `runs_open`, its state its dispatch's, kept once ended until the run
 * finishes; each consult still answering and each open side chat with another agent than Lead, through `sessions_open`.
 * `CROSS JOIN` (runs first) and the unary `+`s keep SQLite on those open-row indexes, never on ones that grow with every
 * run and chat ever kept.
 */
const RUNNING = `SELECT s.id AS sessionId, s.agent_name AS agent, coalesce(nullif(s.title, ''), s.agent_name) AS title, 'worker' AS kind,
    CASE WHEN d.ended_at IS NULL THEN 'running' WHEN d.outcome = 'succeeded' THEN 'done' ELSE 'failed' END AS state,
    d.created_at AS startedAt, d.ended_at AS endedAt
  FROM runs AS r CROSS JOIN step_dispatches AS d ON d.run_id = r.id CROSS JOIN sessions AS s ON s.dispatch_id = d.id
  WHERE r.ended_at IS NULL AND +r.slice_id IS NULL AND +r.release_id IS NULL
  UNION ALL
  SELECT id, agent_name, coalesce(nullif(title, ''), agent_name), CASE WHEN parent_session_id IS NULL THEN 'chat' ELSE 'consult' END,
    'running', created_at, NULL FROM sessions
  WHERE ended_at IS NULL AND +dispatch_id IS NULL AND is_primary_lead = 0 AND lower(agent_name) <> 'lead'
  ORDER BY startedAt DESC, sessionId LIMIT ?`;

/** A slice held for the owner (a gate wait among them), through `slices_held`: the one predicate Needs You and `/all` share. */
export const OWNER_HELD = `hold_code IN (${OWNER_HOLD_CODES.map((code) => `'${code}'`).join(', ')})`;

/**
 * What needs the owner: an open chat waiting on them (through the open-sessions index) and a slice held for them
 * (through the held-slices index). The id says which, so `chat.inbox` dismisses the right one.
 */
const NEEDS = `SELECT 'chat:' || id AS id, id AS sessionId, NULL AS sliceId, coalesce(nullif(title, ''), agent_name) AS title,
    updated_at AS at FROM sessions WHERE ended_at IS NULL AND state = 'needs_user'
  UNION ALL
  SELECT 'slice:' || id, NULL, id, title, updated_at FROM slices WHERE ${OWNER_HELD}
  ORDER BY at DESC, id`;

interface SummaryRow extends Omit<ChatSummary, 'done' | 'unread'> {
  readonly done: number;
  readonly unread: number;
}

const summary = ({ done, unread, ...row }: SummaryRow): ChatSummary => ({ ...row, done: done === 1, unread: unread === 1 });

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

  /**
   * A page of chats, newest first (`before` an update time), the first page with the live agent sessions when any. Chats are not
   * filed in folders here, so a folder holds none.
   */
  list(input: RpcInput<'chat.list'>): RpcOutput<'chat.list'> {
    if (input.folder !== undefined) return { chats: [], folders: [], more: false };
    const limit = input.limit ?? PAGE;
    const rows = page(this.conn, input.includeDone ? LIST_ALL : LIST_OPEN, [], input.before, limit) as unknown as SummaryRow[];
    const chats = { chats: rows.slice(0, limit).map(summary), folders: [], more: rows.length > limit };
    const running = input.before === undefined ? this.conn.prepare(RUNNING).all(PAGE) as unknown as RunningAgent[] : [];
    return running.length > 0 ? { ...chats, running } : chats;
  }

  /** One chat with the options it runs on; an unknown chat throws. */
  item(sessionId: string): RpcOutput<'chat.item'> {
    const row = this.conn.prepare(ONE).get(sessionId) as (SummaryRow & { runner: string; model: string | null; effort: string | null; draftText: string }) | undefined;
    if (!row) throw new Error(`No chat ${sessionId}`);
    const { runner, model, effort, draftText, ...chat } = row;
    const options: Record<string, string> = { runner };
    if (model !== null) options['model'] = model;
    if (effort !== null) options['effort'] = effort;
    const context = (this.conn.prepare(CONTEXT).get(sessionId) as NonNullable<ChatContext> | undefined) ?? null;
    return { chat: summary(chat), options, draftText, context };
  }

  /** The newest items before `before` (an ordinal), in reading order, and whether older ones remain; the first page has the queue. */
  transcript(sessionId: string, before: number | undefined, limit = PAGE): RpcOutput<'chat.transcript'> {
    const rows = page(this.conn, ITEMS_BEFORE, [sessionId], before, limit) as unknown as ItemRow[];
    const chunk = this.withTurnMeta(chunkOf(rows.slice(0, limit).reverse(), this.readBlob, rows.length > limit));
    return before === undefined ? { ...chunk, queued: this.queue(sessionId) } : chunk;
  }

  /** Chat `sessionId`'s queued messages, in the order they are taken. */
  queue(sessionId: string): NonNullable<RpcOutput<'chat.transcript'>['queued']> {
    return queuedMessages(this.conn, this.readBlob, sessionId);
  }

  /** The items past ordinal `after` and those of `revised` (item ids), oldest first, at most `limit`, and whether more follow. */
  itemsSince(sessionId: string, after: number, revised: readonly number[], limit = PAGE): RpcOutput<'chat.transcript'> {
    const rows = (revised.length === 0
      ? this.conn.prepare(ITEMS_AFTER).all(sessionId, after, limit + 1)
      : this.conn.prepare(ITEMS_SINCE).all(sessionId, after, JSON.stringify(revised), limit + 1)) as unknown as ItemRow[];
    return this.withTurnMeta(chunkOf(rows.slice(0, limit), this.readBlob, rows.length > limit));
  }

  /** `chunk` with the `turnMeta` of each turn its items belong to, read in one query; none when its items have no turn. */
  private withTurnMeta(chunk: Transcript): Transcript {
    const turnIds = [...new Set((chunk.items ?? []).flatMap((item) => (item.turnId === null ? [] : [item.turnId])))];
    if (turnIds.length === 0) return chunk;
    return { ...chunk, turnMeta: this.conn.prepare(TURN_META).all(JSON.stringify(turnIds)) as unknown as TurnMeta[] };
  }

  /** The items committed (`itemIds`) or whose turn changed (`turnIds`), by the chat they are in, in one read. */
  revisedByChat(itemIds: readonly number[], turnIds: readonly number[]): Map<string, number[]> {
    const rows = this.conn.prepare(REVISED).all(JSON.stringify(itemIds), JSON.stringify(turnIds)) as unknown as { id: number; sessionId: string }[];
    const byChat = new Map<string, number[]>();
    for (const { id, sessionId } of rows) {
      const ids = byChat.get(sessionId);
      if (ids) ids.push(id);
      else byChat.set(sessionId, [id]);
    }
    return byChat;
  }

  /** What the owner typed, newest first: into chat `sessionId` when one is named, else into every chat. */
  sent(input: RpcInput<'chat.sentHistory'>): RpcOutput<'chat.sentHistory'> {
    const limit = input.limit ?? PAGE;
    const scoped = input.sessionId === undefined ? page(this.conn, SENT_ALL, [], input.before, limit) : page(this.conn, SENT_IN, [input.sessionId], input.before, limit);
    const rows = scoped as unknown as ItemRow[];
    const typed = rows.slice(0, limit).flatMap((row) => {
      const item = chatItem(row, this.readBlob)?.item;
      return item?.kind === 'user_message' && item.source === 'owner' ? [item.text] : [];
    });
    return { messages: typed, more: rows.length > limit };
  }

  needs(): RpcOutput<'chat.inbox'> {
    return { needs: this.conn.prepare(NEEDS).all() as unknown as Need[] };
  }
}

/**
 * Chat `sessionId`'s messages matching `query`, newest first, through the search index (`searchChatItems`): an ACP
 * text run is the assistant message it shows as.
 */
export function searchChat(conn: SqlConnection, { sessionId, query, limit }: RpcInput<'chat.search'>): RpcOutput<'chat.search'> {
  const { matches, total } = searchChatItems(conn, sessionId, query, limit ?? PAGE);
  return { total, matches: matches.map((match) => ({ ...match, kind: match.kind === 'user_message' ? 'user_message' : 'assistant_message' })) };
}
