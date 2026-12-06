import type { Item, ItemKind, Session, SessionState, Turn, TurnState, TurnTokens } from '../../shared/contracts/journal';
import type { Outcome, StoreCore } from './StoreCore';
import type { Blobs } from './Blobs';
import type { RecoveryCounts } from './journalTypes';
import { ITEM_COLUMNS, toItem, type ItemRow } from './journalItems';
import * as items from './journalItems';
import * as sessions from './journalSessions';

export type { JournalStoreHost, RecoveryCounts } from './journalTypes';

const SESSION_COLUMNS = `id, agent_name AS agentName, runner_kind AS runnerKind, runner_session_id AS runnerSessionId,
  worktree_id AS worktreeId, parent_session_id AS parentSessionId, dispatch_id AS dispatchId, state, cwd,
  runner_json AS runnerJson, base_tree AS baseTree, created_at AS createdAt, updated_at AS updatedAt, done_at AS doneAt,
  first_line AS firstLine, first_at AS firstAt`;
const TURN_COLUMNS = `id, session_id AS sessionId, ordinal, source, state, stop_reason AS stopReason,
  created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt, tree_before AS treeBefore, tree_after AS treeAfter,
  input_tokens AS inputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, output_tokens AS outputTokens`;

type SessionRow = Omit<Session, 'runner'> & { runnerJson: string | null };

function toSession(row: SessionRow): Session {
  const { runnerJson, ...rest } = row;
  return { ...rest, runner: runnerJson === null ? null : (JSON.parse(runnerJson) as Record<string, unknown>) };
}

/** The journal: the chat's source of truth (brief, section 7.1). */
export class JournalStore {
  /** Which chats the last `recover` found cut off mid-work, and which it closed because they were idle. */
  lastRecovery: { interrupted: string[]; closed: string[] } = { interrupted: [], closed: [] };

  /**
   * Where a project's big payloads are kept (`Blobs`): a picture or a long tool output is written there and the row
   * keeps a reference. None for a store in memory: everything stays in its row.
   */
  blobs: Blobs | undefined;

  constructor(readonly core: StoreCore) {}

  full(item: Item, read: { steps?: boolean } = {}): Item {
    return items.full(this, item, read);
  }

  // Sessions

  createSession(input: Parameters<typeof sessions.createSession>[1]): Session {
    return sessions.createSession(this, input);
  }

  getSession(id: string): Session | undefined {
    const row = this.core.get<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`, id);
    return row && toSession(row);
  }

  listSessions(): Session[] {
    return this.core.all<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE internal = 0 ORDER BY created_at, rowid`).map(toSession);
  }

  /**
   * The top-level chats the Dashboard lists, by id: every one not marked done, the `recent` marked done that changed
   * last, and any other marked done that still asks something. Only ids are read: none of the hundreds of done chats a
   * project keeps is parsed.
   */
  shownTops(recent: number): string[] {
    const tops = this.core.all<{ id: string; doneAt: number | null }>(`SELECT id, done_at AS doneAt FROM sessions WHERE internal = 0 AND parent_session_id IS NULL ORDER BY updated_at DESC, created_at, rowid`);
    const done = tops.filter((top) => top.doneAt !== null).map((top) => top.id);
    const older = done.slice(Math.max(0, recent));
    const asking = this.asking(older);
    return [...tops.filter((top) => top.doneAt === null).map((top) => top.id), ...done.slice(0, Math.max(0, recent)), ...older.filter((id) => asking.has(id))];
  }

  /** The given chats and every helper under them, at any depth, in the order `listSessions` gives. No other chat is read. */
  listTrees(tops: readonly string[]): Session[] {
    return this.core
      .all<SessionRow>(
        `WITH RECURSIVE tree(id) AS (SELECT value FROM json_each(?) UNION SELECT s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id)
           SELECT ${SESSION_COLUMNS} FROM sessions WHERE internal = 0 AND id IN (SELECT id FROM tree) ORDER BY created_at, rowid`,
        JSON.stringify(tops),
      )
      .map(toSession);
  }

  /** Relay's own chats (reading usage, reading what a tool offers), which no list shows. */
  listInternalSessions(): Session[] {
    return this.core.all<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE internal = 1 ORDER BY created_at, rowid`).map(toSession);
  }

  /** True for a chat of Relay's own, which gets no preamble, no agent settings and no tools. */
  isInternal(id: string): boolean {
    return this.core.get<{ internal: number }>('SELECT internal FROM sessions WHERE id = ?', id)?.internal === 1;
  }

  setDone(id: string, at: number | null): Outcome<Session> {
    return sessions.setDone(this, id, at);
  }

  setSessionState(id: string, to: SessionState): Outcome<Session> {
    return sessions.setSessionState(this, id, to);
  }

  setRunnerInfo(id: string, info: { runnerSessionId?: string; runner?: Record<string, unknown> }, quiet = false, kind?: 'context'): Outcome<Session> {
    return sessions.setRunnerInfo(this, id, info, quiet, kind);
  }

  /** The AI tool a chat runs on, when it is moved to another (`SessionManager.prime`): the chat stays, its runner is new. */
  setRunnerKind(id: string, runnerKind: string): void {
    this.core.transaction(() => {
      if (this.core.run('UPDATE sessions SET runner_kind = ?, runner_session_id = NULL, updated_at = ? WHERE id = ?', runnerKind, this.core.clock.now(), id).changes) {
        this.core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
      }
    });
  }

  /** Moves the snapshot that pending changes are measured against (a session start, or a keep). */
  setBaseTree(id: string, tree: string): void {
    this.core.transaction(() => {
      if (this.core.run('UPDATE sessions SET base_tree = ?, updated_at = ? WHERE id = ?', tree, this.core.clock.now(), id).changes) {
        this.core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
      }
    });
  }

  /** Records the folder's snapshot at a turn's start or end. */
  setTurnTree(id: string, when: 'before' | 'after', tree: string): void {
    this.core.run(`UPDATE turns SET ${when === 'before' ? 'tree_before' : 'tree_after'} = ? WHERE id = ?`, tree, id);
  }

  /** Records how much text Relay sent to start a turn, and how much of it was the once-only preamble. Counts only. */
  setTurnSent(id: string, sentChars: number, preambleChars: number): void {
    this.core.run('UPDATE turns SET sent_chars = ?, preamble_chars = ? WHERE id = ?', sentChars, preambleChars, id);
  }

  /** Records what a reply cost in tokens, once it settled. Counts only; written once per turn. */
  setTurnTokens(id: string, tokens: TurnTokens): void {
    this.core.run('UPDATE turns SET input_tokens = ?, cache_read_tokens = ?, cache_write_tokens = ?, output_tokens = ? WHERE id = ?', tokens.input, tokens.cacheRead, tokens.cacheWrite ?? null, tokens.output, id);
  }

  // Turns

  createTurn(input: Parameters<typeof sessions.createTurn>[1]): Outcome<Turn> {
    return sessions.createTurn(this, input);
  }

  getTurn(id: string): Turn | undefined {
    return this.core.get<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE id = ?`, id);
  }

  listTurns(sessionId: string): Turn[] {
    return this.core.all<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? ORDER BY ordinal`, sessionId);
  }

  setTurnState(id: string, to: TurnState, detail: { stopReason?: string } = {}): Outcome<Turn> {
    return sessions.setTurnState(this, id, to, detail);
  }

  finishSteps(sessionId: string, turnId: string): number {
    return sessions.finishSteps(this, sessionId, turnId);
  }

  // Items

  upsertItem(input: Parameters<typeof items.upsertItem>[1]): Outcome<Item> {
    return items.upsertItem(this, input);
  }

  streamItem(input: Parameters<typeof items.streamItem>[1]): void {
    items.streamItem(this, input);
  }

  getItem(sessionId: string, itemId: string): Item | undefined {
    const row = this.core.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND item_id = ?`, sessionId, itemId);
    return row && toItem(row);
  }

  listItems(sessionId: string, afterOrdinal = 0): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND ordinal > ? ORDER BY ordinal`, sessionId, afterOrdinal).map(toItem);
  }

  /** Whether the owner (or anyone the chat shows) has said anything in it: one row at most is read, however long the chat. */
  hasVisibleUserMessage(sessionId: string): boolean {
    return !!this.core.get(`SELECT 1 AS one FROM items WHERE session_id = ? AND kind = 'user_message' AND hidden = 0 LIMIT 1`, sessionId);
  }

  /**
   * The session's items written at or after a moment (`updatedAt` of the newest one a reader already has), in
   * transcript order: what a chat that is open needs to catch up, without the rest. "At", not only "after": two
   * writes can share a millisecond, and the reader tells the ones it has by their revision.
   */
  listItemsSince(sessionId: string, updatedAt: number): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND updated_at >= ? ORDER BY ordinal`, sessionId, updatedAt).map(toItem);
  }

  /**
   * How many items the session has and the sum of their revisions. Every write of an item raises one or the other, so
   * a reader whose own copy adds up to the same has every item at its newest; one that does not reads the whole chat.
   */
  itemTotals(sessionId: string): { items: number; revisions: number } {
    return this.core.get<{ items: number; revisions: number }>('SELECT COUNT(*) AS items, COALESCE(SUM(revision), 0) AS revisions FROM items WHERE session_id = ?', sessionId) as { items: number; revisions: number };
  }

  /** When anything was last written in a chat (a word, a step of a tool, a question): its newest item's time; null for a chat with nothing in it. */
  lastWrittenAt(sessionId: string): number | null {
    return this.core.get<{ at: number | null }>('SELECT MAX(updated_at) AS at FROM items WHERE session_id = ?', sessionId)?.at ?? null;
  }

  lastShown(sessionId: string): number | null {
    return items.lastShown(this, sessionId);
  }

  shownChats(sessionIds: readonly string[]): Map<string, { agent: string; shown: number; replying: boolean }> {
    return items.shownChats(this, sessionIds);
  }

  shownSessionIds(): Set<string> {
    return items.shownSessionIds(this);
  }

  limitedSessionIds(): string[] {
    return sessions.limitedSessionIds(this);
  }

  /** The session's queued turns, oldest first. */
  queuedTurns(sessionId: string): Turn[] {
    return this.core.all<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? AND state = 'queued' ORDER BY ordinal`, sessionId);
  }

  dropQueued(sessionId: string, turnId: string): string | undefined {
    return sessions.dropQueued(this, sessionId, turnId);
  }

  runningTurn(sessionId: string): Turn | undefined {
    return this.core.get<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? AND state = 'running'`, sessionId);
  }

  listTurnItems(turnId: string): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE turn_id = ? ORDER BY ordinal`, turnId).map(toItem);
  }

  // What the lists of chats and slices need of a chat, each found by an index (`items_kind`, `items_turn`) and never
  // by reading the chat: a chat's items are megabytes, and these are asked for every chat at every change
  // (docs/plans/performance.md, item 14)

  /** The questions in a chat that are still open, in the order asked. */
  /** How many chats are mid-step (working or starting), in one count. */
  countWorking(): number {
    return this.core.get<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions WHERE internal = 0 AND state IN ('working', 'starting')`)?.n ?? 0;
  }

  asking(sessionIds: readonly string[]): Set<string> {
    return items.asking(this, sessionIds);
  }

  /** Every question still open, in every chat, oldest first: for the rare call that has to look across chats (`SliceQuestions`). */
  allOpenQuestions(): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE kind = 'question' AND json_extract(payload_json, '$.state') = 'open' ORDER BY created_at, ordinal`).map(toItem);
  }

  openQuestions(sessionId: string): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND kind = 'question' AND json_extract(payload_json, '$.state') = 'open' ORDER BY ordinal`, sessionId).map(toItem);
  }

  /** Every item of one kind in a chat, in transcript order (uses `items_kind`). */
  listOfKind(sessionId: string, kind: ItemKind): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND kind = ? ORDER BY ordinal`, sessionId, kind).map(toItem);
  }

  /** The first item of a kind in a chat (what the owner first asked). */
  firstOfKind(sessionId: string, kind: ItemKind): Item | undefined {
    const row = this.core.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND kind = ? ORDER BY ordinal LIMIT 1`, sessionId, kind);
    return row && toItem(row);
  }

  /** The last item of a kind in a chat (its summary). `shown`: the last one that is not hidden. */
  lastOfKind(sessionId: string, kind: ItemKind, shown = false): Item | undefined {
    const row = this.core.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND kind = ?${shown ? ' AND hidden = 0' : ''} ORDER BY ordinal DESC LIMIT 1`, sessionId, kind);
    return row && toItem(row);
  }

  /** The last thing an agent did in a reply that can be seen (never the message it was given). */
  lastDoneInTurn(turnId: string): Item | undefined {
    const row = this.core.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE turn_id = ? AND hidden = 0 AND kind <> 'user_message' ORDER BY ordinal DESC LIMIT 1`, turnId);
    return row && toItem(row);
  }

  // Drafts (the one thing a chat view holds that is not in the transcript)

  getDraft(sessionId: string): string {
    return this.core.get<{ text: string }>('SELECT text FROM drafts WHERE session_id = ?', sessionId)?.text ?? '';
  }

  setDraft(sessionId: string, text: string): void {
    sessions.setDraft(this, sessionId, text);
  }

  // Recovery

  recover(): RecoveryCounts {
    return sessions.recover(this);
  }
}
