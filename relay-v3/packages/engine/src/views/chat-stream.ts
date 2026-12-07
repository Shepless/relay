// The `chat` stream: a subscriber is sent the turns of one chat past the last it showed, first as catch-up (`more`
// while catch-up is still to come), then whenever a commit writes new message items. Commits are gathered into one
// read per subscription per turn of the event loop, however many arrived in it.
import type { ServerToEngine, StreamDelta } from '@relay-v3/contract';
import type { ChatReads } from './chat-reads';

type StreamRef = Extract<ServerToEngine, { type: 'stream.sub' }>['stream'];

/** One subscriber: its chat, the last turn it has been sent, and the `seq` of its next delta. */
interface Follower {
  readonly sessionId: string;
  last: number;
  seq: number;
}

/** No turn is numbered below this, so a subscriber past it is sent every turn of the chat. */
const BEFORE_FIRST = -1;

export class ChatStreams {
  private readonly followers = new Map<string, Follower>();
  private readonly stop: () => void;
  private scheduled = false;

  constructor(
    bus: { onChange(listener: (change: { readonly table: string }) => void): () => void },
    private readonly reads: Pick<ChatReads, 'turnsAfter'>,
    private readonly send: (delta: StreamDelta) => void,
  ) {
    this.stop = bus.onChange(({ table }) => {
      if (table === 'items' && this.followers.size > 0) this.schedule();
    });
  }

  /** Whether this engine serves the stream `ref` names. */
  serves(ref: StreamRef): ref is Extract<StreamRef, { name: 'chat' }> {
    return ref.name === 'chat';
  }

  /**
   * Follows chat `ref.sessionId` for `subId`: every turn past `ref.after` (without `after`, every turn of the chat) is
   * sent now, the last delta with `more: false` even when there is none, so the subscriber knows it has caught up.
   */
  subscribe(subId: string, ref: Extract<StreamRef, { name: 'chat' }>): void {
    const follower: Follower = { sessionId: ref.sessionId, last: ref.after ?? BEFORE_FIRST, seq: 0 };
    this.followers.set(subId, follower);
    this.catchUp(subId, follower, true);
  }

  unsubscribe(subId: string): void {
    this.followers.delete(subId);
  }

  close(): void {
    this.stop();
    this.followers.clear();
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      for (const [subId, follower] of this.followers) this.catchUp(subId, follower, false);
    });
  }

  /** Sends `follower` every turn past its last, a page per delta; `always` sends one even when there is nothing new. */
  private catchUp(subId: string, follower: Follower, always: boolean): void {
    for (;;) {
      const chunk = this.reads.turnsAfter(follower.sessionId, follower.last);
      if (chunk.turns.length === 0 && !always) return;
      follower.last = chunk.turns.at(-1)?.id ?? follower.last;
      this.send({ type: 'stream.delta', subId, seq: follower.seq++, stream: { name: 'chat', chunk } });
      if (!chunk.more) return;
    }
  }
}
