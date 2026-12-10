// The `chat` stream: a subscriber is sent the items of one chat past the last it showed (without one, only the chat's
// tail, older items paged in with `chat.transcript`), first as catch-up (`more` while catch-up is still to come), then as soon as a commit writes or revises items: new ones, and revised ones again
// whole (a tool call finishing, a question answered, its turn ending), except text streaming into an item it was sent,
// which goes as just the text added. The commits of one synchronous run are read once, for the followers of the chats
// they touched, in the microtask right after them: no timer or poll. A chat's queue is sent with the first delta and
// again, whole, in the next delta after it changed. Each chunk carries the `turnMeta` of the turns its items belong to
// (a turn's change resends its items, so its telemetry follows).
import type { ServerToEngine, StreamDelta } from '@relay-v3/contract';
import type { ChatReads } from './chat-reads';

type StreamRef = Extract<ServerToEngine, { type: 'stream.sub' }>['stream'];
type Queue = ReturnType<ChatReads['queue']>;
type Chunk = ReturnType<ChatReads['itemsSince']>;
type ChatRef = Extract<StreamRef, { name: 'chat' }>;
type ChatItem = NonNullable<Chunk['items']>[number];
type TextAppend = NonNullable<Chunk['appends']>[number];

/**
 * One subscriber: its chat, the ordinal of the last item it has been sent, the `seq` of its next delta, the queue it
 * was last sent (as JSON; null before the first), and the text it was last sent of each message still streaming.
 */
interface Follower {
  readonly sessionId: string;
  last: number;
  seq: number;
  queue: string | null;
  readonly texts: Map<number, string>;
}

/**
 * What `follower` is sent of `items`: each text item it was sent while streaming, whose text only grew, as the text
 * added (its last one saying it stopped streaming); every other item whole. It keeps the text of those still
 * streaming, and forgets those that have stopped.
 */
function compact(follower: Follower, items: readonly ChatItem[]): { items: ChatItem[]; appends: TextAppend[] } {
  const whole: ChatItem[] = [];
  const appends: TextAppend[] = [];
  for (const item of items) {
    if (item.kind !== 'assistant_message' && item.kind !== 'reasoning') {
      whole.push(item);
      continue;
    }
    const sent = follower.texts.get(item.id);
    if (sent !== undefined && item.text.startsWith(sent)) {
      appends.push({ id: item.id, from: sent.length, append: item.text.slice(sent.length), at: item.at, streaming: item.streaming });
    } else {
      whole.push(item);
    }
    if (item.streaming) follower.texts.set(item.id, item.text);
    else follower.texts.delete(item.id);
  }
  return { items: whole, appends };
}

/** No item is numbered below this, so a subscriber past it is sent every item of the chat. */
const BEFORE_FIRST = -1;

/** `chunk` as `follower` is sent it: its streaming text as appends, with `queued` when that is to go too. */
function delta(follower: Follower, chunk: Chunk, queued: Queue | null): Chunk {
  const { items: whole, appends } = compact(follower, chunk.items ?? []);
  return { ...chunk, items: whole, ...(appends.length > 0 ? { appends } : {}), ...(queued === null ? {} : { queued }) };
}

export class ChatStreams {
  /** The followers of each chat, by chat and then subscription. */
  private readonly chats = new Map<string, Map<string, Follower>>();
  /** The chat each subscription follows. */
  private readonly chatOf = new Map<string, string>();
  private readonly stop: () => void;
  /** The items committed, turns changed and chats touched since the last flush, by id; null when no flush is due. */
  private pending: { readonly items: Set<number>; readonly turns: Set<number>; readonly sessions: Set<string> } | null = null;

  constructor(
    bus: { onChange(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void },
    private readonly reads: Pick<ChatReads, 'itemsSince' | 'tailItems' | 'revisedByChat' | 'queue'>,
    private readonly send: (delta: StreamDelta) => void,
  ) {
    // A turn's change is its items' too: whether they are still `streaming` is read from their turn. Every change to a
    // chat's queue touches the chat, so its followers are sent the queue again when it differs; a chat nobody follows is
    // not booked at all.
    this.stop = bus.onChange(({ table, entityId }) => {
      if (this.chats.size === 0) return;
      if (table === 'items' || table === 'turns') this.booked()[table].add(Number(entityId));
      else if (table === 'sessions' && this.chats.has(String(entityId))) this.booked().sessions.add(String(entityId));
    });
  }

  /** Whether this engine serves the stream `ref` names. */
  serves(ref: StreamRef): ref is ChatRef {
    return ref.name === 'chat';
  }

  /**
   * Follows chat `ref.sessionId` for `subId`. With `after`, every item past it is sent now, the last delta with
   * `more: false` even when there is none, so the subscriber knows it has caught up. Without, one delta brings the
   * chat's tail (`ref.tail` items, reaching back to where their exchange starts) and says whether older ones remain.
   */
  subscribe(subId: string, ref: ChatRef): void {
    this.unsubscribe(subId);
    const follower: Follower = { sessionId: ref.sessionId, last: ref.after ?? BEFORE_FIRST, seq: 0, queue: null, texts: new Map() };
    const followers = this.chats.get(ref.sessionId) ?? new Map<string, Follower>();
    followers.set(subId, follower);
    this.chats.set(ref.sessionId, followers);
    this.chatOf.set(subId, ref.sessionId);
    const queue = this.reads.queue(ref.sessionId);
    if (ref.after !== undefined) {
      this.catchUp(subId, follower, [], queue, true);
      return;
    }
    const tail = this.reads.tailItems(ref.sessionId, ref.tail);
    follower.last = tail.newestOrdinal ?? BEFORE_FIRST;
    follower.queue = JSON.stringify(queue);
    this.send({ type: 'stream.delta', subId, seq: follower.seq++, stream: { name: 'chat', chunk: delta(follower, tail, queue) } });
  }

  unsubscribe(subId: string): void {
    const sessionId = this.chatOf.get(subId);
    if (sessionId === undefined) return;
    this.chatOf.delete(subId);
    const followers = this.chats.get(sessionId);
    followers?.delete(subId);
    if (followers?.size === 0) this.chats.delete(sessionId);
  }

  close(): void {
    this.stop();
    this.chats.clear();
    this.chatOf.clear();
  }

  /** What the next flush sends: for the first of a run of commits, a flush is booked right after them. */
  private booked(): NonNullable<ChatStreams['pending']> {
    if (this.pending === null) {
      this.pending = { items: new Set(), turns: new Set(), sessions: new Set() };
      queueMicrotask(() => this.flush());
    }
    return this.pending;
  }

  /**
   * Finds the chats the commits touched in one read (none when only followed chats' own rows changed), and catches up
   * only the followers of those chats; a chat itself touched has its queue read once, for all its followers.
   */
  private flush(): void {
    const pending = this.pending;
    this.pending = null;
    if (pending === null || this.chats.size === 0) return;
    // Only a chat's own row changed (its queue, its state): no item can be revised, so nothing is read to find them.
    const revised = pending.items.size === 0 && pending.turns.size === 0
      ? new Map<string, number[]>()
      : this.reads.revisedByChat([...pending.items], [...pending.turns]);
    for (const sessionId of pending.sessions) if (!revised.has(sessionId)) revised.set(sessionId, []);
    for (const [sessionId, ids] of revised) {
      const followers = this.chats.get(sessionId);
      if (!followers) continue;
      const queue = pending.sessions.has(sessionId) ? this.reads.queue(sessionId) : null;
      for (const [subId, follower] of followers) this.catchUp(subId, follower, ids, queue, false);
    }
  }

  /**
   * Sends `follower` every item past its last and each of `revised` in its chat (text streaming in as appends), a page
   * per delta, the first carrying `queue` when it differs from the queue the follower was last sent; `always` sends one even when there is nothing new.
   * Each page drops the revised items it sent, so the next page asks only for the rest.
   */
  private catchUp(subId: string, follower: Follower, revised: readonly number[], queue: Queue | null, always: boolean): void {
    const json = queue === null ? follower.queue : JSON.stringify(queue);
    let queued = json === follower.queue ? null : queue;
    follower.queue = json;
    let pending = revised;
    for (;;) {
      const chunk = this.reads.itemsSince(follower.sessionId, follower.last, pending);
      const items = chunk.items ?? [];
      if (items.length === 0 && !always && queued === null) return;
      const sent = new Set(items.map((item) => item.id));
      pending = pending.filter((id) => !sent.has(id));
      follower.last = Math.max(follower.last, ...items.map((item) => item.ordinal));
      const sending = delta(follower, chunk, queued);
      queued = null;
      this.send({ type: 'stream.delta', subId, seq: follower.seq++, stream: { name: 'chat', chunk: sending } });
      if (!chunk.more) return;
    }
  }
}
