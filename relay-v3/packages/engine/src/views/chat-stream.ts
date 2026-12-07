// The `chat` stream: a subscriber is sent the items of one chat past the last it showed, first as catch-up (`more`
// while catch-up is still to come), then as soon as a commit writes or revises items: new ones, and revised ones again
// whole (text streaming in, a tool call finishing, a question answered, its turn ending). The commits of one synchronous
// run are read once, for the followers of the chats they touched, in the microtask right after them: no timer or poll.
import type { ServerToEngine, StreamDelta } from '@relay-v3/contract';
import type { ChatReads } from './chat-reads';

type StreamRef = Extract<ServerToEngine, { type: 'stream.sub' }>['stream'];

/** One subscriber: its chat, the ordinal of the last item it has been sent, and the `seq` of its next delta. */
interface Follower {
  readonly sessionId: string;
  last: number;
  seq: number;
}

/** No item is numbered below this, so a subscriber past it is sent every item of the chat. */
const BEFORE_FIRST = -1;

export class ChatStreams {
  /** The followers of each chat, by chat and then subscription. */
  private readonly chats = new Map<string, Map<string, Follower>>();
  /** The chat each subscription follows. */
  private readonly chatOf = new Map<string, string>();
  private readonly stop: () => void;
  /** The items committed and turns changed since the last flush, by id; null when no flush is due. */
  private pending: { readonly items: Set<number>; readonly turns: Set<number> } | null = null;

  constructor(
    bus: { onChange(listener: (change: { readonly table: string; readonly entityId: string | number }) => void): () => void },
    private readonly reads: Pick<ChatReads, 'itemsSince' | 'revisedByChat'>,
    private readonly send: (delta: StreamDelta) => void,
  ) {
    // A turn's change is its items' too: whether they are still `streaming` is read from their turn.
    this.stop = bus.onChange(({ table, entityId }) => {
      if ((table === 'items' || table === 'turns') && this.chats.size > 0) this.note(table, Number(entityId));
    });
  }

  /** Whether this engine serves the stream `ref` names. */
  serves(ref: StreamRef): ref is Extract<StreamRef, { name: 'chat' }> {
    return ref.name === 'chat';
  }

  /**
   * Follows chat `ref.sessionId` for `subId`: every item past `ref.after` (without `after`, every item of the chat) is
   * sent now, the last delta with `more: false` even when there is none, so the subscriber knows it has caught up.
   */
  subscribe(subId: string, ref: Extract<StreamRef, { name: 'chat' }>): void {
    this.unsubscribe(subId);
    const follower: Follower = { sessionId: ref.sessionId, last: ref.after ?? BEFORE_FIRST, seq: 0 };
    const followers = this.chats.get(ref.sessionId) ?? new Map<string, Follower>();
    followers.set(subId, follower);
    this.chats.set(ref.sessionId, followers);
    this.chatOf.set(subId, ref.sessionId);
    this.catchUp(subId, follower, [], true);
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

  /** Notes a committed item or turn and, for the first of a run of commits, books the flush right after them. */
  private note(table: 'items' | 'turns', id: number): void {
    if (this.pending === null) {
      this.pending = { items: new Set(), turns: new Set() };
      queueMicrotask(() => this.flush());
    }
    this.pending[table].add(id);
  }

  /** Finds the chats the commits touched in one read, and catches up only the followers of those chats. */
  private flush(): void {
    const pending = this.pending;
    this.pending = null;
    if (pending === null || this.chats.size === 0) return;
    const revised = this.reads.revisedByChat([...pending.items], [...pending.turns]);
    for (const [sessionId, ids] of revised) {
      for (const [subId, follower] of this.chats.get(sessionId) ?? []) this.catchUp(subId, follower, ids, false);
    }
  }

  /**
   * Sends `follower` every item past its last and each of `revised` in its chat, a page per delta; `always` sends one
   * even when there is nothing new. Each page drops the revised items it sent, so the next page asks only for the rest.
   */
  private catchUp(subId: string, follower: Follower, revised: readonly number[], always: boolean): void {
    let pending = revised;
    for (;;) {
      const chunk = this.reads.itemsSince(follower.sessionId, follower.last, pending);
      const items = chunk.items ?? [];
      if (items.length === 0 && !always) return;
      const sent = new Set(items.map((item) => item.id));
      pending = pending.filter((id) => !sent.has(id));
      follower.last = Math.max(follower.last, ...items.map((item) => item.ordinal));
      this.send({ type: 'stream.delta', subId, seq: follower.seq++, stream: { name: 'chat', chunk } });
      if (!chunk.more) return;
    }
  }
}
