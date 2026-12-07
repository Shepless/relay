// Chat changes the owner makes, each in one `BEGIN IMMEDIATE` transaction that announces the sessions, turns and items
// it wrote so the `chats` and `needs` views and the `chat` stream follow. A message the owner sends is kept in the chat's
// queue (`ChatQueue`): the agent runtime takes it from there, and until then it can be edited, removed or taken back.
import { RUNNERS, type RpcInput, type SessionId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';
import { addModelSwitch } from './chat-items';
import type { ChatQueue, Stored } from './chat-queue';

type Conn = Pick<SqlConnection, 'prepare' | 'transaction' | 'changed'>;
type Open = RpcInput<'chat.open'>;
type Send = RpcInput<'chat.send'>;
type End = RpcInput<'chat.end'>;
type Update = RpcInput<'chat.update'>;
type Move = Extract<Update, { set: 'move' }>;
type Retry = RpcInput<'chat.retry'>;
type Edit = RpcInput<'chat.edit'>;

const LEAD = 'Lead';
/** How `chat.inbox` names a need that is a chat waiting on the owner (`ChatReads.needs`). */
const CHAT_NEED = 'chat:';
/** Until the runtime routes a new chat, it starts on the first AI tool the contract names; `chat.update` moves it. */
const FIRST_RUNNER = RUNNERS[0];

const INSERT_SESSION = `INSERT INTO sessions (id, agent_name, runner_kind, model_id, effort, title, state, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'idle', ?, ?)`;
/** The owner wrote to the chat: it may be woken again, and a parked one is unparked (as `WakeScheduler.ownerSent`). */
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
/** The chat's latest turn the owner asked (or retried): the only one Retry and Edit may replace. */
const LATEST_ASKED = `SELECT id, replaced_kind AS replaced FROM turns WHERE session_id = ? AND source IN ('owner', 'retry')
  ORDER BY ordinal DESC LIMIT 1`;
const REPLACE = 'UPDATE turns SET replaced_kind = ? WHERE id = ?';
/** The turn just queued (the chat had none queued) runs as `source`, replacing turn `?`. */
const SUPERSEDE = "UPDATE turns SET source = ?, supersedes_turn_id = ? WHERE session_id = ? AND state = 'queued' RETURNING id";
const HIDE_MESSAGES = "UPDATE items SET hidden = 1 WHERE turn_id = ? AND kind = 'user_message'";
const CLEAR_DRAFT = "UPDATE sessions SET draft_text = '' WHERE id = ?";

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

  /** Queues the owner's message, answers or steer; a steer is taken ahead of every other queued message. */
  send(input: Send): void {
    const message = input.kind === 'answer'
      ? { text: Object.entries(input.answers).map(([question, answer]) => `${question}\n${answer}`).join('\n\n'), answers: input.answers }
      : { text: input.text, attachments: input.attachments };
    const stored = this.queue.store(message);
    this.conn.transaction(() => this.append(input.sessionId, stored, input.kind === 'steer'));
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
      // A stopped chat keeps its queue, still editable, taken once the owner writes again; a closed one drops it.
      this.stopTurns([input.sessionId], now, input.how === 'close');
      if (input.how === 'stop') {
        // Nothing wakes a chat the owner stopped, nor takes its queue, until they write to it again (`WakeScheduler`, `ChatQueue.take`).
        this.setSession(input.sessionId, "state = 'idle', stopped_by_owner = 1", []);
      } else {
        this.setSession(input.sessionId, "state = 'closed', ended_at = coalesce(ended_at, ?)", [now]);
      }
    });
  }

  /**
   * Ends the turns of chats `sessionIds`, about to be deleted, not yet answered, so none is taken.
   */
  halt(sessionIds: readonly string[]): void {
    this.conn.transaction(() => this.stopTurns(sessionIds, this.now(), true));
  }

  /**
   * Marks the turn in flight of chats `sessionIds` stopped (the runner ends it); with `drop`, messages still queued go
   * too, items and all: they were never sent, so they never reach the transcript.
   */
  private stopTurns(sessionIds: readonly string[], now: number, drop: boolean): void {
    const ids = JSON.stringify(sessionIds);
    const dropped = drop
      ? this.conn.prepare(`DELETE FROM turns WHERE session_id IN (SELECT value FROM json_each(?)) AND state = 'queued' RETURNING id`).all(ids) as { id: number }[]
      : [];
    const stopped = this.conn.prepare(`UPDATE turns SET state = 'stopped', ended_at = ?
      WHERE session_id IN (SELECT value FROM json_each(?)) AND state = 'running' RETURNING id`)
      .all(now, ids) as { id: number }[];
    for (const { id } of [...dropped, ...stopped]) this.conn.changed('turns', id);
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
          return this.move(input);
      }
    });
  }

  /**
   * Runs the latest turn the owner asked again, as a new turn, from a hidden copy of its prompt (no second bubble); the
   * old turn and its reply stay, marked retried.
   */
  retry({ sessionId, turnId }: Retry): { turnId: number } {
    const stored = this.queue.store({ text: this.queue.prompt(turnId) });
    return this.conn.transaction(() => this.replace(sessionId, turnId, 'retried', stored));
  }

  /** Runs the owner's edited latest message as a new turn; the old message and its reply stay, marked edited. */
  edit({ sessionId, turnId, text, attachments }: Edit): { turnId: number } {
    const stored = this.queue.store({ text, attachments });
    return this.conn.transaction(() => this.replace(sessionId, turnId, 'edited', stored));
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
    if (kind === 'retried') this.conn.prepare(HIDE_MESSAGES).run(id);
    else this.conn.prepare(CLEAR_DRAFT).run(sessionId);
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

  /** Dismisses a need `chat.inbox` listed: a chat waiting on the owner goes back to idle. */
  dismiss(needId: string): void {
    // A slice held for the owner is settled from its own card: dismissing it here would leave the hold in place.
    if (!needId.startsWith(CHAT_NEED)) throw new Error('A slice waiting on you is settled from its card');
    this.conn.transaction(() => this.setSession(needId.slice(CHAT_NEED.length), "state = CASE WHEN state = 'needs_user' THEN 'idle' ELSE state END", []));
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

  /** Queues a stored owner message; the owner writing lets the chat be woken again. */
  private append(sessionId: string, stored: Stored, steer: boolean): void {
    this.touch(sessionId, OWNER_SENT); // an unknown chat throws here, before anything is written for it
    this.queue.append(sessionId, stored, steer);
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
