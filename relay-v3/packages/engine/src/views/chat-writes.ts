// Chat changes the owner makes, each in one `BEGIN IMMEDIATE` transaction that announces the sessions, turns and items
// it wrote so the `chats` and `needs` views and the `chat` stream follow. A message the owner sends is kept as a queued
// turn with its `user_message` item: the agent runtime takes it from there, and until then `rewind` can take it back.
import { RUNNERS, type RpcInput, type SessionId } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type Conn = Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>;
type Blobs = Pick<BlobStore, 'put' | 'read'>;
type Open = RpcInput<'chat.open'>;
type Send = RpcInput<'chat.send'>;
type End = RpcInput<'chat.end'>;
type Update = RpcInput<'chat.update'>;

const LEAD = 'Lead';
/** How `chat.inbox` names a need that is a chat waiting on the owner (`ChatReads.needs`). */
const CHAT_NEED = 'chat:';
/** Until the runtime routes a new chat, it starts on the first AI tool the contract names; `chat.update` moves it. */
const FIRST_RUNNER = RUNNERS[0];

const INSERT_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, title, state, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?)`;
const NEXT_ORDINALS = `SELECT (SELECT coalesce(max(ordinal), 0) + 1 FROM turns WHERE session_id = ?1) AS turn,
  (SELECT coalesce(max(ordinal), 0) + 1 FROM items WHERE session_id = ?1) AS item`;
const INSERT_TURN = `INSERT INTO turns (session_id, ordinal, source, state, created_at) VALUES (?, ?, 'owner', 'queued', ?) RETURNING id`;
const INSERT_ITEM = `INSERT INTO items (session_id, turn_id, item_key, ordinal, kind, payload_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, 'user_message', ?, ?, ?) RETURNING id`;
const INSERT_BLOB = 'INSERT INTO item_blobs (item_id, hash, size_bytes) VALUES (?, ?, ?)';
const INLINE_LIMIT = 'SELECT inline_payload_max_bytes AS limitBytes FROM project_settings WHERE id = 1';
const TOUCH = 'UPDATE sessions SET updated_at = ? WHERE id = ?';
/** The owner wrote to the chat: it may be woken again, and a parked one is unparked (as `WakeScheduler.ownerSent`). */
const OWNER_SENT = 'UPDATE sessions SET stopped_by_owner = 0, wake_failures = 0, updated_at = ? WHERE id = ?';
/** The owner's message at `ordinal` while its turn is still queued: the only one `rewind` may take back. */
const QUEUED_MESSAGE = `SELECT t.id AS turnId, i.payload_json AS payload, b.hash AS hash
  FROM items AS i JOIN turns AS t ON t.id = i.turn_id LEFT JOIN item_blobs AS b ON b.item_id = i.id
  WHERE i.session_id = ? AND i.ordinal = ? AND i.kind = 'user_message' AND t.state = 'queued'`;

/** The options a chat runs on, by the column each is kept in. */
const RUN_OPTIONS: Readonly<Record<string, string>> = { model: 'model_id', effort: 'effort' };
/** An open chat that already holds items: its conversation has begun on the model it runs on. */
const UNDER_WAY = 'SELECT 1 AS yes FROM sessions AS s WHERE s.id = ? AND s.ended_at IS NULL AND EXISTS (SELECT 1 FROM items WHERE session_id = s.id)';

/** The text an owner's message carries, with what it was sent as. */
interface Message {
  readonly text: string;
  readonly [key: string]: unknown;
}

/** A message ready to append: its payload, and the blob holding it when it is too large to keep inline. */
interface Stored {
  readonly payload: string;
  readonly blob: { readonly hash: string; readonly sizeBytes: number } | null;
}

export class ChatWrites {
  constructor(
    private readonly conn: Conn,
    private readonly blobs: Blobs,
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

  send(input: Send): void {
    const message: Message = input.kind === 'answer'
      ? { text: Object.entries(input.answers).map(([question, answer]) => `${question}\n${answer}`).join('\n\n'), answers: input.answers }
      : { text: input.text, steer: input.kind === 'steer' || undefined, attachments: input.attachments };
    const stored = this.store(message);
    this.conn.transaction(() => this.append(input.sessionId, stored));
  }

  end(input: End): void {
    this.conn.transaction(() => {
      if (input.how === 'delete') {
        const deleted = this.conn.prepare('DELETE FROM sessions WHERE id IN (SELECT value FROM json_each(?)) RETURNING id')
          .all(JSON.stringify(input.sessionIds)) as { id: string }[];
        for (const { id } of deleted) this.conn.changed('sessions', id);
        return;
      }
      const now = this.now();
      this.stopTurns([input.sessionId], now);
      if (input.how === 'stop') {
        // Nothing wakes a chat the owner stopped until they write to it again (`WakeScheduler`).
        this.setSession(input.sessionId, "state = 'idle', stopped_by_owner = 1", []);
      } else {
        this.setSession(input.sessionId, "state = 'closed', ended_at = coalesce(ended_at, ?)", [now]);
      }
    });
  }

  /** Stops the turns of chats `sessionIds` not yet answered, so none is taken: the runner ends the one in flight. */
  halt(sessionIds: readonly string[]): void {
    this.conn.transaction(() => this.stopTurns(sessionIds, this.now()));
  }

  private stopTurns(sessionIds: readonly string[], now: number): void {
    const stopped = this.conn.prepare(`UPDATE turns SET state = 'stopped', ended_at = ?
      WHERE session_id IN (SELECT value FROM json_each(?)) AND state IN ('queued', 'running') RETURNING id`)
      .all(now, JSON.stringify(sessionIds)) as { id: number }[];
    for (const { id } of stopped) this.conn.changed('turns', id);
  }

  update(input: Update): void {
    this.conn.transaction(() => {
      switch (input.set) {
        case 'title':
          return this.setSession(input.sessionId, 'title = ?', [input.title]);
        case 'done':
          return this.setSession(input.sessionId, input.done ? 'ended_at = coalesce(ended_at, ?)' : 'ended_at = NULL', input.done ? [this.now()] : []);
        case 'option': {
          const column = Object.hasOwn(RUN_OPTIONS, input.key) ? RUN_OPTIONS[input.key] : undefined;
          if (column === undefined) throw new Error(`A chat has no option "${input.key}"`);
          // The model a conversation runs on is fixed once it has begun: it carries on elsewhere by `move`, or anew.
          if (this.conn.prepare(UNDER_WAY).get(input.sessionId)) throw new Error(`A chat under way keeps its ${input.key}; move it or start a fresh chat`);
          return this.setSession(input.sessionId, `${column} = ?`, [input.value]);
        }
        case 'move':
          return this.setSession(input.sessionId, 'runner_kind = ?, model_id = ?', [input.runner, input.model ?? null]);
      }
    });
  }

  /** Dismisses a need `chat.inbox` listed: a chat waiting on the owner goes back to idle. */
  dismiss(needId: string): void {
    // A slice held for the owner is settled from its own card: dismissing it here would leave the hold in place.
    if (!needId.startsWith(CHAT_NEED)) throw new Error('A slice waiting on you is settled from its card');
    this.conn.transaction(() => this.setSession(needId.slice(CHAT_NEED.length), "state = CASE WHEN state = 'needs_user' THEN 'idle' ELSE state END", []));
  }

  /** Takes back the owner's message at turn `turnId` while it is still queued, and gives its text back. */
  rewind({ sessionId, turnId }: RpcInput<'chat.rewind'>): { text: string } {
    return this.conn.transaction(() => {
      const row = this.conn.prepare(QUEUED_MESSAGE).get(sessionId, turnId) as { turnId: number; payload: string | null; hash: string | null } | undefined;
      if (!row) throw new Error('That message has already been sent');
      const payload = row.hash === null ? row.payload : this.blobs.read(row.hash);
      this.conn.prepare('DELETE FROM turns WHERE id = ?').run(row.turnId); // its item goes with it
      this.conn.changed('turns', row.turnId);
      this.touch(sessionId, TOUCH);
      const text = payload === null ? '' : (JSON.parse(payload) as Partial<Message>).text;
      return { text: typeof text === 'string' ? text : '' };
    });
  }

  private primaryLead(): SessionId {
    return this.conn.transaction(() => {
      const found = this.conn.prepare('SELECT id FROM sessions WHERE is_primary_lead = 1').get() as { id: SessionId } | undefined;
      if (found) return found.id;
      const id = this.insert(LEAD, '');
      this.conn.prepare('UPDATE sessions SET is_primary_lead = 1 WHERE id = ?').run(id);
      return id;
    });
  }

  /** A new chat with `agent`, its first message `prompt` when one is given. */
  private start(agent: string, prompt: string | undefined, title = prompt?.split('\n')[0]?.trim() ?? ''): SessionId {
    const stored = prompt ? this.store({ text: prompt }) : null;
    return this.conn.transaction(() => {
      const id = this.insert(agent, title);
      if (stored) this.append(id, stored);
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
    this.conn.transaction(() => this.setSession(sessionId, "ended_at = NULL, state = CASE WHEN state = 'closed' THEN 'idle' ELSE state END", []));
    return sessionId as SessionId;
  }

  private insert(agent: string, title: string, runner: string = FIRST_RUNNER, model: string | null = null, effort: string | null = null): SessionId {
    const id = randomUUID() as SessionId;
    const now = this.now();
    this.conn.prepare(INSERT_SESSION).run(id, agent, runner, model, effort, title, now, now);
    this.conn.changed('sessions', id);
    return id;
  }

  /**
   * The payload of the owner's `message`, put in `blobs/` when too large to keep inline. Called before the transaction
   * that appends it, as `ItemPayloads.write` does, so the write lock is not held across the file write; a blob whose
   * transaction fails stays unreferenced until the orphan sweep removes it.
   */
  private store(message: Message): Stored {
    const payload = JSON.stringify({ ...message, source: 'owner' });
    const { limitBytes } = this.conn.prepare(INLINE_LIMIT).get() as { limitBytes: number };
    return { payload, blob: Buffer.byteLength(payload, 'utf8') > limitBytes ? this.blobs.put(payload) : null };
  }

  /** Appends a stored owner message as a queued turn with its item; the owner writing lets the chat be woken again. */
  private append(sessionId: string, { payload, blob }: Stored): void {
    const now = this.now();
    this.touch(sessionId, OWNER_SENT); // an unknown chat throws here, before anything is written for it
    const next = this.conn.prepare(NEXT_ORDINALS).get(sessionId) as { turn: number; item: number };
    const turnId = Number((this.conn.prepare(INSERT_TURN).get(sessionId, next.turn, now) as { id: number }).id);
    const item = this.conn.prepare(INSERT_ITEM).get(sessionId, turnId, randomUUID(), next.item, blob ? null : payload, now, now) as { id: number };
    if (blob) this.conn.prepare(INSERT_BLOB).run(item.id, blob.hash, blob.sizeBytes);
    this.conn.changed('turns', turnId);
    this.conn.changed('items', Number(item.id));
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
