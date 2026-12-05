import type { Item, ItemKind, Session, SessionState, Turn, TurnSource, TurnState, TurnTokens } from '../../shared/contracts/journal';
import { ok, refuse, type Outcome, type StoreCore } from './StoreCore';
import { SESSION_TRANSITIONS, TURN_TRANSITIONS, isTerminal } from './transitions';
import { FIRST_LINE_CHARS } from './migrations';
import { isSameOutput, joinPayload, splitPayload, type Blobs } from './Blobs';

const SESSION_COLUMNS = `id, agent_name AS agentName, runner_kind AS runnerKind, runner_session_id AS runnerSessionId,
  worktree_id AS worktreeId, parent_session_id AS parentSessionId, dispatch_id AS dispatchId, state, cwd,
  runner_json AS runnerJson, base_tree AS baseTree, created_at AS createdAt, updated_at AS updatedAt, done_at AS doneAt,
  first_line AS firstLine, first_at AS firstAt`;
const TURN_COLUMNS = `id, session_id AS sessionId, ordinal, source, state, stop_reason AS stopReason,
  created_at AS createdAt, started_at AS startedAt, ended_at AS endedAt, tree_before AS treeBefore, tree_after AS treeAfter,
  input_tokens AS inputTokens, cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens, output_tokens AS outputTokens`;
const ITEM_COLUMNS = `session_id AS sessionId, item_id AS itemId, turn_id AS turnId, ordinal, revision, kind,
  payload_json AS payloadJson, hidden, created_at AS createdAt, updated_at AS updatedAt`;

type SessionRow = Omit<Session, 'runner'> & { runnerJson: string | null };

function toSession(row: SessionRow): Session {
  const { runnerJson, ...rest } = row;
  return { ...rest, runner: runnerJson === null ? null : (JSON.parse(runnerJson) as Record<string, unknown>) };
}

type ItemRow = Omit<Item, 'payload' | 'hidden'> & { payloadJson: string; hidden: number };

function toItem(row: ItemRow): Item {
  const { payloadJson, hidden, ...rest } = row;
  return { ...rest, payload: JSON.parse(payloadJson) as Record<string, unknown>, hidden: hidden !== 0 };
}

export interface RecoveryCounts {
  turnsInterrupted: number;
  sessionsInterrupted: number;
  /** Chats that were idle: closed, because their runner went with the host. */
  sessionsClosed: number;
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

  constructor(private readonly core: StoreCore) {}

  /** A payload as its row keeps it: what is big written to its file first (durably), a reference left in its place. */
  private stored(kind: ItemKind, payload: Record<string, unknown>): string {
    if (this.blobs) {
      const split = splitPayload(kind, payload);
      if (split.payload !== payload) {
        this.blobs.writeSync(split.pieces);
        return JSON.stringify(split.payload);
      }
    }
    return JSON.stringify(payload);
  }

  /**
   * The one way a reader gets an item whole: each moved piece (a picture, a long tool output) read back from its file,
   * and a step's own output made again. For what shows or sends that piece: one item asked for (a step the owner
   * unfolds), a message sent again to its agent, and the chat's transcript, which reads its pictures but no step
   * (`steps: false`: a step is sent as its row keeps it, with the start of each long text, and read whole when it
   * is unfolded). A list, the Dashboard and the plan read rows as they are, and never a file.
   */
  full(item: Item, read: { steps?: boolean } = {}): Item {
    if (read.steps === false && item.kind === 'tool_call') {
      return item;
    }
    const payload = joinPayload(item.payload, this.blobs, (hash) => this.core.log.warn('store.blob_missing', { sessionId: item.sessionId, itemId: item.itemId, hash }));
    return payload === item.payload ? item : { ...item, payload };
  }

  // Sessions

  createSession(input: {
    id?: string;
    agentName: string;
    runnerKind: string;
    cwd?: string | null;
    worktreeId?: string | null;
    parentSessionId?: string | null;
    dispatchId?: string | null;
    /** A chat of Relay's own (reading usage): left out of every list. */
    internal?: boolean;
  }): Session {
    return this.core.transaction(() => {
      const id = input.id ?? this.core.ids.next();
      const now = this.core.clock.now();
      this.core.run(
        `INSERT INTO sessions (id, agent_name, runner_kind, cwd, worktree_id, parent_session_id, dispatch_id, internal, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, ?)`,
        id,
        input.agentName,
        input.runnerKind,
        input.cwd ?? null,
        input.worktreeId ?? null,
        input.parentSessionId ?? null,
        input.dispatchId ?? null,
        input.internal ? 1 : 0,
        now,
        now,
      );
      this.core.emit({ table: 'sessions', op: 'insert', id, sessionId: id });
      return this.getSession(id) as Session;
    });
  }

  getSession(id: string): Session | undefined {
    const row = this.core.get<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = ?`, id);
    return row && toSession(row);
  }

  listSessions(): Session[] {
    return this.core.all<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE internal = 0 ORDER BY created_at, rowid`).map(toSession);
  }

  /** Relay's own chats (reading usage, reading what a tool offers), which no list shows. */
  listInternalSessions(): Session[] {
    return this.core.all<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE internal = 1 ORDER BY created_at, rowid`).map(toSession);
  }

  /** True for a chat of Relay's own, which gets no preamble, no agent settings and no tools. */
  isInternal(id: string): boolean {
    return this.core.get<{ internal: number }>('SELECT internal FROM sessions WHERE id = ?', id)?.internal === 1;
  }

  /**
   * Marks a chat as done (`at`), or opens it again (null). This is the user's own flag: it stops
   * nothing, removes nothing and does not count as activity in the chat.
   */
  setDone(id: string, at: number | null): Outcome<Session> {
    return this.core.transaction(() => {
      const changed = this.core.run('UPDATE sessions SET done_at = ? WHERE id = ?', at, id);
      if (changed.changes === 0) {
        return refuse('not_found', `sessions ${id} does not exist`);
      }
      this.core.emit({ table: 'sessions', op: 'update', id, sessionId: id });
      return ok(this.getSession(id) as Session);
    });
  }

  setSessionState(id: string, to: SessionState): Outcome<Session> {
    return this.core.move({
      table: 'sessions',
      id,
      to,
      map: SESSION_TRANSITIONS,
      read: (key) => this.getSession(key),
      set: { updated_at: this.core.clock.now() },
      event: (session) => ({ id: session.id, sessionId: session.id }),
    });
  }

  /** Records the runner's own id for the session (which a later resume needs) and what the runner reported about itself. */
  /** `quiet`: facts kept about a chat (its name, who began it) that are not news: when it last changed stays as it was. */
  /**
   * `kind: 'context'`: only how full the agent's memory is (`runner.context`), which comes with every reading of its use,
   * many times a turn. Said in the change so the views that do not show it are not made again (`contextOnly`,
   * src/plan/views.ts). It still moves when the chat last changed: that is how a working agent is known not to be silent.
   */
  setRunnerInfo(id: string, info: { runnerSessionId?: string; runner?: Record<string, unknown> }, quiet = false, kind?: 'context'): Outcome<Session> {
    return this.core.transaction(() => {
      const changed = this.core.run(
        'UPDATE sessions SET runner_session_id = COALESCE(?, runner_session_id), runner_json = COALESCE(?, runner_json), updated_at = COALESCE(?, updated_at) WHERE id = ?',
        info.runnerSessionId ?? null,
        info.runner ? JSON.stringify(info.runner) : null,
        quiet ? null : this.core.clock.now(),
        id,
      );
      if (changed.changes === 0) {
        return refuse('not_found', `sessions ${id} does not exist`);
      }
      this.core.emit({ table: 'sessions', op: 'update', id, sessionId: id, ...(kind ? { kind } : {}) });
      return ok(this.getSession(id) as Session);
    });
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

  /**
   * Records a turn, whatever started it. It starts `queued`; `setTurnState(id, 'running')` starts it,
   * which is refused while another turn of the session is running.
   */
  createTurn(input: { id?: string; sessionId: string; source: TurnSource }): Outcome<Turn> {
    return this.core.transaction(() => {
      if (!this.getSession(input.sessionId)) {
        return refuse('not_found', `sessions ${input.sessionId} does not exist`);
      }
      const id = input.id ?? this.core.ids.next();
      const next = this.core.get<{ n: number }>('SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM turns WHERE session_id = ?', input.sessionId) as { n: number };
      this.core.run(
        `INSERT INTO turns (id, session_id, ordinal, source, state, created_at) VALUES (?, ?, ?, ?, 'queued', ?)`,
        id,
        input.sessionId,
        next.n,
        input.source,
        this.core.clock.now(),
      );
      this.core.emit({ table: 'turns', op: 'insert', id, sessionId: input.sessionId });
      return ok(this.getTurn(id) as Turn);
    });
  }

  getTurn(id: string): Turn | undefined {
    return this.core.get<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE id = ?`, id);
  }

  listTurns(sessionId: string): Turn[] {
    return this.core.all<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? ORDER BY ordinal`, sessionId);
  }

  /** A turn ends in exactly one terminal state, written once. A user stop is `stopped`, not a failure. */
  setTurnState(id: string, to: TurnState, detail: { stopReason?: string } = {}): Outcome<Turn> {
    const now = this.core.clock.now();
    const moved = this.core.move({
      table: 'turns',
      id,
      to,
      map: TURN_TRANSITIONS,
      read: (key) => this.getTurn(key),
      guard: (turn) => {
        if (to !== 'running') {
          return undefined;
        }
        const running = this.core.get<{ id: string }>(`SELECT id FROM turns WHERE session_id = ? AND state = 'running'`, turn.sessionId);
        return running ? `turn ${running.id} of session ${turn.sessionId} is still running` : undefined;
      },
      set: to === 'running' ? { started_at: now } : isTerminal(TURN_TRANSITIONS, to) ? { ended_at: now, stop_reason: detail.stopReason ?? null } : {},
      event: (turn) => ({ id: turn.id, sessionId: turn.sessionId }),
    });
    // (a turn that ended other than normally leaves no step still going: what it had under way is finished as stopped)
    if (moved.ok && (to === 'stopped' || to === 'failed' || to === 'interrupted')) {
      this.finishSteps(moved.value.sessionId, id);
    }
    return moved;
  }

  /** The steps (`tool_call`) of a turn still pending or running are finished as stopped. Returns how many. */
  finishSteps(sessionId: string, turnId: string): number {
    const open = this.core.all<{ itemId: string }>(
      `SELECT item_id AS itemId FROM items WHERE session_id = ? AND turn_id = ? AND kind = 'tool_call' AND COALESCE(json_extract(payload_json, '$.state'), 'pending') IN ('pending', 'running', 'in_progress')`,
      sessionId,
      turnId,
    );
    for (const { itemId } of open) {
      this.upsertItem({ sessionId, itemId, kind: 'tool_call', mode: 'merge', payload: { state: 'stopped' } });
    }
    return open.length;
  }

  // Items

  /**
   * Writes an item by its id: the first write creates the row at the end of the session's
   * transcript; every later write with the same id updates that one row and raises its revision.
   * A runner that re-sends or updates a tool call therefore never produces a second row.
   *
   * `mode: 'merge'` lays the given payload's top-level keys over the stored payload; the default
   * replaces it. The kind and position of an item never change.
   */
  upsertItem(input: {
    sessionId: string;
    itemId?: string;
    turnId?: string | null;
    kind: ItemKind;
    payload: Record<string, unknown>;
    hidden?: boolean;
    mode?: 'replace' | 'merge';
  }): Outcome<Item> {
    return this.core.transaction(() => {
      if (!this.getSession(input.sessionId)) {
        return refuse('not_found', `sessions ${input.sessionId} does not exist`);
      }
      const now = this.core.clock.now();
      const itemId = input.itemId ?? this.core.ids.next();
      const existing = this.getItem(input.sessionId, itemId);
      if (!existing) {
        const next = this.core.get<{ n: number }>('SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM items WHERE session_id = ?', input.sessionId) as { n: number };
        this.core.run(
          `INSERT INTO items (session_id, item_id, turn_id, ordinal, revision, kind, payload_json, hidden, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          input.sessionId,
          itemId,
          input.turnId ?? null,
          next.n,
          input.kind,
          this.stored(input.kind, input.payload),
          input.hidden ? 1 : 0,
          now,
          now,
        );
        // (what the chat was first asked is kept on the chat, once: `first_line`)
        if (input.kind === 'user_message' && typeof input.payload.text === 'string') {
          this.core.run('UPDATE sessions SET first_line = ?, first_at = ? WHERE id = ? AND first_at IS NULL', input.payload.text.trim().slice(0, FIRST_LINE_CHARS), now, input.sessionId);
        }
        this.core.emit({ table: 'items', op: 'insert', id: itemId, sessionId: input.sessionId, kind: input.kind });
        return ok(this.getItem(input.sessionId, itemId) as Item);
      }
      if (existing.kind !== input.kind) {
        this.core.log.warn('store.item_kind_change_refused', { sessionId: input.sessionId, itemId, from: existing.kind, to: input.kind });
        return refuse('conflict', `item ${itemId} is a ${existing.kind}; it cannot become a ${input.kind}`);
      }
      // (a step's own output kept once is made from what the chat shows: when only that changes, its own output is made first, as it was)
      const base = input.mode === 'merge' && isSameOutput(existing.payload.rawOutput) && 'content' in input.payload && !('rawOutput' in input.payload) ? this.full(existing).payload : existing.payload;
      const payload = input.mode === 'merge' ? { ...base, ...input.payload } : input.payload;
      this.core.run(
        `UPDATE items SET payload_json = ?, hidden = ?, revision = revision + 1, updated_at = ? WHERE session_id = ? AND item_id = ?`,
        this.stored(input.kind, payload),
        (input.hidden ?? existing.hidden) ? 1 : 0,
        now,
        input.sessionId,
        itemId,
      );
      this.core.emit({ table: 'items', op: 'update', id: itemId, sessionId: input.sessionId, kind: input.kind });
      return ok(this.getItem(input.sessionId, itemId) as Item);
    });
  }

  /**
   * A streamed write: the text of a message or a thought as it grows, many times a reply. One UPDATE, with nothing
   * read first and nothing read back. An item that is not there yet (or is of another kind) goes through `upsertItem`,
   * which makes the row in its place in the transcript, or refuses.
   */
  streamItem(input: { sessionId: string; itemId: string; turnId?: string | null; kind: ItemKind; payload: Record<string, unknown>; /** Only for an item made here: one already written keeps how it is. */ hidden?: boolean }): void {
    const changed = this.core.run(
      'UPDATE items SET payload_json = ?, revision = revision + 1, updated_at = ? WHERE session_id = ? AND item_id = ? AND kind = ?',
      this.stored(input.kind, input.payload),
      this.core.clock.now(),
      input.sessionId,
      input.itemId,
      input.kind,
    );
    if (changed.changes === 0) {
      this.upsertItem(input);
      return;
    }
    this.core.emit({ table: 'items', op: 'update', id: input.itemId, sessionId: input.sessionId, kind: input.kind });
  }

  getItem(sessionId: string, itemId: string): Item | undefined {
    const row = this.core.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND item_id = ?`, sessionId, itemId);
    return row && toItem(row);
  }

  listItems(sessionId: string, afterOrdinal = 0): Item[] {
    return this.core.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM items WHERE session_id = ? AND ordinal > ? ORDER BY ordinal`, sessionId, afterOrdinal).map(toItem);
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

  /**
   * When the newest thing in a chat that the owner can see was written; null for a chat with nothing to show. The one
   * rule for "can be seen": a message, a reply, a step, changed files or a question that was asked. Never a notice
   * (drawn only inside a reply, and a chat that holds nothing else is a blank page), never a hidden item, never a
   * permission Relay settled by itself.
   */
  lastShown(sessionId: string): number | null {
    return (
      this.core.get<{ at: number }>(
        `SELECT updated_at AS at FROM items WHERE session_id = ? AND hidden = 0 AND kind IN ('user_message', 'assistant_message', 'reasoning', 'tool_call', 'edits', 'question')
           AND NOT (kind = 'question' AND json_extract(payload_json, '$.automatic') = 1) ORDER BY ordinal DESC LIMIT 1`,
        sessionId,
      )?.at ?? null
    );
  }

  /** The sessions that hold at least one item the owner can see, in one query (replaces per-session `lastShown`). */
  shownSessionIds(): Set<string> {
    return new Set(
      this.core
        .all<{ sessionId: string }>(
          `SELECT DISTINCT session_id AS sessionId FROM items
           WHERE hidden = 0 AND kind IN ('user_message', 'assistant_message', 'reasoning', 'tool_call', 'edits', 'question')
             AND NOT (kind = 'question' AND json_extract(payload_json, '$.automatic') = 1)`,
        )
        .map((row) => row.sessionId),
    );
  }

  /** The session's queued turns, oldest first. */
  queuedTurns(sessionId: string): Turn[] {
    return this.core.all<Turn>(`SELECT ${TURN_COLUMNS} FROM turns WHERE session_id = ? AND state = 'queued' ORDER BY ordinal`, sessionId);
  }

  /**
   * Takes back a message that is still waiting to be sent (its turn `queued`): the turn and what it holds go, and the
   * message's text is given back. Undefined when it is no longer waiting (it was sent the moment before).
   */
  dropQueued(sessionId: string, turnId: string): string | undefined {
    return this.core.transaction(() => {
      const turn = this.getTurn(turnId);
      if (!turn || turn.sessionId !== sessionId || turn.state !== 'queued') {
        return undefined;
      }
      const message = this.listTurnItems(turnId).find((item) => item.kind === 'user_message');
      this.core.run('DELETE FROM items WHERE turn_id = ?', turnId);
      this.core.run('DELETE FROM turns WHERE id = ?', turnId);
      this.core.emit({ table: 'turns', op: 'update', id: turnId, sessionId });
      this.core.emit({ table: 'items', op: 'update', id: message?.itemId ?? turnId, sessionId, kind: 'user_message' });
      return typeof message?.payload.text === 'string' ? message.payload.text : '';
    });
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

  /** Of these chats, those with a question open, in one read by the index: the lists of chats look at a chat marked done only when it asks. */
  asking(sessionIds: readonly string[]): Set<string> {
    if (!sessionIds.length) {
      return new Set();
    }
    return new Set(
      this.core
        .all<{ sessionId: string }>(`SELECT session_id AS sessionId FROM items WHERE session_id IN (${sessionIds.map(() => '?').join(', ')}) AND kind = 'question' AND json_extract(payload_json, '$.state') = 'open'`, ...sessionIds)
        .map((row) => row.sessionId),
    );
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

  /** Saves the composer's text. No change event: only the view that typed it shows it. */
  setDraft(sessionId: string, text: string): void {
    if (text) {
      this.core.run(
        'INSERT INTO drafts (session_id, text, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at',
        sessionId,
        text,
        this.core.clock.now(),
      );
    } else {
      this.core.run('DELETE FROM drafts WHERE session_id = ?', sessionId);
    }
  }

  // Recovery

  /**
   * Run once when the store opens after a restart: nothing that was in flight is known to have
   * finished, so running turns and live sessions become `interrupted`, and idle sessions are closed.
   * Queued turns stay queued.
   * Nothing is marked ended or succeeded, and nothing is resumed.
   */
  recover(): RecoveryCounts {
    return this.core.transaction(() => {
      const turns = this.core.all<{ id: string }>(`SELECT id FROM turns WHERE state = 'running'`);
      for (const turn of turns) {
        this.setTurnState(turn.id, 'interrupted', { stopReason: 'host_restart' });
      }
      const sessions = this.core.all<{ id: string }>(`SELECT id FROM sessions WHERE state IN ('starting', 'working', 'needs_user')`);
      for (const session of sessions) {
        this.setSessionState(session.id, 'interrupted');
      }
      // A chat that was idle has no runner any more either: it is closed, so nothing shows it as ready to
      // take a message. It keeps its history and is continued like any closed chat.
      const idle = this.core.all<{ id: string }>(`SELECT id FROM sessions WHERE state = 'idle'`);
      for (const session of idle) {
        this.setSessionState(session.id, 'stopped');
      }
      // (steps left going by a turn that ended other than normally before that was done at its end: finished now)
      for (const turn of this.core.all<{ id: string; sessionId: string }>(
        `SELECT DISTINCT t.id, t.session_id AS sessionId FROM turns t JOIN items i ON i.turn_id = t.id AND i.session_id = t.session_id
         WHERE t.state IN ('stopped', 'failed', 'interrupted') AND i.kind = 'tool_call' AND COALESCE(json_extract(i.payload_json, '$.state'), 'pending') IN ('pending', 'running', 'in_progress')`,
      )) {
        this.finishSteps(turn.sessionId, turn.id);
      }
      this.lastRecovery = { interrupted: sessions.map((session) => session.id), closed: idle.map((session) => session.id) };
      return { turnsInterrupted: turns.length, sessionsInterrupted: sessions.length, sessionsClosed: idle.length };
    });
  }
}
