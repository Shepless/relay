// Chat changes the owner makes, each in one `BEGIN IMMEDIATE` transaction that announces the sessions, turns and items
// it wrote so the `chats` and `needs` views and the `chat` stream follow. A message the owner sends is kept in the chat's
// queue (`ChatQueue`): the agent runtime takes it from there, and until then it can be edited, removed or taken back.
import { cleanPlainText, RUNNERS, type EngineToServer, type RpcInput, type SessionId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { addModelSwitch, messageOf, payloadOf, SHOWN_KINDS, type ReadBlob } from './chat-items';
import { settleWakeClaims } from '../acp/wakes';
import { formatAnswers, type ChatQueue, type Stored } from './chat-queue';
import { assertChatOpenToChange, assertHandoverDeletable, cancelPendingHandover, dropHandoverAttempts } from './handover-cutover';
import { deferHandoverSuggestion } from './handover-health';
import { inboxStanding } from './inbox';

type Conn = Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>;
type Open = RpcInput<'chat.open'>;
type Send = RpcInput<'chat.send'>;
type End = RpcInput<'chat.end'>;
type Update = RpcInput<'chat.update'>;
type Move = Extract<Update, { set: 'move' }>;
type Retry = RpcInput<'chat.retry'>;
type Edit = RpcInput<'chat.edit'>;
type InboxMark = Extract<RpcInput<'chat.inbox'>, { occurrence: string }>;
/** Messages taken together as one turn (payloads as stored), as one message: their texts, attachments, mentions and answers, in order. */
function asOne(stored: readonly (string | null)[]): Record<string, unknown> {
  const messages = stored.map((raw) => ({ ...messageOf(raw), answers: payloadOf(raw).answers }));
  const attachments = messages.flatMap((m) => m.attachments);
  const mentions = messages.flatMap((m) => m.mentions ?? []);
  const answers = Object.assign({}, ...messages.map((m) => (typeof m.answers === 'object' && m.answers !== null ? m.answers : {}))) as Record<string, unknown>;
  return {
    text: messages.map((m) => m.text).filter((text) => text !== '').join('\n\n'),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
  };
}

/** A notification for the owner, sent to the server as `notify.event`. */
export type NotifyEvent = Omit<Extract<EngineToServer, { type: 'notify.event' }>, 'type'>;

const LEAD = 'Lead';
/** How `chat.inbox` names a need that is a chat waiting on the owner (`ChatReads.needs`). */
const CHAT_NEED = 'chat:';
/** Until the runtime routes a new chat, it starts on the first AI tool the contract names; `chat.update` moves it. */
const FIRST_RUNNER = RUNNERS[0];

const INSERT_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, title, state, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?)`;
/** The owner wrote to the chat: it may be woken again, and a parked one is unparked. */
const OWNER_SENT = 'UPDATE sessions SET stopped_by_owner = 0, wake_failures = 0, updated_at = ? WHERE id = ?';

/** The options a chat runs on, by the column each is kept in. */
const RUN_OPTIONS: Readonly<Record<string, string>> = { model: 'model_id', effort: 'effort' };
/** An open chat that already holds items: its conversation has begun on the model it runs on. */
const UNDER_WAY = 'SELECT 1 AS yes FROM sessions AS s WHERE s.id = ? AND s.ended_at IS NULL AND EXISTS (SELECT 1 FROM items WHERE session_id = s.id)';
/** The route a chat runs on now, and whether it has any turn, so a move shows in its timeline. */
const ROUTE = `SELECT runner_kind AS runner, model_id AS model, EXISTS (SELECT 1 FROM turns WHERE session_id = s.id) AS begun
  FROM sessions AS s WHERE s.id = ?`;
/** A chat with a turn queued or running: nothing may be retried or edited until it is answered. */
const BUSY = "SELECT 1 AS yes FROM turns WHERE session_id = ? AND (state = 'queued' OR state = 'running') LIMIT 1";
/**
 * The chat's latest turn the owner asked (a message, a steer or a retry): the only one Retry and Edit may replace. A card's `answer` turn is none: the owner
 * sees no message for it, so it neither hides the message before it from Retry and Edit nor can be retried or edited itself.
 */
const LATEST_ASKED = `SELECT id, replaced_kind AS replaced FROM turns WHERE session_id = ? AND source IN ('owner', 'retry', 'steer', 'user')
  ORDER BY ordinal DESC LIMIT 1`;
const REPLACE = 'UPDATE turns SET replaced_kind = ? WHERE id = ?';
/** The turn just queued (the chat had none queued) runs as `source`, replacing turn `?`. */
const SUPERSEDE = "UPDATE turns SET source = ?, supersedes_turn_id = ? WHERE session_id = ? AND state = 'queued' RETURNING id";
const HIDE_MESSAGES = "UPDATE items SET hidden = 1 WHERE turn_id = ? AND kind = 'user_message'";
/** A message sent takes the box's text with it: only clearing some moves the draft on. */
const CLEAR_DRAFT = "UPDATE sessions SET draft_text = '', draft_revision = draft_revision + (draft_text <> '') WHERE id = ?";
/** The owner's unsent draft: kept quietly, with no `updated_at` (which orders the chats) and nothing announced. */
const SET_DRAFT = `UPDATE sessions SET draft_text = ?1, draft_revision = draft_revision + 1
  WHERE id = ?2 AND (?3 IS NULL OR draft_revision = ?3) RETURNING draft_revision AS draftRevision`;
const IS_PRIMARY = 'SELECT 1 AS yes FROM sessions WHERE id = ? AND is_primary_lead = 1 AND ended_at IS NULL AND archived_at IS NULL';
/** A chat with no title takes its first message's first line, once; the primary Lead chat is always just "Lead". */
const AUTO_TITLE = "UPDATE sessions SET title = ? WHERE id = ? AND title = '' AND is_primary_lead = 0";
const TITLE_CHARS = 120;
/**
 * Archives chat `?3` at `?2` (keeping the first archive time) or, `?1` false, brings it back; never its `updated_at`, so
 * a chat brought back takes its old place in the list.
 */
const SET_ARCHIVED = 'UPDATE sessions SET archived_at = CASE WHEN ?1 THEN coalesce(archived_at, ?2) ELSE NULL END WHERE id = ?3';
/**
 * What keeps each of chats `?` (a JSON array) from being archived or deleted: being the primary Lead chat, being a
 * worker's or a consult's session, or replying now (the session marked running, or a turn running through `turns_active`).
 */
const GUARDS = `SELECT s.id, s.is_primary_lead AS lead, (s.dispatch_id IS NOT NULL OR s.parent_session_id IS NOT NULL) AS worker,
    (s.state = 'running' OR EXISTS (SELECT 1 FROM turns WHERE session_id = s.id AND state = 'running')) AS running
  FROM sessions AS s WHERE s.id IN (SELECT value FROM json_each(?))`;
/** The blobs chats `?` hold (their items' and the mail sent to them), read before they go so the sweep can test each. */
const HELD_BLOBS = `SELECT b.hash FROM items AS i JOIN item_blobs AS b ON b.item_id = i.id WHERE i.session_id IN (SELECT value FROM json_each(?1))
  UNION SELECT body_hash FROM agent_mail WHERE recipient_session_id IN (SELECT value FROM json_each(?1)) AND body_hash IS NOT NULL`;
/** The blobs of chats `?`'s messages still queued, through `turns_active`: read before those turns are dropped. */
const QUEUED_BLOBS = `SELECT b.hash FROM turns AS t JOIN items AS i ON i.turn_id = t.id JOIN item_blobs AS b ON b.item_id = i.id
  WHERE t.session_id IN (SELECT value FROM json_each(?1)) AND t.state = 'queued' AND (?2 = 'all' OR t.source = 'answer')`;
const DROP_QUEUED = `DELETE FROM turns WHERE session_id IN (SELECT value FROM json_each(?1)) AND state = 'queued'
  AND (?2 = 'all' OR source = 'answer') RETURNING id`;
/**
 * Chats `?` go; `ON DELETE CASCADE` takes their turns, items (and with them `item_blobs` and, by trigger, `items_fts`)
 * and the mail sent to them in the same statement.
 */
const DELETE_CHATS = 'DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?)) RETURNING id';
/**
 * Read up to ordinal `?2`, or up to what was last notified. Never back, so an old receipt cannot undo a newer one; never
 * past the newest reply, as the ordinals of removed queued messages are used again and would hide the reply that takes them.
 */
const MARK_READ = `UPDATE sessions SET last_read_ordinal = max(last_read_ordinal, min(coalesce(?2, last_notify_ordinal), last_notify_ordinal)) WHERE id = ?1
  RETURNING last_read_ordinal`;

/** State kept for an earlier occurrence of an item says nothing of this one. */
const DROP_STALE_STATE = 'DELETE FROM inbox_state WHERE kind = ? AND entity_id = ? AND occurrence <> ?';
/** Sets what `set` names on an item's state row, made if it has none; `?4` is the time it sets, null to clear one. */
const setState = (column: string, value: string, set: string): string => `INSERT INTO inbox_state (kind, entity_id, occurrence, ${column})
  VALUES (?1, ?2, ?3, ${value}) ON CONFLICT (kind, entity_id) DO UPDATE SET ${set}`;
/** An item is snoozed or done, never both; reading it again keeps when it was first read. */
const INBOX_WRITES: Readonly<Record<InboxMark['op'] | 'markUnread', string>> = {
  markRead: setState('read_at', '?4', 'read_at = coalesce(read_at, excluded.read_at)'),
  markUnread: setState('read_at', '?4', 'read_at = NULL'),
  snooze: setState('snoozed_until', '?4', 'snoozed_until = excluded.snoozed_until, archived_at = NULL'),
  unsnooze: setState('snoozed_until', '?4', 'snoozed_until = NULL'),
  archive: setState('archived_at', '?4', 'archived_at = excluded.archived_at, snoozed_until = NULL'),
  unarchive: setState('archived_at', '?4', 'archived_at = NULL'),
};
/** The furthest ahead an item may be snoozed, a leap year, so a mistaken time cannot hide it for good. */
const SNOOZE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

/** The time a snooze asked for at `now` ends; refuses one already past or too far ahead. */
function snoozeEnd(until: number, now: number): number {
  if (until <= now) throw new Error('Choose a time in the future to snooze until');
  if (until > now + SNOOZE_MAX_MS) throw new Error('Choose a time within the next year to snooze until');
  return until;
}

/**
 * What turn `?2` of Lead chat `?1` said, when it was asked (not a compaction) and answered: the open question it asks,
 * else its newest message, and the ordinal of the last item it shows (a runner may end a turn on an update no chat shows,
 * which a reader could never say they had reached). It is urgent when it asks that question, or the turn carried a
 * reminder or a finished report (`mail_turn`). Read through the turn's items by `items_turn`.
 */
const REPLIED = `SELECT coalesce(nullif(s.title, ''), s.agent_name) AS title, i.kind = 'question' AS question, i.payload_json AS payload,
    b.hash AS hash, (SELECT max(ordinal) FROM items WHERE turn_id = t.id AND hidden = 0 AND kind IN ${SHOWN_KINDS}) AS upTo,
    coalesce(t.stop_reason, '') = 'cancelled' AS cancelled,
    (i.kind = 'question' OR EXISTS (SELECT 1 FROM agent_mail WHERE wake_turn_id = t.id AND kind IN ('reminder', 'report'))) AS urgent
  FROM sessions AS s JOIN turns AS t ON t.id = ?2 AND t.session_id = s.id AND t.state = 'done' AND t.source <> 'compact'
    JOIN items AS i ON i.turn_id = t.id LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE s.id = ?1 AND (s.is_primary_lead = 1 OR lower(s.agent_name) = 'lead') AND i.hidden = 0
    AND (i.kind IN ('assistant_message', 'agent_message_chunk')
      OR (i.kind = 'question' AND coalesce(json_extract(i.payload_json, '$.state'), 'open') = 'open'))
  ORDER BY (i.kind = 'question' AND coalesce(json_extract(i.payload_json, '$.state'), 'open') = 'open') DESC, i.ordinal DESC LIMIT 1`;
interface Guard {
  readonly id: string;
  readonly lead: number;
  readonly worker: number;
  readonly running: number;
}

/**
 * Throws unless every one of chats `sessionIds` may be deleted: never the primary Lead chat, a worker's or consult's
 * session (its run owns it), a chat replying now (stop it first), or one a handover links or is preparing. An unknown chat
 * is no obstacle: there is nothing to delete.
 */
export function assertDeletableChats(conn: Pick<SqlConnection, 'prepare'>, sessionIds: readonly string[]): void {
  for (const guard of conn.prepare(GUARDS).all(JSON.stringify(sessionIds)) as unknown as Guard[]) {
    if (guard.lead === 1) throw new Error('The Lead chat cannot be deleted');
    if (guard.worker === 1) throw new Error(`Chat ${guard.id} belongs to a worker or consult and goes with its run`);
    if (guard.running === 1) throw new Error(`Chat ${guard.id} is replying; stop it before deleting it`);
  }
  assertHandoverDeletable(conn, sessionIds);
}

/** A cancelled turn's reply is still unread, but stamps neither the preview nor urgency; a routine one never lowers the urgent mark. */
const NOTIFIED = `UPDATE sessions SET last_notify_ordinal = ?2, last_reply_preview = CASE WHEN ?3 THEN last_reply_preview ELSE ?4 END,
  last_urgent_ordinal = max(last_urgent_ordinal, ?5) WHERE id = ?1 AND last_notify_ordinal < ?2`;
/** How much of a reply a notification, and its one-line preview, carry. */
const BODY_CHARS = 200;
/** How much of a reply's prose is cleaned to make its preview, so a very long reply costs no more than a short one. */
const PREVIEW_SOURCE_CHARS = 10 * BODY_CHARS;
/** A fenced block, left open or not: code, or the source of a chart, table or page, which says nothing in one line. */
const FENCED = /(`{3,}|~{3,})[\s\S]*?(?:\1[`~]*|$)/g;

/** What a Lead turn said, as `findReply` found it. */
export interface Reply {
  readonly sessionId: string;
  readonly title: string;
  readonly question: boolean;
  readonly urgent: boolean;
  readonly cancelled: boolean;
  readonly payload: string | null;
  readonly hash: string | null;
  readonly upTo: number;
}

/** What turn `turnId` of chat `sessionId` said, when it was a Lead reply or question; null otherwise. */
export function findReply(conn: Pick<SqlConnection, 'prepare'>, sessionId: string, turnId: number): Reply | null {
  const row = conn.prepare(REPLIED).get(sessionId, turnId) as
    { title: string; question: number; urgent: number; cancelled: number; payload: string | null; hash: string | null; upTo: number } | undefined;
  return row ? { ...row, sessionId, question: row.question === 1, urgent: row.urgent === 1, cancelled: row.cancelled === 1 } : null;
}

/** The words of `reply`, reading its blob when it is held in `blobs/`: called outside any transaction. */
export function replyText(readBlob: ReadBlob, reply: Reply): string {
  const raw = reply.hash === null ? reply.payload : readBlob(reply.hash);
  return reply.question ? String((JSON.parse(raw ?? '{}') as { title?: unknown }).title ?? '') : messageOf(raw).text;
}

/** `said` as one line of plain text, or null when no prose is left; the last collapse is for code spans, which are kept as written. */
export function replyPreview(said: string): string | null {
  const prose = said.replace(FENCED, ' ').slice(0, PREVIEW_SOURCE_CHARS);
  return cleanPlainText(prose).replace(/\s+/g, ' ').trim().slice(0, BODY_CHARS) || null;
}

/**
 * Inside the transaction that ends its turn: when `reply` is past what the owner was last notified of, moves the chat's
 * notify cursor to its last shown item (so the chat reads unread), keeps its one-line `preview` and, when urgent, its
 * position. Answers whether it did.
 */
export function recordReply(conn: Pick<SqlConnection, 'prepare' | 'changed'>, reply: Reply, preview: string | null): boolean {
  const urgentAt = reply.urgent && !reply.cancelled ? reply.upTo : 0;
  if (Number(conn.prepare(NOTIFIED).run(reply.sessionId, reply.upTo, reply.cancelled ? 1 : 0, preview, urgentAt).changes) === 0) return false;
  conn.changed('sessions', reply.sessionId);
  return true;
}

/** The notification for `reply`, whose words are `said`. */
export function replyEvent(reply: Reply, said: string): NotifyEvent {
  return {
    event: reply.question ? 'questions' : 'leadReplied', eventId: `${reply.sessionId}:${reply.upTo}`,
    sessionId: reply.sessionId as SessionId, title: reply.title, body: said.trim().slice(0, BODY_CHARS),
  };
}

/** How the turn that took message `?` ended (it may have been folded into another queued turn as it was taken). */
const WAKE_ENDED = 'SELECT t.id, t.state, t.stop_reason AS reason FROM items AS i JOIN turns AS t ON t.id = i.turn_id WHERE i.id = ?';
/** A wake's turn nothing took (the chat was stopped or the engine drained first): it goes, its message with it, so it never runs after its mail is woken again. */
const DROP_UNTAKEN = "DELETE FROM turns WHERE id = ? AND state = 'queued'";

/**
 * How the wake turn that took message `itemId` ended. One never taken is dropped, message and all. Any end but `done` releases
 * the mail it claimed: a turn stopped before its prompt was sent never finishes in the runner, which would otherwise do so.
 */
function wakeOutcome(conn: Conn, sessionId: string, itemId: number): 'delivered' | 'interrupted' {
  const ended = conn.prepare(WAKE_ENDED).get(itemId) as { id: number; state: string; reason: string | null } | undefined;
  if (!ended) throw new Error("The wake's turn ended removed");
  if (ended.state !== 'done') {
    conn.transaction(() => {
      settleWakeClaims(conn, ended.id, null);
      if (ended.state !== 'queued') return;
      conn.prepare(DROP_UNTAKEN).run(ended.id);
      conn.changed('turns', ended.id);
      conn.changed('items', itemId);
      conn.changed('sessions', sessionId);
    });
  }
  if (ended.state === 'stopped' || ended.reason === 'cancelled') return 'interrupted';
  if (ended.state !== 'done') throw new Error(`The wake's turn ended ${ended.state}`);
  return 'delivered';
}

/**
 * A wake's delivery (`WakeTarget.deliver`): `prompt` is queued in chat `sessionId` as Relay's own message and its queue is
 * run by `runner` (`ChatRunner.sent`), answering as soon as the turn that took the message ends, not when the whole queue
 * is drained. The turn claims mail `mailIds` as it is queued and marks it read as it finishes. That turn ended `done` delivers; one cut short
 * (`stopped`: a steer, a stop or the engine closing; or cancelled by its runner) is `interrupted`, its mail kept unread and not counted against the chat; a failed one, or
 * one never taken (removed, not left to run later), rejects and is counted.
 */
export function wakeDelivery(conn: Conn, queue: ChatQueue, runner: { sent(sessionId: string, until?: number): Promise<void> }) {
  return async (sessionId: string, prompt: string, mailIds: readonly number[] = []): Promise<'delivered' | 'interrupted'> => {
    const stored = queue.store({ text: prompt }, false, 'system');
    const { turnId, itemId } = conn.transaction(() => queue.append(sessionId, stored, false, 'system', mailIds));
    await runner.sent(sessionId, turnId);
    return wakeOutcome(conn, sessionId, itemId);
  };
}

export class ChatWrites {
  constructor(
    private readonly conn: Conn,
    private readonly queue: ChatQueue,
    private readonly now: () => number,
  ) {}

  /** The chat `input` opens: the primary Lead chat (made once), a new chat, or one resumed. */
  open(input: Open): { sessionId: SessionId } {
    switch (input.kind) {
      case 'lead':
        return { sessionId: this.primaryLead() };
      case 'agent':
        return { sessionId: this.start(input.agent, input.prompt) };
      case 'askLead': {
        const about = [input.sliceId && `slice ${input.sliceId}`, input.milestoneId && `milestone ${input.milestoneId}`].filter(Boolean);
        const text = [`About ${input.topic}${about.length ? ` (${about.join(', ')})` : ''}.`, input.note].filter(Boolean).join('\n\n');
        return { sessionId: this.start(LEAD, text, input.topic) };
      }
      case 'resume':
        return { sessionId: input.mode === 'fresh' ? this.fresh(input.sessionId) : this.reopen(input.sessionId) };
    }
  }

  /**
   * Queues the owner's message, answers or steer; a steer is taken ahead of every other queued message. An owner-input card's answers are no
   * prose: they settle on the cards they answer at once, even while Lead is still replying, and are queued as their own `answer` turn, kept
   * out of the Queued bar and shown by the card rather than as a message, then given to Lead as they stand once its turn ends.
   */
  send(input: Send): void {
    if (input.kind === 'answer') {
      const stored = this.queue.store({ text: formatAnswers(input.answers), answers: input.answers });
      // Answers are given in the question, not the message box: its draft stays.
      // One transaction: an answer its cards refuse queues nothing.
      const replaced: string[] = [];
      this.conn.transaction(() => {
        const { itemId } = this.append(input.sessionId, stored, false, 'answer');
        this.queue.settle(input.sessionId, input.answers, itemId, input.cardIds, replaced, input.leaveOthers);
      });
      this.queue.sweepBlobs(replaced);
      return;
    }
    const stored = this.queue.store({ text: input.text, attachments: input.attachments, mentions: input.mentions }, input.kind === 'steer');
    const title = input.text.split('\n').map((line) => line.trim()).find((line) => line !== '')?.slice(0, TITLE_CHARS);
    this.conn.transaction(() => {
      this.append(input.sessionId, stored, input.kind === 'steer');
      this.conn.prepare(CLEAR_DRAFT).run(input.sessionId);
      if (title !== undefined) this.conn.prepare(AUTO_TITLE).run(title, input.sessionId); // `append` has announced the chat
    });
  }

  end(input: End): void {
    if (input.how === 'delete') return this.delete(input.sessionIds);
    assertChatOpenToChange(this.conn, input.sessionId);
    // A stopped or closed chat drops its queued card answers, so the cards they settled are opened again first (each card is its own write, as when answered).
    this.queue.reopenQueuedAnswers(input.sessionId);
    const dropped = this.conn.transaction(() => {
      const now = this.now();
      // A stopped chat keeps its queued messages, still editable, taken once the owner writes again; a closed one drops them all.
      const hashes = this.stopTurns([input.sessionId], now, input.how === 'close' ? 'all' : 'answers');
      cancelPendingHandover(this.conn, input.sessionId, now);
      if (input.how === 'stop') {
        // Nothing wakes a chat the owner stopped, nor takes its queue, until they write to it again (`WakeScheduler`, `ChatQueue.take`).
        this.setSession(input.sessionId, "state = 'idle', stopped_by_owner = 1", []);
      } else {
        this.setSession(input.sessionId, "state = 'closed', ended_at = coalesce(ended_at, ?)", [now]);
      }
      return hashes;
    });
    this.queue.sweepBlobs(dropped);
  }

  /** Throws unless every one of chats `sessionIds` may be deleted (`assertDeletableChats`). */
  assertDeletable(sessionIds: readonly string[]): void {
    assertDeletableChats(this.conn, sessionIds);
  }

  /**
   * Deletes chats `sessionIds` and all they hold in one transaction, guarded again inside it (`assertDeletableChats`), then,
   * once committed, removes the blobs they alone referenced: a blob swept before the commit could be read by a rollback.
   */
  private delete(sessionIds: readonly string[]): void {
    const ids = JSON.stringify(sessionIds);
    const held = this.conn.transaction(() => {
      assertDeletableChats(this.conn, sessionIds);
      const hashes = (this.conn.prepare(HELD_BLOBS).all(ids) as { hash: string }[]).map(({ hash }) => hash);
      dropHandoverAttempts(this.conn, sessionIds);
      for (const { id } of this.conn.prepare(DELETE_CHATS).all(ids) as { id: string }[]) this.conn.changed('sessions', id);
      return hashes;
    });
    this.queue.sweepBlobs(held);
  }

  /**
   * Ends the turns of chats `sessionIds`, about to be deleted, not yet answered, so none is taken.
   */
  halt(sessionIds: readonly string[]): void {
    this.queue.sweepBlobs(this.conn.transaction(() => this.stopTurns(sessionIds, this.now(), 'all')));
  }

  /**
   * Marks the turn in flight of chats `sessionIds` stopped (the runner ends it) and drops the messages still queued, items
   * and all, as they were never sent and so never reach the transcript: `'all'` of them, or only the card `'answers'`,
   * which are stale once their cards are opened again, leaving the owner's own messages to be edited and taken later.
   * Gives the blobs the dropped messages held, for the caller to sweep once committed.
   */
  private stopTurns(sessionIds: readonly string[], now: number, dropQueued: 'all' | 'answers'): string[] {
    const ids = JSON.stringify(sessionIds);
    const held = (this.conn.prepare(QUEUED_BLOBS).all(ids, dropQueued) as { hash: string }[]).map(({ hash }) => hash);
    const dropped = this.conn.prepare(DROP_QUEUED).all(ids, dropQueued) as { id: number }[];
    const stopped = this.conn.prepare(`UPDATE turns SET state = 'stopped', ended_at = ?
      WHERE session_id IN (SELECT value FROM json_each(?)) AND state = 'running' RETURNING id`)
      .all(now, ids) as { id: number }[];
    for (const { id } of [...dropped, ...stopped]) this.conn.changed('turns', id);
    return held;
  }

  /** The owner's "Not now" to the suggestion of a fresh Lead chat. */
  deferHandover(sessionId: string): void {
    assertChatOpenToChange(this.conn, sessionId);
    if (!this.conn.prepare(IS_PRIMARY).get(sessionId)) throw new Error('Only the primary Lead chat can be handed over');
    deferHandoverSuggestion(this.conn, sessionId, this.now());
  }

  /** Every change but the handover's own; a draft save answers the draft's new revision. */
  update(input: Exclude<Update, { set: `handover${string}` }>): { draftRevision?: number } {
    return this.conn.transaction(() => {
      this.assertUpdatable(input);
      switch (input.set) {
        case 'title':
          this.retitle(input.sessionId, input.title);
          break;
        case 'archived':
          this.archive(input.sessionId, input.archived);
          break;
        case 'done':
          if (input.done) this.setSession(input.sessionId, 'ended_at = coalesce(ended_at, ?)', [this.now()]);
          else this.setSession(input.sessionId, 'ended_at = NULL', []);
          break;
        case 'option': {
          const column = Object.hasOwn(RUN_OPTIONS, input.key) ? RUN_OPTIONS[input.key] : undefined;
          if (column === undefined) throw new Error(`A chat has no option "${input.key}"`);
          // The model a conversation runs on is fixed once it has begun: it carries on elsewhere by `move`, or anew.
          if (this.conn.prepare(UNDER_WAY).get(input.sessionId)) throw new Error(`A chat under way keeps its ${input.key}; move it or start a fresh chat`);
          this.setSession(input.sessionId, `${column} = ?`, [input.value]);
          break;
        }
        case 'move':
          this.move(input);
          break;
        case 'draft':
          return this.saveDraft(input.sessionId, input.text, input.expectedRevision);
        case 'read':
          this.read(input.sessionId, input.upToOrdinal);
          break;
      }
      return {};
    });
  }

  /** Adds `text` to the end of chat `sessionId`'s unsent message, once: for the owner to read, edit and send. */
  addToDraft(sessionId: string, text: string): void {
    assertChatOpenToChange(this.conn, sessionId);
    this.conn.transaction(() => {
      const chat = this.conn.prepare('SELECT draft_text AS draft FROM sessions WHERE id = ?').get(sessionId) as { draft: string } | undefined;
      if (!chat) throw new Error(`No chat ${sessionId}`);
      if (!chat.draft.includes(text)) this.saveDraft(sessionId, [chat.draft, text].filter(Boolean).join('\n\n'), undefined);
    });
  }

  /** Keeps the unsent draft; one written from a revision the draft has since left is refused. */
  private saveDraft(sessionId: string, text: string, expected: number | undefined): { draftRevision: number } {
    const saved = this.conn.prepare(SET_DRAFT).get(text, sessionId, expected ?? null) as { draftRevision: number } | undefined;
    if (saved) return saved;
    if (!this.conn.prepare('SELECT 1 AS yes FROM sessions WHERE id = ?').get(sessionId)) throw new Error(`No chat ${sessionId}`);
    throw new Error('The message box changed since this draft was read');
  }

  /** A name and a read mark change nothing the conversation or a handover depends on; every other change does. */
  private assertUpdatable(input: Update): void {
    if (input.set !== 'title' && input.set !== 'read') assertChatOpenToChange(this.conn, input.sessionId);
  }

  /**
   * Runs the latest turn the owner asked again, as a new turn, from a hidden copy of its messages, attachments and
   * answers kept (no second bubble), on a fresh runner thread so the old prompt is not left in it twice; the old turn
   * and its reply stay, marked retried.
   */
  retry({ sessionId, turnId }: Retry): { turnId: number } {
    const stored = this.queue.store(asOne(this.queue.messages(turnId)));
    return this.conn.transaction(() => {
      const retried = this.replace(sessionId, turnId, 'retried', stored);
      this.setSession(sessionId, 'external_thread_id = NULL', []);
      return retried;
    });
  }

  /**
   * Runs the owner's edited latest message as a new turn; the old message and its reply stay, marked edited. Like a retry
   * it starts a fresh runner thread: a live session would append the edit after the old reply instead of replacing it.
   */
  edit({ sessionId, turnId, text, attachments, mentions }: Edit): { turnId: number } {
    const stored = this.queue.store({ text, attachments, mentions });
    return this.conn.transaction(() => {
      const edited = this.replace(sessionId, turnId, 'edited', stored);
      this.setSession(sessionId, 'external_thread_id = NULL', []);
      return edited;
    });
  }

  /**
   * Marks turn `turnId` replaced (`kind`) and queues `stored` as the turn replacing it; deletes nothing. Only the chat's
   * latest asked turn, not yet replaced, with nothing queued or running, may be.
   */
  private replace(sessionId: string, turnId: number, kind: 'retried' | 'edited', stored: Stored): { turnId: number } {
    if (this.conn.prepare(BUSY).get(sessionId)) throw new Error('Wait until this chat has finished replying and its queue is empty');
    const latest = this.conn.prepare(LATEST_ASKED).get(sessionId) as { id: number; replaced: string | null } | undefined;
    if (latest?.id !== turnId || latest.replaced !== null) throw new Error('Only the latest message can be retried or edited');
    this.conn.prepare(REPLACE).run(kind, turnId);
    this.conn.changed('turns', turnId);
    this.append(sessionId, stored, false);
    const { id } = this.conn.prepare(SUPERSEDE).get(kind === 'retried' ? 'retry' : 'owner', turnId, sessionId) as { id: number };
    // an edit is not typed in the draft, so the unsent draft stays
    if (kind === 'retried') this.conn.prepare(HIDE_MESSAGES).run(id);
    return { turnId: Number(id) };
  }

  /**
   * Moves the chat to another runner, model (and effort): a new runner starts a new conversation, so its thread goes. A
   * chat under way shows the move in its timeline, pending until its next turn runs there.
   */
  private move(input: Move): void {
    const from = this.conn.prepare(ROUTE).get(input.sessionId) as { runner: string; model: string | null; begun: number } | undefined;
    if (!from) throw new Error(`No chat ${input.sessionId}`);
    const to = { runner: input.runner, model: input.model ?? null };
    const assignments = ['runner_kind = ?', 'model_id = ?'];
    const values: (string | null)[] = [to.runner, to.model];
    if (input.effort !== undefined) {
      assignments.push('effort = ?');
      values.push(input.effort);
    }
    if (from.runner !== to.runner) assignments.push('external_thread_id = NULL');
    this.setSession(input.sessionId, assignments.join(', '), values);
    if (from.begun !== 1 || (from.runner === to.runner && from.model === to.model)) return;
    addModelSwitch(this.conn, input.sessionId, {
      fromRunner: from.runner, fromModel: from.model, toRunner: to.runner, toModel: to.model, reason: input.reason ?? 'you_chose', status: 'pending',
    }, this.now());
  }

  /** Names chat `sessionId` `title`, trimmed and cut as an automatic title is; a blank one is refused. */
  private retitle(sessionId: string, title: string): void {
    const trimmed = title.trim().slice(0, TITLE_CHARS);
    if (trimmed === '') throw new Error('A chat title cannot be blank');
    this.setSession(sessionId, 'title = ?', [trimmed]);
  }

  /** Archives chat `sessionId` or brings it back; the primary Lead chat and a chat replying now are never archived. */
  private archive(sessionId: string, archived: boolean): void {
    if (archived) {
      const guard = this.conn.prepare(GUARDS).get(JSON.stringify([sessionId])) as Guard | undefined;
      if (guard?.lead === 1) throw new Error('The Lead chat cannot be archived');
      if (guard?.running === 1) throw new Error('Wait until this chat has finished replying before archiving it');
    }
    this.known(sessionId, this.conn.prepare(SET_ARCHIVED).run(archived ? 1 : 0, this.now(), sessionId).changes);
    this.conn.changed('sessions', sessionId);
  }

  /** Marks chat `sessionId` read up to `upTo` (all of it when absent), announcing it only when that moved its cursor. */
  private read(sessionId: string, upTo: number | undefined): void {
    const before = this.conn.prepare('SELECT last_read_ordinal AS at FROM sessions WHERE id = ?').get(sessionId) as { at: number } | undefined;
    if (!before) throw new Error(`No chat ${sessionId}`);
    const after = this.conn.prepare(MARK_READ).get(sessionId, upTo ?? null) as { last_read_ordinal: number };
    if (after.last_read_ordinal !== before.at) this.conn.changed('sessions', sessionId);
  }

  /** Throws for an unknown chat: one whose update changed no row. */
  private known(sessionId: string, changes: number | bigint): void {
    if (Number(changes) === 0) throw new Error(`No chat ${sessionId}`);
  }

  /**
   * Keeps what the owner did with one Inbox item, never touching the item itself: refused unless `occurrence` is the one
   * it now stands at, and for Done on work that still waits on the owner, both checked in the same transaction as the
   * write. Reading a chat's reply moves the chat's own read cursor, no further than what was viewed.
   */
  markInbox(input: InboxMark): void {
    const { op, kind, entityId, occurrence } = input;
    const write = op === 'markRead' && input.read === false ? 'markUnread' : op;
    this.conn.transaction(() => {
      const now = this.now();
      const at = op === 'snooze' ? snoozeEnd(input.until, now) : write === 'markRead' || write === 'archive' ? now : null;
      const standing = inboxStanding(this.conn, kind, entityId, now);
      if (standing?.occurrence !== occurrence) throw new Error('That item has changed since you saw it');
      if (op === 'archive' && standing.blocker) throw new Error('This still waits on you, so it cannot be marked done. Snooze it instead');
      // A chat's occurrence is the position of its newest reply.
      if (kind === 'chat' && op === 'markRead' && input.read !== false) return this.read(entityId, input.upToOrdinal ?? Number(occurrence));
      this.conn.prepare(DROP_STALE_STATE).run(kind, entityId, occurrence);
      this.conn.prepare(INBOX_WRITES[write]).run(kind, entityId, occurrence, at);
      this.conn.changed('inbox_state', `${kind}:${entityId}`);
    });
  }

  /** Dismisses a need `chat.inbox` listed: settles all open cards as skipped so later turns do not re-open the need, and returns the chat to idle. */
  dismiss(needId: string): void {
    // A slice held for the owner is settled from its own card: dismissing it here would leave the hold in place.
    if (!needId.startsWith(CHAT_NEED)) throw new Error('A slice waiting on you is settled from its card');
    const sessionId = needId.slice(CHAT_NEED.length);
    assertChatOpenToChange(this.conn, sessionId);
    this.queue.dismissOpenCards(sessionId);
    this.conn.transaction(() => this.setSession(sessionId, "state = CASE WHEN state = 'needs_user' THEN 'idle' ELSE state END", []));
  }

  /**
   * The Lead chat `chat.open({ kind: 'lead' })` lands on. A primary Lead chat that is done or archived (an old onboarding
   * chat) is demoted so it never keeps the identity; the newest open, unarchived top-level Lead chat takes it, else a new one.
   */
  private primaryLead(): SessionId {
    return this.conn.transaction(() => {
      const found = this.conn.prepare('SELECT id, ended_at IS NULL AND archived_at IS NULL AS live FROM sessions WHERE is_primary_lead = 1')
        .get() as { id: SessionId; live: number } | undefined;
      if (found?.live === 1) return found.id;
      if (found) {
        this.conn.prepare('UPDATE sessions SET is_primary_lead = 0 WHERE id = ?').run(found.id);
        this.conn.changed('sessions', found.id);
      }
      const newest = this.conn.prepare(`SELECT id FROM sessions INDEXED BY sessions_top_active
        WHERE parent_session_id IS NULL AND dispatch_id IS NULL AND ended_at IS NULL AND archived_at IS NULL AND lower(agent_name) = 'lead'
        ORDER BY updated_at DESC LIMIT 1`).get() as { id: SessionId } | undefined;
      const id = newest?.id ?? this.insert(LEAD, '');
      this.conn.prepare('UPDATE sessions SET is_primary_lead = 1 WHERE id = ?').run(id);
      this.conn.changed('sessions', id);
      return id;
    });
  }

  /** A new chat with `agent`, its first message `prompt` when one is given. */
  private start(agent: string, prompt: string | undefined, title = prompt?.split('\n')[0]?.trim() ?? ''): SessionId {
    const stored = prompt ? this.queue.store({ text: prompt }) : null;
    return this.conn.transaction(() => {
      const id = this.insert(agent, title);
      if (stored) this.append(id, stored, false);
      return id;
    });
  }

  /** A new chat with the same agent on the same AI tool and model as `sessionId`. */
  private fresh(sessionId: string): SessionId {
    return this.conn.transaction(() => {
      const from = this.conn.prepare('SELECT agent_name AS agent, runner_kind AS runner, model_id AS model, effort, title FROM sessions WHERE id = ?')
        .get(sessionId) as { agent: string; runner: string; model: string | null; effort: string | null; title: string } | undefined;
      if (!from) throw new Error(`No chat ${sessionId}`);
      return this.insert(from.agent, from.title, from.runner, from.model, from.effort);
    });
  }

  private reopen(sessionId: string): SessionId {
    this.conn.transaction(() => {
      assertChatOpenToChange(this.conn, sessionId);
      this.setSession(sessionId, "ended_at = NULL, state = CASE WHEN state = 'closed' THEN 'idle' ELSE state END", []);
    });
    return sessionId as SessionId;
  }

  private insert(agent: string, title: string, runner: string = FIRST_RUNNER, model: string | null = null, effort: string | null = null): SessionId {
    const id = randomUUID() as SessionId;
    const now = this.now();
    this.conn.prepare(INSERT_SESSION).run(id, agent, runner, model, effort, title, now, now);
    this.conn.changed('sessions', id);
    return id;
  }

  /** Queues a stored owner message; the owner writing lets the chat be woken again. */
  private append(sessionId: string, stored: Stored, steer: boolean, source: 'owner' | 'answer' = 'owner'): { turnId: number; itemId: number } {
    assertChatOpenToChange(this.conn, sessionId);
    this.touch(sessionId, OWNER_SENT); // an unknown chat throws here, before anything is written for it
    cancelPendingHandover(this.conn, sessionId, this.now());
    return this.queue.append(sessionId, stored, steer, source);
  }

  /** Sets `assignments` on chat `sessionId` and marks it updated; an unknown chat throws. */
  private setSession(sessionId: string, assignments: string, values: readonly (string | number | null)[]): void {
    const changed = this.conn.prepare(`UPDATE sessions SET ${assignments}, updated_at = ? WHERE id = ?`).run(...values, this.now(), sessionId);
    if (Number(changed.changes) === 0) throw new Error(`No chat ${sessionId}`);
    this.conn.changed('sessions', sessionId);
  }

  /** Runs `sql` (an update of chat `sessionId` taking the time, then the id) and marks it updated; an unknown chat throws. */
  private touch(sessionId: string, sql: string): void {
    if (Number(this.conn.prepare(sql).run(this.now(), sessionId).changes) === 0) throw new Error(`No chat ${sessionId}`);
    this.conn.changed('sessions', sessionId);
  }
}
