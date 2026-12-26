// Chats as `project.db` holds them, read for the `chat.*` procedures, the `chats` and `needs` views and the `chat`
// stream. A chat is a top-level session (not a worker's, not a helper's); its transcript is its visible items, numbered
// by ordinal within the session so a page or a stream resumes through `(session_id, ordinal)`. A message still queued
// is not in it yet: it is given in the chat's queue instead (`ChatQueue`).
import { OWNER_HOLD_CODES, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { searchChatItems, type SqlConnection } from '@relay-v3/storage';
import { createHash } from 'node:crypto';
import { blobText, chatItem, chunkOf, ITEM_COLUMNS, payloadOf, SHOWN_KINDS, type ItemRow, type ReadBlob } from './chat-items';
import { queuedMessages, WAITING_QUESTIONS } from './chat-queue';
import { handoverHealth, type HandoverHealth } from './handover-health';

type Conn = Pick<SqlConnection, 'prepare'>;
type ChatSummary = RpcOutput<'chat.list'>['chats'][number];
type RunningAgent = NonNullable<RpcOutput<'chat.list'>['running']>[number];
type Need = RpcOutput<'chat.inbox'>['needs'][number];
type Transcript = RpcOutput<'chat.transcript'>;
type TurnMeta = NonNullable<Transcript['turnMeta']>[number];
type ThreadModelUsage = NonNullable<NonNullable<RpcOutput<'chat.item'>['threadUsage']>['byModel']>[number];
type ChatContext = RpcOutput<'chat.item'>['context'];

/** How many rows a page holds when the caller names no `limit`. */
const PAGE = 50;
/** How many items a transcript page (or a stream's tail) holds when the caller names no `limit`. */
const TRANSCRIPT_PAGE = 100;
/** At most how many items a tail reaches further back to start at the beginning of an exchange. */
const ALIGN_REACH = 100;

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
  ended_at IS NOT NULL AS done, NULL AS folder, updated_at AS updatedAt, last_notify_ordinal > last_read_ordinal AS unread,
  archived_at AS archivedAt, is_primary_lead AS isPrimaryLead`;

/** Closed parent for background sessions, including in projects without a Lead chat. */
export const BACKGROUND_OWNER = 'internal:background';

const TOP = `parent_session_id IS NULL AND dispatch_id IS NULL AND id <> '${BACKGROUND_OWNER}'`;

/**
 * Open chats come newest first through the open-sessions index. With done ones too, chats come newest first through
 * `sessions_top_updated`, named outright: left to choose, SQLite seeks `dispatch_id IS NULL` on `sessions_dispatch`
 * (nearly unique, so it guesses one row) and then sorts every top-level chat. Open unarchived chats come through
 * `sessions_top_active`, which holds only them; archived ones, newest archived first, through `sessions_top_archived`.
 */
const NEWEST = 'ORDER BY updated_at DESC LIMIT ?';
const LIST_OPEN = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions`, `ended_at IS NULL AND ${TOP}`, 'updated_at', NEWEST);
const LIST_ALL = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions INDEXED BY sessions_top_updated`, TOP, 'updated_at', NEWEST);
const LIST_ACTIVE = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions INDEXED BY sessions_top_active`,
  `${TOP} AND ended_at IS NULL AND archived_at IS NULL`, 'updated_at', NEWEST);
const LIST_UNARCHIVED = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions INDEXED BY sessions_top_updated`, `${TOP} AND archived_at IS NULL`, 'updated_at', NEWEST);
const LIST_ARCHIVED = paged(`SELECT ${SUMMARY_COLUMNS} FROM sessions INDEXED BY sessions_top_archived`,
  `${TOP} AND archived_at IS NOT NULL`, 'archived_at', 'ORDER BY archived_at DESC, updated_at DESC LIMIT ?');
/** The list query for each `archived` filter, without and with done chats. */
const LISTS: Readonly<Record<NonNullable<RpcInput<'chat.list'>['archived']>, readonly [open: Paged, withDone: Paged]>> = {
  active: [LIST_ACTIVE, LIST_UNARCHIVED],
  // An archive keeps every chat put in it, done or not.
  only: [LIST_ARCHIVED, LIST_ARCHIVED],
  all: [LIST_OPEN, LIST_ALL],
};
const ONE = `SELECT ${SUMMARY_COLUMNS}, runner_kind AS runner, model_id AS model, effort, draft_text AS draftText,
  draft_revision AS draftRevision FROM sessions WHERE id = ?`;

/** Both sides of each chat of ids `?` (a JSON array): its latest attempt to hand over, and the one it took over by. */
const HANDOVERS = `SELECT json_each.value AS sessionId, o.request AS requestId, o.phase, o.reason, o.target AS successorId, o.source_mode AS sourceMode,
    i.source AS incomingFrom, i.brief_id AS itemId, b.payload_json ->> 'capturedAt' AS capturedAt, i.source_mode AS incomingMode
  FROM json_each(?)
  LEFT JOIN lead_handover AS o ON o.source = json_each.value
  LEFT JOIN lead_handover AS i ON i.target = json_each.value
  LEFT JOIN items AS b ON b.id = i.brief_id
  WHERE o.source IS NOT NULL OR i.source IS NOT NULL`;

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
/** Whether chat `?1` shows an item before (`OLDER`) or past (`NEWER`) ordinal `?2`: one seek, stopping at the first. */
const beyond = (op: '<' | '>'): string => `SELECT EXISTS (SELECT 1 FROM items AS i LEFT JOIN turns AS t ON t.id = i.turn_id
  WHERE ${visible('?1')} AND i.ordinal ${op} ?2) AS yes`;
const OLDER = beyond('<');
const NEWER = beyond('>');
/** The blob of item `?1` in chat `?2`, by rowid, when the chat shows the item. */
const BLOB_OF = `SELECT i.kind AS kind, b.hash AS hash FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.id = ?1 AND i.session_id = ?2 AND i.hidden = 0`;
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
 * What each runner and model has used in chat `?1`, over its ended turns (a failed or stopped turn burned what it used too, as the host
 * ledger counts it, and a v2 turn's own end states are ended ones): `partial` counts those that reported none, so a total can say it
 * undercounts. A turn kept with no runner is the chat's (`?2`), grouped as such so one route never shows twice. One walk of the chat's turns by `(session_id, ordinal)`.
 */
const THREAD_USAGE = `SELECT coalesce(runner_kind, ?2) AS runner, model_id AS model, count(*) AS turns, sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
    sum(cache_read_tokens) AS cacheReadTokens, sum(cache_write_tokens) AS cacheWriteTokens, sum(cost_usd) AS costUsd,
    sum(coalesce(telemetry_quality, 'partial') = 'partial') AS partialTurns, max(id) AS lastTurnId
  FROM turns WHERE session_id = ?1 AND state NOT IN ('queued', 'running') GROUP BY coalesce(runner_kind, ?2), model_id ORDER BY min(ordinal)`;

/**
 * What was typed into chats (`SENT_ALL`) or into one chat (`SENT_IN`, through its user-message index), newest first,
 * numbered by item id; Relay's own messages are left out once read.
 */
const TYPED = `i.kind = 'user_message' AND i.hidden = 0 AND coalesce(json_extract(i.payload_json, '$.source'), 'owner') <> 'system'`;
const SENT_ALL = paged(ITEM_SELECT, TYPED, 'i.id', 'ORDER BY i.id DESC LIMIT ?');
const SENT_IN = paged(ITEM_SELECT, `i.session_id = ? AND ${TYPED}`, 'i.id', 'ORDER BY i.id DESC LIMIT ?');

/**
 * The live agent sessions of Lead's work, newest first, at most `?`: each agent of an open run of no slice or release
 * that is not a Playbook (an A/B test's trials; a build shows on the board, a Playbook's steps on the `workRail` view's
 * `playbooks`, and a legacy run with no `workflow_kind` is never closed, so it is left out) through `runs_open`, its state its dispatch's, kept once ended until the run finishes; each consult still
 * answering and each side chat with another agent than Lead that is replying now (`running`; an idle or crashed one is not), through `sessions_open`.
 * `CROSS JOIN` (runs first) and the unary `+`s keep SQLite on those open-row indexes, never on ones that grow with every
 * run and chat ever kept.
 */
const RUNNING = `SELECT s.id AS sessionId, s.agent_name AS agent, coalesce(nullif(s.title, ''), s.agent_name) AS title, 'worker' AS kind,
    CASE WHEN d.ended_at IS NULL THEN 'running' WHEN d.outcome = 'succeeded' THEN 'done' ELSE 'failed' END AS state,
    d.created_at AS startedAt, d.ended_at AS endedAt
  FROM runs AS r CROSS JOIN step_dispatches AS d ON d.run_id = r.id CROSS JOIN sessions AS s ON s.dispatch_id = d.id
  WHERE r.ended_at IS NULL AND +r.slice_id IS NULL AND +r.release_id IS NULL AND +r.workflow_kind IS NOT NULL AND +r.workflow_kind <> 'thinking'
  UNION ALL
  SELECT id, agent_name, coalesce(nullif(title, ''), agent_name), CASE WHEN parent_session_id IS NULL THEN 'chat' ELSE 'consult' END,
    'running', created_at, NULL FROM sessions
  WHERE ended_at IS NULL AND +dispatch_id IS NULL AND is_primary_lead = 0 AND lower(agent_name) <> 'lead' AND state = 'running'
  ORDER BY startedAt DESC, sessionId LIMIT ?`;

/** A slice held for the owner (a gate wait among them), through `slices_held`: the one predicate Needs You and `/all` share. */
export const OWNER_HELD = `hold_code IN (${OWNER_HOLD_CODES.map((code) => `'${code}'`).join(', ')})`;

/**
 * What needs the owner: an open chat waiting on them (through the open-sessions index) and a slice held for them
 * (through the held-slices index). The id says which, so `chat.inbox` dismisses the right one.
 */
const NEEDS = `SELECT 'chat:' || sessions.id AS id, sessions.id AS sessionId, NULL AS sliceId,
    coalesce(nullif(title, ''), agent_name) AS title, sessions.updated_at AS at,
    CASE WHEN i.payload_json IS NOT NULL OR b.hash IS NOT NULL THEN i.id END AS itemId, i.ordinal, i.created_at AS askedAt, b.hash
  ${WAITING_QUESTIONS} AND archived_at IS NULL
  UNION ALL
  SELECT 'slice:' || id, NULL, id, title, updated_at, NULL, NULL, NULL, NULL FROM slices WHERE ${OWNER_HELD}
  ORDER BY ordinal DESC`;

interface NeedRow extends Omit<Need, 'itemId' | 'ordinal'> {
  readonly itemId: number | null;
  readonly ordinal: number | null;
  readonly askedAt: number | null;
  readonly hash: string | null;
}

interface SummaryRow extends Omit<ChatSummary, 'done' | 'unread' | 'isPrimaryLead'> {
  readonly done: number;
  readonly unread: number;
  readonly isPrimaryLead: number;
}

const summary = ({ done, unread, isPrimaryLead, ...row }: SummaryRow): ChatSummary =>
  ({ ...row, done: done === 1, unread: unread === 1, isPrimaryLead: isPrimaryLead === 1 });

type Handover = NonNullable<ChatSummary['handover']>;
type Incoming = NonNullable<Handover['incoming']>;

interface HandoverRow {
  readonly sessionId: string;
  readonly requestId: Handover['requestId'];
  readonly phase: Exclude<Handover['phase'], 'idle'> | null;
  readonly reason: Handover['reason'];
  readonly successorId: Handover['successorId'];
  readonly sourceMode: Handover['sourceMode'];
  readonly incomingFrom: Incoming['from'] | null;
  readonly itemId: number;
  readonly capturedAt: number;
  readonly incomingMode: Incoming['sourceMode'];
}

const IDLE = { phase: 'idle', requestId: null, reason: null, successorId: null, sourceMode: null } as const satisfies Handover;

/** Where a chat's brief came from, for a chat a handover opened. */
const incomingOf = ({ incomingFrom, itemId, capturedAt, incomingMode }: HandoverRow): Pick<Handover, 'incoming'> =>
  incomingFrom ? { incoming: { from: incomingFrom, itemId, capturedAt, sourceMode: incomingMode } } : {};

function handoverOf(row: HandoverRow | undefined, health: HandoverHealth | undefined): Handover {
  const { phase, requestId, reason, successorId, sourceMode } = row ?? IDLE;
  return {
    phase: phase ?? 'idle', requestId, reason, successorId, sourceMode,
    ...(row && incomingOf(row)),
    ...(health && { health }),
  };
}

/** Where a transcript page lies: before, after or centred on an ordinal (the newest page without any), and its size. */
type Cursor = { readonly [K in 'before' | 'after' | 'around' | 'limit']?: RpcInput<'chat.transcript'>[K] | undefined };

/**
 * How many of `rows` (newest first, `limit` of them and up to ALIGN_REACH more) a tail keeps, so it starts where an
 * exchange does: at an owner's message, or at the first item of a turn. Past the reach it starts where the reach ends.
 */
function tailLength(rows: readonly ItemRow[], limit: number): number {
  const starts = (item: ItemRow, older: ItemRow): boolean => item.kind === 'user_message' || item.turnId === null || item.turnId !== older.turnId;
  let kept = Math.min(limit, rows.length);
  for (; kept > 0 && kept < rows.length && kept < limit + ALIGN_REACH; kept += 1) {
    const [item, older] = [rows[kept - 1], rows[kept]];
    if (item && older && starts(item, older)) break;
  }
  return kept;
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
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A page of chats, newest first (`before` an update time, or an archive time for archived ones), the first page with the live agent
   * sessions when any. Chats are not filed in folders here, so a folder holds none.
   */
  list(input: RpcInput<'chat.list'>): RpcOutput<'chat.list'> {
    if (input.folder !== undefined) return { chats: [], folders: [], more: false };
    const limit = input.limit ?? PAGE;
    const [open, withDone] = LISTS[input.archived ?? 'active'];
    const rows = page(this.conn, input.includeDone ? withDone : open, [], input.before, limit) as unknown as SummaryRow[];
    const chats = { chats: this.withHandovers(rows.slice(0, limit).map(summary)), folders: [], more: rows.length > limit };
    const running = input.before === undefined ? this.conn.prepare(RUNNING).all(PAGE) as unknown as RunningAgent[] : [];
    return running.length > 0 ? { ...chats, running } : chats;
  }

  /** One chat with the options it runs on; an unknown chat throws. */
  item(sessionId: string): RpcOutput<'chat.item'> {
    const row = this.conn.prepare(ONE).get(sessionId) as
      (SummaryRow & { runner: string; model: string | null; effort: string | null; draftText: string; draftRevision: number }) | undefined;
    if (!row) throw new Error(`No chat ${sessionId}`);
    const { runner, model, effort, draftText, draftRevision, ...chat } = row;
    const options: Record<string, string> = { runner };
    if (model !== null) options['model'] = model;
    if (effort !== null) options['effort'] = effort;
    const context = (this.conn.prepare(CONTEXT).get(sessionId) as NonNullable<ChatContext> | undefined) ?? null;
    const [shown] = this.withHandovers([summary(chat)]) as [ChatSummary];
    return { chat: shown, options, draftText, draftRevision, context, threadUsage: this.threadUsage(sessionId, runner) };
  }

  /**
   * `chats` with their handover links, read in one query, and the health of the one primary Lead chat among them (worked
   * out once, however many are listed); a chat with neither is left as it is.
   */
  private withHandovers(chats: ChatSummary[]): ChatSummary[] {
    if (chats.length === 0) return chats;
    const rows = this.conn.prepare(HANDOVERS).all(JSON.stringify(chats.map((chat) => chat.sessionId))) as unknown as HandoverRow[];
    const linked = new Map<string, HandoverRow>(rows.map((row) => [row.sessionId, row]));
    const primary = chats.find((chat) => chat.isPrimaryLead === true && !chat.done && chat.archivedAt === null);
    const health = primary && handoverHealth(this.conn, this.readBlob, primary.sessionId, this.now());
    return chats.map((chat) => {
      const row = linked.get(chat.sessionId);
      const own = chat === primary ? health : undefined;
      return row || own ? { ...chat, handover: handoverOf(row, own) } : chat;
    });
  }

  /** What chat `sessionId` has used across every runner and model it ran on (a turn that named no runner ran on the chat's own `runner`). */
  private threadUsage(sessionId: string, runner: string): NonNullable<RpcOutput<'chat.item'>['threadUsage']> {
    const rows = this.conn.prepare(THREAD_USAGE).all(sessionId, runner) as unknown as (ThreadModelUsage & { lastTurnId: number })[];
    const sum = (pick: (row: ThreadModelUsage) => number): number => rows.reduce((total, row) => total + pick(row), 0);
    return {
      asOfTurnId: rows.length === 0 ? null : Math.max(...rows.map((row) => row.lastTurnId)),
      totalTurns: sum((row) => row.turns), totalInputTokens: sum((row) => row.inputTokens), totalOutputTokens: sum((row) => row.outputTokens),
      totalCacheReadTokens: sum((row) => row.cacheReadTokens), totalCacheWriteTokens: sum((row) => row.cacheWriteTokens), totalCostUsd: sum((row) => row.costUsd),
      hasPartialTelemetry: rows.some((row) => row.partialTurns > 0),
      byModel: rows.map((row) => ({
        runner: row.runner, model: row.model, turns: row.turns, inputTokens: row.inputTokens, outputTokens: row.outputTokens,
        cacheReadTokens: row.cacheReadTokens, cacheWriteTokens: row.cacheWriteTokens, costUsd: row.costUsd, partialTurns: row.partialTurns,
      })),
    };
  }

  /**
   * A page of chat `sessionId`'s items in reading order: the newest `limit` before `before`, the oldest past `after`, or
   * half before and half from `around`; without a cursor its tail (`tailItems`), with the queue. Each through bounded
   * `(session_id, ordinal)` seeks, `more` saying whether the page's own direction holds more.
   */
  transcriptPage(sessionId: string, { before, after, around, limit = TRANSCRIPT_PAGE }: Cursor): Transcript {
    if (around !== undefined) {
      const half = Math.floor(limit / 2);
      const older = this.conn.prepare(ITEMS_BEFORE.before).all(sessionId, around, half + 1) as unknown as ItemRow[];
      const newer = this.conn.prepare(ITEMS_AFTER).all(sessionId, around - 1, limit - half + 1) as unknown as ItemRow[];
      const rows = [...older.slice(0, half).reverse(), ...newer.slice(0, limit - half)];
      return this.pageOf(rows, older.length > half, newer.length > limit - half, older.length > half);
    }
    if (after !== undefined) {
      const rows = this.conn.prepare(ITEMS_AFTER).all(sessionId, after, limit + 1) as unknown as ItemRow[];
      const page = rows.slice(0, limit);
      return this.pageOf(page, this.shows(OLDER, sessionId, page[0]?.ordinal ?? after + 1), rows.length > limit, rows.length > limit);
    }
    if (before !== undefined) {
      const rows = this.conn.prepare(ITEMS_BEFORE.before).all(sessionId, before, limit + 1) as unknown as ItemRow[];
      const page = rows.slice(0, limit).reverse();
      return this.pageOf(page, rows.length > limit, this.shows(NEWER, sessionId, page.at(-1)?.ordinal ?? before - 1), rows.length > limit);
    }
    const tail = this.tailItems(sessionId, limit);
    return { ...tail, more: tail.hasMoreBefore === true, queued: this.queue(sessionId) };
  }

  /** `transcriptPage` before ordinal `before` (the tail without it), as the agents' chat tools read it. */
  transcript(sessionId: string, before?: number, limit?: number): Transcript {
    return this.transcriptPage(sessionId, { before, limit });
  }

  /**
   * Chat `sessionId`'s newest `limit` items, reaching back to where their exchange starts (`tailLength`), in one bounded
   * read; `more` is false, `hasMoreBefore` says whether older ones remain.
   */
  tailItems(sessionId: string, limit = TRANSCRIPT_PAGE): Transcript {
    const rows = this.conn.prepare(ITEMS_BEFORE.first).all(sessionId, limit + ALIGN_REACH + 1) as unknown as ItemRow[];
    const kept = tailLength(rows, limit);
    return this.pageOf(rows.slice(0, kept).reverse(), rows.length > kept, false, false);
  }

  /**
   * The full text of item `itemId` of chat `sessionId` kept in `blobs/`, read only now; an item with none throws, as
   * does a handover brief whose blob no longer matches its hash.
   */
  itemBlob(sessionId: string, itemId: number): RpcOutput<'chat.itemBlob'> {
    const row = this.conn.prepare(BLOB_OF).get(itemId, sessionId) as { kind: string; hash: string } | undefined;
    if (!row) throw new Error(`Chat ${sessionId} keeps no blob for item ${itemId}`);
    const raw = this.readBlob(row.hash);
    if (row.kind === 'lead_handover' && createHash('sha256').update(raw, 'utf8').digest('hex') !== row.hash) {
      throw new Error('The handover brief is damaged');
    }
    return { text: blobText(row.kind, raw) };
  }

  /** Whether chat `sessionId` shows an item on the far side of ordinal `ordinal` (`OLDER` or `NEWER`). */
  private shows(query: string, sessionId: string, ordinal: number): boolean {
    return (this.conn.prepare(query).get(sessionId, ordinal) as { yes: number }).yes === 1;
  }

  /** `rows` (in reading order) as a page with its ends, what lies past them, and its turns' meta. */
  private pageOf(rows: readonly ItemRow[], hasMoreBefore: boolean, hasMoreAfter: boolean, more: boolean): Transcript {
    return this.withTurnMeta({ ...chunkOf(rows, this.readBlob, more), hasMoreBefore, hasMoreAfter });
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
      const item = chatItem(row, this.readBlob);
      return item?.kind === 'user_message' && item.source === 'owner' ? [item.text] : [];
    });
    return { messages: typed, more: rows.length > limit };
  }

  needs(): RpcOutput<'chat.inbox'> {
    const byId = new Map<string, Need>();
    // Candidates arrive newest first. Keep the session timestamp as a fallback if every blob is already settled.
    for (const { itemId, ordinal, askedAt, hash, ...need } of this.conn.prepare(NEEDS).all() as unknown as NeedRow[]) {
      if (byId.get(need.id)?.itemId !== undefined) continue;
      if (itemId === null || ordinal === null || askedAt === null || (hash !== null && (payloadOf(this.readBlob(hash)).state ?? 'open') !== 'open')) {
        byId.set(need.id, need);
      } else {
        byId.set(need.id, { ...need, itemId, ordinal, at: askedAt });
      }
    }
    const needs = [...byId.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return { needs };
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
