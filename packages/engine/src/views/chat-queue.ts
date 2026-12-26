// A chat's durable queue in `project.db`: each message the owner sends is a `queued` turn holding its `user_message`
// item, kept out of the transcript until it is taken. A steer is a queued turn of source `steer`, taken before the rest;
// the rest are taken together, in order, as one turn. The owner lists, edits, removes or promotes queued messages here,
// and the chat runner takes them, folds a steer into the turn in flight or ends a turn it interrupted. Each write is one
// `BEGIN IMMEDIATE` transaction announcing what it changed and the chat itself, so the `chat` stream sends the queue.
import type { RpcOutput } from '@relay-v3/contract';
import { ItemPayloads, sweepOrphanBlobs, upsertItemSearch, type BlobStore, type SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { claimWakeMail, moveWakeClaims, settleWakeClaims } from '../acp/wakes';
import { messageOf, ownerPlaybookNote, payloadOf, type Mention, type ReadBlob } from './chat-items';

type Blobs = BlobStore;
type QueuedMessage = RpcOutput<'chat.queue'>['queued'][number];

/** A message ready to queue: its payload, and the blob holding it when it is too large to keep inline. */
export interface Stored {
  readonly payload: string;
  readonly blob: { readonly hash: string; readonly sizeBytes: number } | null;
}

/** How a turn the runner ends is marked, and the notice that says so in the chat. */
export interface Ending {
  readonly state: 'failed' | 'stopped';
  readonly reason: string;
  readonly noticeKind: string;
  readonly text: string;
}

/** A turn cut short by a steer or by the engine stopping: its partial reply stays, marked so. */
export const INTERRUPTED = { state: 'stopped', noticeKind: 'interrupted', text: 'Interrupted' } as const;

interface Row {
  readonly turnId: number;
  readonly itemId: number | null;
  readonly source: string;
  readonly steer: number;
  readonly at: number;
  readonly payload: string | null;
  readonly hash: string | null;
}

const ROW = `SELECT t.id AS turnId, i.id AS itemId, t.source, t.source = 'steer' AS steer, t.created_at AS at, i.payload_json AS payload, b.hash AS hash
  FROM turns AS t LEFT JOIN items AS i ON i.turn_id = t.id AND i.kind = 'user_message' LEFT JOIN item_blobs AS b ON b.item_id = i.id`;
/** A chat's queue in the order it is taken: steers first, then the rest, each oldest first. */
const QUEUE = `${ROW} WHERE t.session_id = ? AND t.state = 'queued' ORDER BY t.source = 'steer' DESC, t.ordinal`;
/**
 * What the owner may edit in a queue: never Relay's own wake turns, nor an owner-input card's answer (`answer`), which settles on its card and
 * is delivered to Lead as it stands, never as prose to edit, steer or remove.
 */
const NOT_EDITABLE = "('system', 'answer')";
/** The owner's editable queue, in the order it is taken. */
const OWNER_QUEUE = `${ROW} WHERE t.session_id = ? AND t.state = 'queued' AND t.source NOT IN ${NOT_EDITABLE} ORDER BY t.source = 'steer' DESC, t.ordinal`;
const QUEUED_ONE = `${ROW} WHERE t.id = ? AND t.session_id = ? AND t.state = 'queued' AND t.source NOT IN ${NOT_EDITABLE}`;
/** The owner's messages in turn `?`, in the order they read. */
const TURN_CHAT = 'SELECT session_id AS sessionId FROM turns WHERE id = ?';
const TURN_MESSAGES = `${ROW} WHERE t.id = ? ORDER BY i.ordinal`;
/** A chat the owner stopped: its queue waits until they write to it again. */
const STOPPED = 'SELECT 1 AS yes FROM sessions WHERE id = ? AND stopped_by_owner = 1';

const NEXT_ORDINALS = `SELECT (SELECT coalesce(max(ordinal), 0) + 1 FROM turns WHERE session_id = ?1) AS turn,
  (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1) AS item`;
const INSERT_TURN = `INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, 'queued', ?) RETURNING id`;
const INSERT_ITEM = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, hidden, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'user_message', ?, ?, ?, ?) RETURNING id`;
const INSERT_BLOB = 'INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)';
const DROP_BLOB = 'DELETE FROM item_blobs WHERE item_id = ?';
const SET_PAYLOAD = 'UPDATE items SET payload_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?';
const INLINE_LIMIT = 'SELECT inline_payload_max_bytes AS limitBytes FROM project_settings WHERE id = 1';
const TOUCH = 'UPDATE sessions SET updated_at = ? WHERE id = ?';

const TAKE = "UPDATE turns SET state = 'running', started_at = ? WHERE id = ?";
const TO_RUNNING = "UPDATE sessions SET state = 'running' WHERE id = ?";
const MOVE_ITEMS = 'UPDATE items SET turn_id = ? WHERE turn_id IN (SELECT value FROM json_each(?))';
const DROP_TURNS = 'DELETE FROM turns WHERE id IN (SELECT value FROM json_each(?))';
/** Moves items `?2` (ids) past every other item of chat `?1`, in their order: a message taken reads after what came before. */
const TO_END = `UPDATE items SET ordinal = top.n + ranked.r
  FROM (SELECT max(ordinal) AS n FROM items WHERE session_id = ?1) AS top,
    (SELECT id, row_number() OVER (ORDER BY ordinal) AS r FROM items WHERE id IN (SELECT value FROM json_each(?2))) AS ranked
  WHERE items.id = ranked.id`;

const END_TURN = `UPDATE turns SET state = ?1, stop_reason = coalesce(stop_reason, ?2), ended_at = coalesce(ended_at, ?3)
  WHERE id = ?4 AND (state = 'running' OR (?1 = 'failed' AND state = 'failed')) RETURNING id`;
const ADD_NOTICE = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
  VALUES (?1, ?2, ?3, (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1), 'notice', ?4, ?5, ?5)
  ON CONFLICT (session_id, item_key) DO NOTHING RETURNING id`;
/** An open chat nobody dispatched (a chat, not a step's session). */
const OPEN_CHAT = 'ended_at IS NULL AND parent_session_id IS NULL AND dispatch_id IS NULL';
/**
 * The turns a chat was running when the engine last stopped, found through `turns_active` (few rows), whatever state its chat was left in: a
 * chat waiting on the owner (`needs_user`) or dismissed to `idle` mid-turn still crashed with its turn `running`, which would block it forever.
 */
const ORPHANS = `SELECT t.id AS turnId, t.session_id AS sessionId FROM turns AS t JOIN sessions AS s ON s.id = t.session_id
  WHERE t.state = 'running' AND s.parent_session_id IS NULL AND s.dispatch_id IS NULL`;
const DROP_QUEUED_SYSTEM = "DELETE FROM turns WHERE state = 'queued' AND source = 'system' RETURNING id, session_id AS sessionId";
const UNSTICK = `UPDATE sessions SET state = 'idle', updated_at = ? WHERE state = 'running' AND ${OPEN_CHAT} RETURNING id`;
const WAITING = `SELECT id FROM sessions AS s WHERE ${OPEN_CHAT} AND s.stopped_by_owner = 0
  AND EXISTS (SELECT 1 FROM turns AS t WHERE t.session_id = s.id AND t.state = 'queued')`;

const raw = (blobs: ReadBlob, row: Row): string | null => (row.hash === null ? row.payload : blobs(row.hash));

/** Where an answer card puts the uploaded paths sent with question `<q>`: under `<q>.files`, one per line. */
const FILES = '.files';
const questionOf = (key: string): string => (key.endsWith(FILES) ? key.slice(0, -FILES.length) : key);

/** Who queued a turn: the owner writing, Relay waking a chat (`system`), or the owner answering a card in the chat (`answer`). */
export type QueuedSource = 'owner' | 'system' | 'answer';

/** Predicate matching `items_open_questions` (project.db 018) so SQLite seeks only open or blob-backed question cards. */
export const OPEN_QUESTION = `i.kind = 'question'
  AND (i.payload_json IS NULL OR NOT json_valid(i.payload_json)
    OR json_extract(i.payload_json, '$.state') IS NULL
    OR json_extract(i.payload_json, '$.state') = 'open')`;
/** Chat `?`'s question and approval cards still open (or held in `blobs/`, read to tell), and the turn that asked each (sorted in JS so the planner always seeks `items_open_questions`). */
const OPEN_CARDS = `SELECT i.id, i.turn_id AS turnId, i.ordinal FROM items AS i WHERE i.session_id = ? AND ${OPEN_QUESTION}`;
/** Keep waiting chats even when the last card was settled before the session could return to idle. */
export const WAITING_QUESTIONS = `FROM sessions
  LEFT JOIN items AS i INDEXED BY items_open_questions ON i.session_id = sessions.id AND ${OPEN_QUESTION}
  LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE ended_at IS NULL AND state = 'needs_user'`;
/** TO_END moves queued messages past newer cards. Only a message inserted after the card can be a reply. */
const RECOVER_QUESTIONS = `SELECT sessions.id AS sessionId, i.id, i.payload_json AS payload, b.hash,
    EXISTS (
      SELECT 1 FROM items AS m JOIN turns AS t ON t.id = m.turn_id
      WHERE m.session_id = i.session_id AND m.kind = 'user_message' AND m.hidden = 0
        AND m.id > i.id AND m.ordinal > i.ordinal
        AND t.source IN ('owner', 'steer', 'retry', 'user') AND t.state <> 'queued'
    ) AS superseded
  ${WAITING_QUESTIONS} AND parent_session_id IS NULL AND dispatch_id IS NULL`;
const RESET_IDLE_IF_WAITING = `UPDATE sessions SET state = 'idle', updated_at = ?
  WHERE id IN (SELECT value FROM json_each(?)) AND state = 'needs_user' RETURNING id`;

/**
 * The messages of chat `?`'s answer turns not yet finished (queued, or running but stopped before their approvals may have run), and then
 * its question cards (inline, or held in `blobs/`) that answer messages in `?2` settled.
 */
const UNFINISHED_ANSWERS = `SELECT i.id FROM turns AS t JOIN items AS i ON i.turn_id = t.id
  WHERE t.session_id = ? AND t.state IN ('queued', 'running') AND t.source = 'answer'`;
const ANSWERED_CARDS = `SELECT id FROM items WHERE session_id = ?1 AND item_key >= 'question:' AND item_key < 'question;'
  AND (payload_json IS NULL OR json_extract(payload_json, '$.answeredBy') IN (SELECT value FROM json_each(?2)))`;

/** What the owner's card sent for question `title`: its written or picked answer, then its files; null when neither. */
function answerTo(answers: Readonly<Record<string, unknown>>, title: string): string | null {
  const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
  const said = answers[title];
  const files = answers[`${title}${FILES}`];
  const parts = [...(filled(said) ? [said] : []), ...(filled(files) ? [`Attached files:\n${files}`] : [])];
  return parts.length === 0 ? null : parts.join('\n\n');
}

interface OpenCard { readonly id: number; readonly turnId: number | null; readonly card: Readonly<Record<string, unknown>>; readonly title: string }

/** Of `cards` (oldest first), the newest of each title. */
const newestOfEachTitle = (cards: readonly OpenCard[]): Set<OpenCard> => new Set(new Map(cards.map((card) => [card.title, card])).values());

/** The open cards `cardIds` names; throws unless each is still open and among those the answers name. */
function exactCards(open: readonly OpenCard[], cardIds: readonly number[], named: (title: string) => boolean): Set<OpenCard> {
  if (cardIds.length === 0) throw new Error('That answer names no card');
  return new Set(cardIds.map((id) => {
    const card = open.find((each) => each.id === id);
    if (!card) throw new Error('That card has already been answered or is no longer open');
    if (!named(card.title)) throw new Error('That answer is for a different card');
    return card;
  }));
}

/**
 * The turns whose questions an answer to `targeted` steps past when it does not name them: those shown as one card. With
 * `exact` cards, a turn with open cards of the same title is shown as several, so an answer to one says nothing of the rest.
 * With `leaveOthers` only the answered cards were shown, so none was stepped past.
 */
function steppedThrough(targeted: ReadonlySet<OpenCard>, open: readonly OpenCard[], exact: boolean, leaveOthers: boolean): Set<number> {
  if (leaveOthers) return new Set();
  const turns = new Set([...targeted].flatMap(({ turnId }) => (turnId === null ? [] : [turnId])));
  if (!exact) return turns;
  return new Set([...turns].filter((turnId) => {
    const titles = open.filter((card) => card.turnId === turnId).map(({ title }) => title);
    return new Set(titles).size === titles.length;
  }));
}

/**
 * Settles, on each card itself, chat `sessionId`'s open question and approval cards the owner's card `answers` answers: answered with what it
 * sent, or skipped when it named the question but sent nothing. A question the card skipped (one asked in the same turn as one it answers,
 * which the owner stepped past: `steppedThrough`) is skipped too, except an approval, which stays open to click later. Any other card stays open, so only the
 * owner's answer to a card ever settles it: a plain message, a steer, Relay's own wake or the answer to another card never does. Settling
 * twice, by the same answer message, changes nothing. Each card settled is marked `answeredBy` the answer message (item `by`) that settled it, so what it approved runs
 * for that answer alone. With `cardIds` exactly those cards are answered, and one that is no longer open (or not this chat's) throws.
 * Without them answers name a card by its title, so when several open cards share one only the newest is settled: an older
 * duplicate stays open for its own click and an approval is never run twice. Answers the titles it settled.
 *
 * Runs inside the caller's transaction, so a refusal keeps nothing; the hashes of blobs the cards no longer name are
 * added to `replaced`, to sweep once it has committed.
 */
export function settleCards(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, answers: Readonly<Record<string, unknown>>, now: () => number, by?: number,
  cardIds?: readonly number[], replaced: string[] = [], leaveOthers = false,
): string[] {
  if (cardIds === undefined && Object.keys(answers).length === 0) return [];
  const payloads = new ItemPayloads(conn, blobs, now);
  // An answer settles its cards once: settled again (when its turn is taken) it must not reach an older duplicate left open.
  const settledBy = (id: number): boolean => (JSON.parse(payloads.read(id) ?? '{}') as { answeredBy?: unknown }).answeredBy === by;
  if (by !== undefined && (conn.prepare(ANSWERED_CARDS).all(sessionId, JSON.stringify([by])) as { id: number }[]).some(({ id }) => settledBy(id))) return [];
  const open = (conn.prepare(OPEN_CARDS).all(sessionId) as { id: number; turnId: number | null; ordinal: number }[])
    .sort((a, b) => a.ordinal - b.ordinal)
    .flatMap(({ id, turnId }): OpenCard[] => {
    const card = JSON.parse(payloads.read(id) ?? '{}') as Record<string, unknown>;
    return (card.state ?? 'open') === 'open' ? [{ id, turnId, card, title: String(card.title) }] : [];
  });
  const named = (title: string): boolean => Object.hasOwn(answers, title) || Object.hasOwn(answers, `${title}${FILES}`);
  const targeted = cardIds === undefined ? newestOfEachTitle(open.filter((card) => named(card.title))) : exactCards(open, cardIds, named);
  const askedWith = steppedThrough(targeted, open, cardIds !== undefined, leaveOthers);
  const settled = open.filter((each) => targeted.has(each)
    || (!named(each.title) && each.turnId !== null && askedWith.has(each.turnId) && each.card.questionKind !== 'approval'));
  for (const { id, card, title } of settled) {
    const answer = answerTo(answers, title);
    const before = payloads.writeWithin(id, JSON.stringify({ ...card, state: answer === null ? 'skipped' : 'answered', answer, ...(by === undefined ? {} : { answeredBy: by }) }));
    if (before !== null) replaced.push(before);
  }
  return settled.map(({ title }) => title);
}

/** Blob-backed candidates can already be settled even though the partial index still includes them. */
function openCard(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const card = parsed as Record<string, unknown>;
    return (card.state ?? 'open') === 'open' ? card : null;
  } catch {
    return null;
  }
}

function skipCard(payloads: ItemPayloads, id: number, card: Record<string, unknown>, skipApprovals: boolean): boolean {
  if (!skipApprovals && card.questionKind === 'approval') return false;
  payloads.write(id, JSON.stringify({ ...card, state: 'skipped', answer: null }));
  return true;
}

/**
 * Marks each still-open card in `cardIds` (inline or blob-backed) as `'skipped'` with `answer: null`.
 * When `skipApprovals` is false, `questionKind === 'approval'` cards stay open. Returns the titles settled.
 */
function skipCards(
  conn: SqlConnection, blobs: BlobStore, cardIds: readonly number[], now: () => number, skipApprovals: boolean,
): string[] {
  if (cardIds.length === 0) return [];
  const payloads = new ItemPayloads(conn, blobs, now);
  const settled: string[] = [];
  for (const id of cardIds) {
    const card = openCard(payloads.read(id));
    if (!card) continue;
    if (skipCard(payloads, id, card, skipApprovals)) settled.push(String(card.title ?? ''));
  }
  return settled;
}

/**
 * Settles chat `sessionId`'s open non-approval `ask_user` cards (`questionKind !== 'approval'`) as `'skipped'`
 * when the owner replies past them in a plain message, steer, or retry turn. Approval cards stay open until
 * clicked or explicitly dismissed. Returns the titles it settled.
 */
export function supersedeOpenQuestions(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, now: () => number, firstMessage: { id: number; ordinal: number },
): string[] {
  // The ordinal orders the transcript, but only the item id preserves insertion order across TO_END.
  const ids = (conn.prepare(`${OPEN_CARDS} AND i.id < ? AND i.ordinal < ?`).all(sessionId, firstMessage.id, firstMessage.ordinal) as { id: number; ordinal: number }[])
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(({ id }) => id);
  return skipCards(conn, blobs, ids, now, false);
}

/**
 * Permanently dismisses all open question and approval cards in chat `sessionId` as `'skipped'`, so later
 * turns do not return the chat to `needs_user`. Returns the titles it settled.
 */
export function dismissOpenCards(
  conn: SqlConnection, blobs: BlobStore, sessionId: string, now: () => number,
): string[] {
  const ids = (conn.prepare(OPEN_CARDS).all(sessionId) as { id: number; ordinal: number }[])
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(({ id }) => id);
  return skipCards(conn, blobs, ids, now, true);
}

/**
 * The owner's answer card as Lead reads it: one block per question, its wording, then `Answer:` with what was written
 * or picked (`(none, files only)` when only files were sent), then `Files attached:` with one uploaded path per line.
 */
export function formatAnswers(answers: Readonly<Record<string, string>>): string {
  return [...new Set(Object.keys(answers).map(questionOf))].map((question) => {
    const said = answers[question]?.trim() ?? '';
    const files = (answers[`${question}${FILES}`] ?? '').split('\n').map((path) => path.trim()).filter((path) => path !== '');
    const answer = said !== '' ? said : files.length > 0 ? '(none, files only)' : '(none)';
    return [question, `Answer: ${answer}`, ...(files.length > 0 ? ['Files attached:', ...files] : [])].join('\n');
  }).join('\n\n');
}

/** An answer card's text without its answers to the questions in `omit` ('' when none is left); null when it answers none of them. */
function answersWithout(stored: string | null, omit: ReadonlySet<string>): string | null {
  const { answers } = payloadOf(stored);
  if (typeof answers !== 'object' || answers === null) return null;
  const entries = Object.entries(answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  const kept = entries.filter(([key]) => !omit.has(questionOf(key)));
  return kept.length === entries.length ? null : formatAnswers(Object.fromEntries(kept));
}

/** One mentioned milestone or slice as the agent reads it: its code and title, then its exact ids to pass to Relay's tools. */
function mentionLine(mention: Mention): string {
  const named = `${mention.code === null ? '' : `${mention.code} `}"${mention.title}"`;
  return mention.kind === 'milestone'
    ? `- Milestone ${named} (milestoneId: ${mention.milestoneId})`
    : `- Slice ${named} (sliceId: ${mention.sliceId}, milestoneId: ${mention.milestoneId})`;
}

/**
 * The prompt messages make together: each one's text, the files attached to it with what was extracted from them, and
 * the roadmap items it mentions with their canonical ids; an answer card's answers to the questions in `omit` are left
 * out, and the card with them when nothing else is left.
 */
function promptOf(rows: readonly Row[], blobs: ReadBlob, omit: ReadonlySet<string> = new Set()): string {
  return rows.flatMap((row) => {
    const stored = raw(blobs, row);
    const { text, attachments, mentions = [] } = messageOf(stored);
    const kept = omit.size === 0 ? null : answersWithout(stored, omit);
    if (kept === '' && attachments.length === 0 && mentions.length === 0) return [];
    const said = kept ?? text;
    const files = attachments.flatMap((path) => [path, ...mediaLines(path)]);
    const sidecars = [
      ...(files.length === 0 ? [] : [`Attached files:\n${files.join('\n')}`]),
      ...(mentions.length === 0 ? [] : [`Referenced roadmap items:\n${mentions.map(mentionLine).join('\n')}`]),
    ];
    return [[...(said === '' ? [] : [said]), ...sidecars].join('\n\n')];
  }).join('\n\n');
}

/**
 * What the server extracted from uploaded video or audio file `path` (`<path>.relay-media/summary.json`, written by
 * the server's `media.ts`), as indented lines to read beside it: its length and size, its keyframes, its transcript,
 * and plainly what could not be extracted. None for a file without one.
 */
function mediaLines(path: string): string[] {
  if (!isAbsolute(path)) return [];
  const dir = `${path}.relay-media`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? [] : UNREADABLE;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? describeMedia(parsed as Readonly<Record<string, unknown>>, dir) : UNREADABLE;
}

const UNREADABLE = ['  Its media summary could not be read.'];

function describeMedia(summary: Readonly<Record<string, unknown>>, dir: string): string[] {
  const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  const seconds = typeof summary.durationSeconds === 'number' ? `${Number(summary.durationSeconds.toFixed(1))} s` : 'length unknown';
  const size = typeof summary.width === 'number' && typeof summary.height === 'number' ? `, ${summary.width}x${summary.height}` : '';
  const frames = strings(summary.frames).map((name) => join(dir, name));
  const transcript = typeof summary.transcript === 'string' && summary.transcript !== '' ? summary.transcript : null;
  const unavailable = strings(summary.unavailable);
  return [
    `  ${summary.kind === 'video' ? 'Video' : 'Audio'}: ${seconds}${size}`,
    ...(frames.length > 0 ? [`  Keyframes: ${frames.join(', ')}`] : []),
    ...(transcript === null ? [] : [`  Transcript: ${transcript}`]),
    ...(unavailable.length > 0 ? [`  Not available: ${unavailable.join('; ')}`] : []),
  ];
}

/** Chat `sessionId`'s editable queue in the order it is taken (excluding system wake turns). */
export function queuedMessages(conn: Pick<SqlConnection, 'prepare'>, blobs: ReadBlob, sessionId: string): QueuedMessage[] {
  const rows = conn.prepare(OWNER_QUEUE).all(sessionId) as unknown as Row[];
  return rows.map((row) => ({ turnId: row.turnId, ...messageOf(raw(blobs, row)), at: row.at, steer: row.steer === 1 }));
}

export class ChatQueue {
  private readonly readBlob: ReadBlob;

  constructor(
    private readonly conn: SqlConnection,
    private readonly blobs: Blobs,
    private readonly now: () => number,
  ) {
    this.readBlob = (hash) => blobs.read(hash);
  }

  list(sessionId: string): QueuedMessage[] {
    return queuedMessages(this.conn, this.readBlob, sessionId);
  }

  /**
   * The payload of `message`, said by `source` (the owner, or Relay itself), put in `blobs/` when too large to keep inline. Called before the transaction that keeps
   * it, as `ItemPayloads.write` does, so the write lock is not held across the file write; a blob whose transaction
   * fails stays unreferenced until the orphan sweep removes it.
   */
  store(message: Readonly<Record<string, unknown>>, steered = false, source: 'owner' | 'system' = 'owner'): Stored {
    const payload = JSON.stringify({ ...message, source, ...(steered ? { steered: true } : {}) });
    const { limitBytes } = this.conn.prepare(INLINE_LIMIT).get() as { limitBytes: number };
    return { payload, blob: Buffer.byteLength(payload, 'utf8') > limitBytes ? this.blobs.put(payload) : null };
  }

  /** Removes from `blobs/` those of `hashes` nothing references any more (`sweepOrphanBlobs`): called once their rows' delete has committed. */
  sweepBlobs(hashes: readonly string[]): void {
    sweepOrphanBlobs(this.conn, this.blobs, hashes);
  }

  /**
   * Queues a stored message as a turn with its item, inside the caller's transaction. A card's answer (`answer`) is its own turn, kept out of
   * the owner's editable queue, and its item hidden: the card it answers shows the answer, so no message bubble repeats it. A wake's turn
   * claims the mail it carries (`mailIds`).
   */
  append(sessionId: string, { payload, blob }: Stored, steer: boolean, source: QueuedSource = 'owner', mailIds: readonly number[] = []): { turnId: number; itemId: number } {
    const now = this.now();
    const hidden = source === 'answer' ? 1 : 0;
    const next = this.conn.prepare(NEXT_ORDINALS).get(sessionId) as { turn: number; item: number };
    const turnId = Number((this.conn.prepare(INSERT_TURN).get(sessionId, next.turn, steer ? 'steer' : source, now) as { id: number }).id);
    const itemId = Number((this.conn.prepare(INSERT_ITEM).get(sessionId, turnId, randomUUID(), next.item, blob ? null : payload, hidden, now, now) as { id: number }).id);
    if (blob) this.conn.prepare(INSERT_BLOB).run(itemId, blob.hash, blob.sizeBytes);
    claimWakeMail(this.conn, turnId, mailIds);
    // Searchable however it is kept: the payload is still in memory, so a blob-held one is not read back.
    upsertItemSearch(this.conn, { id: itemId, sessionId, kind: 'user_message', hidden }, payload);
    this.conn.changed('turns', turnId);
    this.conn.changed('items', itemId);
    return { turnId, itemId };
  }

  /**
   * Settles, on the cards themselves, chat `sessionId`'s open cards the owner's card `answers` (message item `by`) answers (`settleCards`),
   * the moment it is sent and inside the caller's transaction.
   */
  settle(sessionId: string, answers: Readonly<Record<string, unknown>>, by?: number, cardIds?: readonly number[], replaced?: string[], leaveOthers?: boolean): string[] {
    return settleCards(this.conn, this.blobs, sessionId, answers, this.now, by, cardIds, replaced, leaveOthers);
  }

  /** Permanently dismisses all open question and approval cards in chat `sessionId` as `'skipped'`. */
  dismissOpenCards(sessionId: string): string[] {
    return dismissOpenCards(this.conn, this.blobs, sessionId, this.now);
  }

  /**
   * Chat `sessionId` is being stopped or closed with owner-input answers still queued or running, which are dropped: the cards they settled (answered or
   * skipped) whose approval has not been claimed to run are opened again with no answer, so none shows an approval that will never run. Each card
   * is written as `settle` writes it.
   */
  reopenQueuedAnswers(sessionId: string): void {
    const answers = (this.conn.prepare(UNFINISHED_ANSWERS).all(sessionId) as { id: number }[]).map(({ id }) => id);
    if (answers.length === 0) return;
    const payloads = new ItemPayloads(this.conn, this.blobs, this.now);
    for (const { id } of this.conn.prepare(ANSWERED_CARDS).all(sessionId, JSON.stringify(answers)) as { id: number }[]) {
      const { answeredBy, ...card } = JSON.parse(payloads.read(id) ?? '{}') as { answeredBy?: unknown; approval?: { settledAt?: number } };
      if (card.approval?.settledAt !== undefined) continue; // already claimed to run: its outcome stands
      if (typeof answeredBy === 'number' && answers.includes(answeredBy)) payloads.write(id, JSON.stringify({ ...card, state: 'open', answer: null }));
    }
  }

  /**
   * Rewrites queued message `turnId` before it is taken; its attachments and mentions each stay as they were unless new
   * ones are given, and a steer stays steered.
   */
  edit(sessionId: string, turnId: number, edited: { text: string; attachments?: readonly string[] | undefined; mentions?: readonly Mention[] | undefined }): void {
    const row = this.queued(sessionId, turnId);
    const was = messageOf(raw(this.readBlob, row));
    const attachments = edited.attachments ?? was.attachments;
    const mentions = edited.mentions ?? was.mentions ?? [];
    const stored = this.store({
      text: edited.text, ...(attachments.length === 0 ? {} : { attachments }), ...(mentions.length === 0 ? {} : { mentions }),
    }, row.steer === 1);
    this.conn.transaction(() => this.rewrite(sessionId, turnId, stored));
  }

  /** Takes queued message `turnId` out of the queue, giving its text back. */
  remove(sessionId: string, turnId: number): { text: string } {
    return this.conn.transaction(() => {
      const row = this.queued(sessionId, turnId);
      this.conn.prepare(DROP_TURNS).run(JSON.stringify([turnId])); // its item goes with it
      this.announce(sessionId, turnId);
      return { text: messageOf(raw(this.readBlob, row)).text };
    });
  }

  /** Makes queued message `turnId` a steer, its message marked steered: it is taken next, ahead of the rest. */
  steerNow(sessionId: string, turnId: number): void {
    const stored = this.store(payloadOf(raw(this.readBlob, this.queued(sessionId, turnId))), true);
    this.conn.transaction(() => {
      this.rewrite(sessionId, turnId, stored);
      this.conn.prepare("UPDATE turns SET source = 'steer' WHERE id = ?").run(turnId);
    });
  }

  /**
   * Takes the next batch, marking it and its chat running: every steer together if there is one, else every other queued
   * message, in order, as one turn (the first's), its messages moved to the end of the chat. Null when the queue is empty
   * or the owner stopped the chat, whose queue waits until they write to it again.
   */
  take(sessionId: string): number | null {
    return this.conn.transaction(() => {
      if (this.conn.prepare(STOPPED).get(sessionId)) return null;
      const rows = this.conn.prepare(QUEUE).all(sessionId) as unknown as Row[];
      const first = rows[0];
      if (!first) return null;
      this.conn.prepare(TAKE).run(this.now(), first.turnId);
      this.conn.prepare(TO_RUNNING).run(sessionId);
      const batch = rows.filter((row) => row.steer === first.steer && row.source === first.source);
      this.fold(sessionId, first.turnId, batch);
      return first.turnId;
    });
  }

  /**
   * The prompt turn `turnId`'s messages make together, read as it is sent, so steers folded in while it started go too;
   * without the answers to the cards titled in `omit` (approval cards whose run Lead is told of instead).
   */
  prompt(turnId: number, omit?: ReadonlySet<string>): string {
    const messages = promptOf(this.conn.prepare(TURN_MESSAGES).all(turnId) as unknown as Row[], this.readBlob, omit);
    const row = this.conn.prepare(TURN_CHAT).get(turnId) as { sessionId: string } | undefined;
    // Lead is told of the runs the owner started since its last turn, as it reads the message that may follow up on them.
    const runs = row === undefined ? '' : ownerPlaybookNote(this.conn, row.sessionId, turnId);
    return [messages, runs].filter(Boolean).join('\n\n');
  }

  /** The owner's messages in turn `turnId`, their payloads as stored (text, attachments, answers), to run them again. */
  messages(turnId: number): (string | null)[] {
    return (this.conn.prepare(TURN_MESSAGES).all(turnId) as unknown as Row[]).map((row) => raw(this.readBlob, row));
  }

  /**
   * The steers waiting in chat `sessionId`, as one prompt, or null when there is none. Their messages are moved to the
   * end of the chat (still queued, so still unseen) before they are given to the turn in flight, so what the runner
   * answers them with reads after them.
   */
  steers(sessionId: string): { turnIds: number[]; prompt: string } | null {
    const rows = this.conn.transaction(() => {
      const rows = (this.conn.prepare(QUEUE).all(sessionId) as unknown as Row[]).filter((row) => row.steer === 1);
      if (rows.length > 0) this.toEnd(sessionId, rows);
      return rows;
    });
    // Read after the write lock is released: the prompt reads attachment files and blobs.
    return rows.length === 0 ? null : { turnIds: rows.map((row) => row.turnId), prompt: promptOf(rows, this.readBlob) };
  }

  /**
   * Steers `turnIds`, which turn `into` takes in (while it runs, or with its prompt), become part of it, moved to the end of the chat: what the
   * turn streamed while the runner confirmed them reads before them, so the answer to a steer reads after it.
   */
  steered(sessionId: string, into: number, turnIds: readonly number[]): void {
    this.conn.transaction(() => {
      const rows = (this.conn.prepare(QUEUE).all(sessionId) as unknown as Row[]).filter((row) => turnIds.includes(row.turnId));
      if (rows.length > 0) this.fold(sessionId, into, rows);
    });
  }

  /** Ends turn `turnId` as `ending` says, unless the owner already ended it, and says so in a notice. */
  end(sessionId: string, turnId: number, ending: Ending): void {
    this.conn.transaction(() => this.endTurn(sessionId, turnId, ending, this.now()));
  }

  /**
   * After a restart: the turns chats were running when the engine stopped are marked interrupted (their partial reply
   * stays) and their chats idle again, so their queues can run; waiting chats whose open non-approval questions were
   * already followed by a later owner turn have those questions skipped and return to idle when no open card remains.
   * Call before any turn runs.
   */
  recover(): void {
    const at = this.now();
    this.conn.transaction(() => {
      const orphans = this.conn.prepare(ORPHANS).all() as unknown as { turnId: number; sessionId: string }[];
      for (const { turnId, sessionId } of orphans) this.endTurn(sessionId, turnId, { ...INTERRUPTED, reason: 'the engine stopped' }, at);
      const dropped = this.conn.prepare(DROP_QUEUED_SYSTEM).all() as unknown as { id: number; sessionId: string }[];
      for (const { id, sessionId } of dropped) {
        this.conn.changed('turns', id);
        this.conn.changed('sessions', sessionId);
      }
      const unstuck = this.conn.prepare(UNSTICK).all(at) as unknown as { id: string }[];
      for (const { id } of unstuck) this.conn.changed('sessions', id);
    });
    this.sweepSupersededNeeds(at);
  }

  /** Settles historical open non-approval questions already superseded by a later owner turn (outside the orphan transaction so `ItemPayloads.write` can commit each card). */
  private sweepSupersededNeeds(at: number): void {
    const rows = this.conn.prepare(RECOVER_QUESTIONS).all() as unknown as {
      sessionId: string; id: number | null; payload: string | null; hash: string | null; superseded: number;
    }[];
    const idle = new Set(rows.map((row) => row.sessionId));
    const payloads = new ItemPayloads(this.conn, this.blobs, this.now);
    for (const { sessionId, id, payload, hash, superseded } of rows) {
      if (id === null) continue;
      const card = openCard(hash === null ? payload : this.readBlob(hash));
      if (!card) continue;
      if (!superseded || !skipCard(payloads, id, card, false)) idle.delete(sessionId);
    }
    if (idle.size === 0) return;
    this.conn.transaction(() => {
      const reset = this.conn.prepare(RESET_IDLE_IF_WAITING).all(at, JSON.stringify([...idle])) as { id: string }[];
      for (const { id } of reset) this.conn.changed('sessions', id);
    });
  }

  /** The open chats with messages still queued. */
  waiting(): string[] {
    return (this.conn.prepare(WAITING).all() as unknown as { id: string }[]).map(({ id }) => id);
  }

  /** Folds `batch` into turn `into`: the other turns' items move into it and those turns go, and the messages move to the end of the chat. */
  private fold(sessionId: string, into: number, batch: readonly Row[]): void {
    const others = batch.filter((row) => row.turnId !== into).map((row) => row.turnId);
    if (others.length > 0) {
      this.conn.prepare(MOVE_ITEMS).run(into, JSON.stringify(others));
      moveWakeClaims(this.conn, others, into); // before the turns go, which would clear them
      this.conn.prepare(DROP_TURNS).run(JSON.stringify(others));
      for (const turnId of others) this.conn.changed('turns', turnId);
    }
    this.toEnd(sessionId, batch);
    this.announce(sessionId, into);
  }

  /** Moves the messages of `rows` past every other item of the chat, in their order. */
  private toEnd(sessionId: string, rows: readonly Row[]): void {
    const items = rows.flatMap((row) => (row.itemId === null ? [] : [row.itemId]));
    this.conn.prepare(TO_END).run(sessionId, JSON.stringify(items));
    for (const id of items) this.conn.changed('items', id);
  }

  private endTurn(sessionId: string, turnId: number, ending: Ending, at: number): void {
    if (!this.conn.prepare(END_TURN).get(ending.state, ending.reason, at, turnId)) return;
    settleWakeClaims(this.conn, turnId, null);
    this.conn.changed('turns', turnId);
    this.notice(sessionId, turnId, ending.noticeKind, ending.text, at);
  }

  /** Adds turn `turnId`'s notice of kind `noticeKind`, once, inside the caller's transaction. */
  private notice(sessionId: string, turnId: number, noticeKind: string, text: string, at: number): void {
    const payload = JSON.stringify({ noticeKind, text });
    const added = this.conn.prepare(ADD_NOTICE).get(sessionId, turnId, `${noticeKind}:${turnId}`, payload, at) as { id: number } | undefined;
    if (added) this.conn.changed('items', Number(added.id));
  }

  /**
   * Replaces queued message `turnId`'s payload with `stored` (stored before, so no blob is written under the write lock),
   * inside the caller's transaction; one already taken throws.
   */
  private rewrite(sessionId: string, turnId: number, stored: Stored): void {
    const itemId = this.queued(sessionId, turnId).itemId;
    if (itemId === null) throw new Error('That message has no text to edit');
    this.conn.prepare(SET_PAYLOAD).run(stored.blob ? null : stored.payload, this.now(), itemId);
    this.conn.prepare(DROP_BLOB).run(itemId);
    if (stored.blob) this.conn.prepare(INSERT_BLOB).run(itemId, stored.blob.hash, stored.blob.sizeBytes);
    upsertItemSearch(this.conn, { id: itemId, sessionId, kind: 'user_message', hidden: 0 }, stored.payload);
    this.announce(sessionId, turnId);
  }

  /** Queued message `turnId` of chat `sessionId`; one already taken (or never sent) throws. */
  private queued(sessionId: string, turnId: number): Row {
    const row = this.conn.prepare(QUEUED_ONE).get(turnId, sessionId) as Row | undefined;
    if (!row) throw new Error('That message has already been sent');
    return row;
  }

  /** Announces turn `turnId` and its chat, marked updated, so the queue and the chat list follow. */
  private announce(sessionId: string, turnId: number): void {
    this.conn.changed('turns', turnId);
    this.conn.prepare(TOUCH).run(this.now(), sessionId);
    this.conn.changed('sessions', sessionId);
  }
}
