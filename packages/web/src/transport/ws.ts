import { SchemaError, serverToClient, type clientPing, type clientWatching, type RpcInput, type RpcName, type RpcOutput, type ServerLifecycle, type ServerToClient, type SessionId, type ServerToEngine, type StreamDelta, type ViewPatch, type ViewSub } from '@relay-v3/contract';
import { mayChange, opensExchange } from './chat-resume';
import { animationFrames, FrameBatcher, type FrameScheduler } from './raf-batcher';
import { messageOf } from './error';
import { problemOf, RpcClient, RpcFailure, type RpcCallMessage } from './rpc';
import { Store } from './store';

export type ViewRef = ViewSub['view'];
export type ViewName = ViewRef['name'];
export type ViewValue<N extends ViewName> = Extract<ViewPatch['view'], { name: N }>['value'];
export type StreamRef = Extract<ServerToEngine, { type: 'stream.sub' }>['stream'];
/** One delta of a stream with its `seq`, so a subscriber can see a gap or resume with `after`. */
export type StreamChunk = Pick<StreamDelta, 'seq' | 'stream'>;

/** A stream's subscriber: its deltas, once a frame and in order, then why it ended (by the server or the connection). */
export interface StreamListener {
  onChunks(chunks: readonly StreamChunk[]): void;
  onEnd(message: string): void;
}

/** One server subscription to a view, shared by every reader of the same ref; kept until its last reader leaves and, if live, a linger after. */
interface SharedView {
  readonly subId: string;
  readonly view: ViewRef;
  readonly key: string;
  readers: number;
  /** Subscribed again and not yet patched: the new subscription's revisions start over, so its first patch is taken whatever its `rev`. */
  awaitingFresh: boolean;
}

interface FollowedStream {
  /** What is sent to (re)subscribe: a resumable stream's `after` moves past each delta delivered. */
  ref: StreamRef;
  readonly batcher: FrameBatcher<StreamChunk>;
  readonly onEnd: (message: string) => void;
  /** A chat's items seen so far: how far it reached, and the ordinals of those that may still change. */
  readonly seen: ChatSeen;
}

interface ChatSeen {
  furthest: number;
  /** The latest owner's message: a retry or edit of its turn revises the turn's items. */
  asked: number | null;
  /** Each item that may still change (`mayChange`), by `id`: its ordinal (text appends name the item only by `id`). */
  readonly changing: Map<number, number>;
}

/** One subscribed view as a screen sees it: waiting for its first patch, its latest value, or why it ended. */
export type ViewEntry = { readonly status: 'loading' } | { readonly status: 'ready'; readonly rev: number; readonly value: unknown } | { readonly status: 'error'; readonly message: string; readonly failure: RpcFailure };

/** Every subscribed view's latest state, by subscription id (one per distinct view ref). */
export type ViewState = Readonly<Record<string, ViewEntry>>;

/** `waiting`: the connection was lost and the next attempt is booked; `closed`: closed on purpose, never reopened. */
type ConnectionStatus = 'connecting' | 'open' | 'waiting' | 'closed';

type Watching = ReturnType<typeof clientWatching.parse>;
type Ping = ReturnType<typeof clientPing.parse>;
type ClientMessage = RpcCallMessage | Watching | Ping | Extract<ServerToEngine, { type: 'view.sub' | 'view.unsub' | 'stream.sub' | 'stream.unsub' }>;

/** The connection under the socket: `/ws` in the browser, a fake in tests. */
export interface Wire {
  send(text: string): void;
  close(): void;
}

export type OpenWire = (events: { opened(): void; message(text: string): void; closed(code?: number): void }) => Wire;

/** Books `callback` after `ms`; returns its cancel. */
type Timer = (callback: () => void, ms: number) => () => void;

interface SocketOptions {
  readonly frames?: FrameScheduler;
  readonly timer?: Timer;
  /** The wall clock (it keeps running while a device sleeps) a stalled handshake is aged by; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Told about a message from the server that breaks the contract; it is dropped. */
  readonly onProtocolError?: (problem: string) => void;
  /** Whether each frame from Relay's own server is checked in full (the default) or by its type alone. */
  readonly checkInFull?: boolean;
}

const NOT_WATCHING: Watching = { type: 'client.watching', projectId: null, sessionId: null };
/** The WebSocket close code the server uses when it rotates the access token (or leaves network mode) under a remote browser. */
const SIGNED_OUT_CLOSE = 4401;
const LOST = 'The connection to Relay was lost';
const disconnected = () => new RpcFailure('failed', LOST, { reason: 'relay_unreachable', detail: LOST });
const FAILED: ViewEntry = { status: 'error', message: LOST, failure: disconnected() };
/** Failed reconnect attempts after which a view never read is told the connection was lost; before that it keeps loading. */
const OUTAGE_ATTEMPTS = 2;
/** A handshake that has not opened by now is given up and tried afresh (a half-open mobile network never says it failed). */
const CONNECT_TIMEOUT_MS = 8_000;
/** The wait before the nth reconnect attempt in a row: quadrupling from 100 ms, never over ten; an opened connection starts it again. */
const retryWait = (attempt: number): number => Math.min(100 * 4 ** attempt, 10_000);
/** How long a wake waits for the server to answer before an open connection is taken for dead. */
const WAKE_REPLY_MS = 2_500;
/** A visible tab that has heard nothing for this long asks the server whether the connection is alive… */
const QUIET_MS = 35_000;
/** …and waits this long for the answer. */
const PROBE_REPLY_MS = 5_000;
/** A handshake older than this when the tab wakes is taken for stalled and tried afresh. */
const STALLED_CONNECT_MS = 3_000;
/** Streams that can pick up past what was shown (`after`); any other ends with the connection, for its subscriber to restart. */
const RESUMABLE = new Set<StreamRef['name']>(['chat', 'pipeline']);

/** A floating notification shown in the desktop `ToastRegion`, received over `/ws` (`server.toast`) or pushed locally. */
export interface ToastItem {
  readonly id: string;
  readonly tone: 'info' | 'success' | 'warning' | 'error';
  readonly title: string;
  readonly body: string;
  readonly url?: string;
  /** A button on a local toast, such as Undo; such a toast shows on phones too. */
  readonly action?: { readonly label: string; readonly run: () => void };
  readonly at: number;
}

/** At most this many toasts are kept and shown at once; newer arrivals evict the oldest. */
const TOAST_MAX = 4;

/** `toasts`, one over the bound at most, without the oldest: one with an action goes last, as nothing else offers it. */
function withinBound(toasts: readonly ToastItem[]): readonly ToastItem[] {
  if (toasts.length <= TOAST_MAX) return toasts;
  const oldest = toasts.find((toast) => toast.action === undefined) ?? toasts[0];
  return toasts.filter((toast) => toast !== oldest);
}

/** How long a live view outlives its last reader, so a screen returned to within it shows live data at once. */
const LINGER_MS = 5 * 60_000;
/** At most this many views linger (one screen holds about 14, so a few projects fit); the oldest is released as soon as one more would. */
const LINGER_MAX = 64;
/**
 * Views that never linger: `source` holds a repo watcher in the engine per subscription, and only a new subscription
 * re-reads a snapshot that failed, which is how its screen retries. `server` makes the host poll every 5 s while
 * subscribed, so it ends with its last reader.
 */
const UNLINGERED = new Set<ViewName>(['source', 'server']);

const browserTimer: Timer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

/**
 * The one `/ws` client: typed RPC calls, scoped view subscriptions kept as normalized patch state in one store (by
 * subscription id, one subscription per distinct view ref however many read it), and scoped streams whose deltas
 * reach their subscriber once a frame. Every message from the server is checked against the contract before it
 * touches any state. A lost connection is reopened with bounded backoff, and every view and resumable stream still
 * followed is subscribed again on it, under the same id, until `close()`. A view already read keeps its value across
 * that gap until the new subscription's first patch replaces it; one never read keeps loading, and shows why only once
 * the outage is sustained (`OUTAGE_ATTEMPTS`) or the socket is closed for good.
 */
export class RelaySocket {
  readonly views = new Store<ViewState>({});
  readonly connection = new Store<ConnectionStatus>('connecting');
  /** The server's word that it is updating or restarting; kept across a dropped wire, which is how an update ends. */
  readonly lifecycle = new Store<ServerLifecycle | null>(null);
  /** The server closed `/ws` with `SIGNED_OUT_CLOSE` (access token rotated): the socket is closed for good and the page must reload into the unlock gate. */
  readonly signedOut = new Store<boolean>(false);
  /** Gated server notifications (`server.toast`) and local toasts, bounded to the newest `TOAST_MAX`. */
  readonly toasts = new Store<readonly ToastItem[]>([]);
  private readonly rpc: RpcClient;
  /** Each followed view by its ref's JSON, and the same by its subscription id. */
  private readonly viewsByRef = new Map<string, SharedView>();
  private readonly viewsById = new Map<string, SharedView>();
  /** Views with no reader still subscribed until their timer fires, by ref key; the oldest first. */
  private readonly lingering = new Map<string, { readonly shared: SharedView; readonly cancel: () => void }>();
  private readonly streams = new Map<string, FollowedStream>();
  private readonly frames: FrameScheduler;
  private readonly timer: Timer;
  private readonly onProtocolError: (problem: string) => void;
  private readonly checkInFull: boolean;
  private nextSubId = 1;
  private nextToastId = 1;
  /** The live connection; none while waiting to reconnect or once closed, so nothing is sent on a dead wire. */
  private wire: Wire | undefined;
  /** Counts connections, so the events of one already replaced are ignored. */
  private generation = 0;
  private attempts = 0;
  private cancelRetry: (() => void) | undefined;
  private cancelConnectTimeout: (() => void) | undefined;
  private readonly now: () => number;
  private connectingSince = 0;
  private visible = true;
  /** The one liveness timer: either waiting out a quiet spell, or waiting for the answer to a ping. */
  private cancelLiveness: (() => void) | undefined;
  private awaitingReply = false;
  /** The chat this tab is watching, told to each connection: a new one starts from watching nothing. */
  private watching: Watching = NOT_WATCHING;

  constructor(
    private readonly open: OpenWire,
    options: SocketOptions = {},
  ) {
    this.frames = options.frames ?? animationFrames;
    this.timer = options.timer ?? browserTimer;
    this.now = options.now ?? Date.now;
    this.onProtocolError = options.onProtocolError ?? ((problem) => console.error(`relay /ws: ${problem}`));
    this.checkInFull = options.checkInFull ?? true;
    this.rpc = new RpcClient((message) => this.send(message));
    this.connect();
  }

  call<N extends RpcName>(name: N, input: RpcInput<N>, projectId?: string): Promise<RpcOutput<N>> {
    if (this.wire === undefined) return Promise.reject(disconnected());
    return this.rpc.call(name, input, projectId);
  }

  /**
   * Reads a view; its state is `views.get()[subId]` until this reader calls `unsubscribeView(subId)`. Readers of the
   * same ref share one server subscription, so a later reader sees the current entry at once, also one that is
   * lingering after its last reader left.
   */
  subscribeView(view: ViewRef): string {
    const key = JSON.stringify(view);
    const shared = this.viewsByRef.get(key);
    if (shared !== undefined) {
      if (shared.readers++ === 0) this.stopLingering(shared);
      return shared.subId;
    }
    const added: SharedView = { subId: `v${this.nextSubId++}`, view, key, readers: 1, awaitingFresh: false };
    this.viewsByRef.set(key, added);
    this.viewsById.set(added.subId, added);
    if (this.wire === undefined) this.setView(added.subId, this.connection.get() === 'closed' || this.attempts >= OUTAGE_ATTEMPTS ? FAILED : { status: 'loading' });
    else this.resubscribeView(added);
    return added.subId;
  }

  /** Request a new snapshot on the shared subscription, keeping the last value visible to all readers. */
  refreshView(view: ViewRef): void {
    const shared = this.viewsByRef.get(JSON.stringify(view));
    if (!shared || !this.wire) return;
    const entry = this.views.get()[shared.subId];
    if (entry?.status === 'error' || !shared.awaitingFresh) this.resubscribeView(shared);
  }

  /** Subscribes again to a view the server ended (`sub.error`); its next patch starts it afresh. */
  retryView(subId: string): void {
    const shared = this.viewsById.get(subId);
    if (shared !== undefined && this.wire !== undefined && this.views.get()[subId]?.status === 'error') this.resubscribeView(shared);
  }

  /**
   * One reader leaves. When the last one does, a live view lingers `LINGER_MS` (up to `LINGER_MAX` views) before its
   * subscription ends, so a reader returning meanwhile attaches to it with no wire traffic; a view that ended or
   * cannot linger ends now, so a returning reader subscribes afresh.
   */
  unsubscribeView(subId: string): void {
    const shared = this.viewsById.get(subId);
    if (shared === undefined || --shared.readers > 0) return;
    const status = this.views.get()[subId]?.status;
    if (shared.view.name === 'inbox' && shared.view.after) return this.release(shared);
    if (this.wire === undefined || UNLINGERED.has(shared.view.name) || (status !== 'ready' && status !== 'loading')) return this.release(shared);
    this.lingering.set(shared.key, { shared, cancel: this.timer(() => this.release(shared), LINGER_MS) });
    const oldest = this.lingering.values().next().value;
    if (this.lingering.size > LINGER_MAX && oldest !== undefined) this.release(oldest.shared);
  }

  /** Ends a view's subscription and forgets its state. */
  private release(shared: SharedView): void {
    this.stopLingering(shared);
    this.viewsById.delete(shared.subId);
    this.viewsByRef.delete(shared.key);
    if (this.wire !== undefined) this.send({ type: 'view.unsub', subId: shared.subId });
    this.views.update((views) => {
      const rest = { ...views };
      delete rest[shared.subId];
      return rest;
    });
  }

  private stopLingering(shared: SharedView): void {
    this.lingering.get(shared.key)?.cancel();
    this.lingering.delete(shared.key);
  }

  /** Forgets every lingering view without a word to the server (the connection is gone) and returns their ids. */
  private forgetLingering(): ReadonlySet<string> {
    const forgotten = new Set<string>();
    for (const { shared, cancel } of this.lingering.values()) {
      cancel();
      this.viewsById.delete(shared.subId);
      this.viewsByRef.delete(shared.key);
      forgotten.add(shared.subId);
    }
    this.lingering.clear();
    return forgotten;
  }

  /**
   * Follows a stream until it ends or the returned unsubscribe is called; once closed it ends at once. While waiting to
   * reconnect, it is subscribed when the connection is back.
   */
  subscribeStream(stream: StreamRef, listener: StreamListener): () => void {
    if (this.connection.get() === 'closed') {
      listener.onEnd(LOST);
      return () => undefined;
    }
    const subId = `s${this.nextSubId++}`;
    const followed: FollowedStream = {
      ref: stream,
      batcher: new FrameBatcher((chunks) => listener.onChunks(chunks), this.frames),
      onEnd: (message) => listener.onEnd(message),
      seen: { furthest: stream.name === 'chat' ? (stream.after ?? -1) : -1, asked: null, changing: new Map() },
    };
    this.streams.set(subId, followed);
    if (this.wire !== undefined) this.send({ type: 'stream.sub', subId, stream });
    return () => {
      if (this.streams.get(subId) !== followed) return;
      followed.batcher.cancel();
      this.streams.delete(subId);
      if (this.wire !== undefined) this.send({ type: 'stream.unsub', subId });
    };
  }

  /** Shows a toast (deduplicated by `id`, keeping at most `TOAST_MAX` newest entries) and answers its id. */
  pushToast(toast: Omit<ToastItem, 'id' | 'at'> & { readonly id?: string; readonly at?: number }): string {
    const id = toast.id ?? `local-${this.nextToastId++}`;
    const entry: ToastItem = {
      id,
      tone: toast.tone,
      title: toast.title,
      body: toast.body,
      ...(toast.url === undefined ? {} : { url: toast.url }),
      ...(toast.action === undefined ? {} : { action: toast.action }),
      at: toast.at ?? Date.now(),
    };
    this.toasts.update((current) => {
      if (current.some((each) => each.id === id)) return current;
      return withinBound([...current, entry]);
    });
    return id;
  }

  /** Removes a toast by id; does nothing when it is no longer shown. */
  dismissToast(id: string): void {
    this.toasts.update((current) => {
      if (!current.some((each) => each.id === id)) return current;
      return current.filter((each) => each.id !== id);
    });
  }

  /** Tells the server which chat this visible tab is viewing (`null` on another screen or when hidden), now and after each reconnect. */
  setWatching(projectId: string | null, sessionId: SessionId | null): void {
    const next: Watching = projectId === null || sessionId === null ? NOT_WATCHING : { type: 'client.watching', projectId, sessionId };
    if (this.watching.projectId === next.projectId && this.watching.sessionId === next.sessionId) return;
    this.watching = next;
    if (this.wire !== undefined) this.send(this.watching);
  }

  /**
   * The tab may have slept (unlocked, focused, back online): the backoff starts again, it reconnects at once when waiting
   * after a drop or when a handshake has stalled, and pings an open connection, which may be half-open, dropping it
   * unless the server answers soon.
   */
  wake(): void {
    this.attempts = 0; // delays built up while the device slept say nothing about the network it woke to
    const status = this.connection.get();
    if (status === 'open') this.probe(WAKE_REPLY_MS);
    else if (status === 'waiting') this.reconnect();
    else if (status === 'connecting' && this.now() - this.connectingSince > STALLED_CONNECT_MS) this.drop();
  }

  /** A hidden tab stops probing (its timers are throttled or frozen); a visible one wakes. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.wake();
    else this.stopLiveness();
  }

  private reconnect(): void {
    this.cancelRetry?.();
    this.cancelRetry = undefined;
    this.connect();
  }

  /** Gives up on a dead or stalled wire without waiting for its close event, and opens the next one at once. */
  private drop(): void {
    const wire = this.wire;
    this.lost();
    wire?.close();
    if (this.connection.get() === 'waiting') this.reconnect();
  }

  private probe(replyMs: number): void {
    this.stopLiveness();
    this.awaitingReply = true;
    this.cancelLiveness = this.timer(() => this.drop(), replyMs);
    this.send({ type: 'client.ping' });
  }

  /** The server was heard from, so any ping is answered: the quiet spell starts again (only while visible). */
  private heard(): void {
    if (this.connection.get() !== 'open' || (!this.visible && !this.awaitingReply)) return;
    this.stopLiveness();
    if (this.visible) this.cancelLiveness = this.timer(() => this.probe(PROBE_REPLY_MS), QUIET_MS);
  }

  private stopLiveness(): void {
    this.cancelLiveness?.();
    this.cancelLiveness = undefined;
    this.awaitingReply = false;
  }

  /** Closes the connection for good: no reconnect; every call fails, every view shows why, every stream ends. */
  close(): void {
    if (this.connection.get() === 'closed') return;
    this.cancelRetry?.();
    this.cancelRetry = undefined;
    this.stopLiveness();
    this.stopConnectTimeout();
    const wire = this.wire;
    this.generation++;
    this.wire = undefined;
    this.connection.update(() => 'closed');
    this.endAll(() => FAILED, () => true);
    wire?.close();
  }

  /** Opens a connection and subscribes on it every view and stream still followed (the wire queues them until open). */
  private connect(): void {
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    this.connectingSince = this.now();
    this.connection.update(() => 'connecting');
    if (!current()) return; // a `connection` listener closed the socket
    this.stopConnectTimeout();
    this.cancelConnectTimeout = this.timer(() => this.drop(), CONNECT_TIMEOUT_MS);
    const wire = this.open({
      opened: () => {
        if (current()) this.opened();
      },
      message: (text) => {
        if (current()) this.receive(text);
      },
      closed: (code) => {
        if (current()) this.lost(code);
      },
    });
    if (!current()) {
      wire.close(); // closed (on purpose or by the wire) while it opened
      return;
    }
    this.wire = wire;
    this.resubscribeAll();
  }

  private stopConnectTimeout(): void {
    this.cancelConnectTimeout?.();
    this.cancelConnectTimeout = undefined;
  }

  /** Subscribes every followed view and stream on the new wire; a view without a value waits for its first patch again (in one store update), one with a value keeps showing it. */
  private resubscribeAll(): void {
    const generation = this.generation;
    for (const shared of this.viewsById.values()) shared.awaitingFresh = true;
    const views = this.views.get();
    const unread = [...this.viewsById.keys()].filter((subId) => views[subId]?.status !== 'ready');
    if (unread.length > 0) {
      const loading: ViewEntry = { status: 'loading' };
      this.views.update((current) => ({ ...current, ...Object.fromEntries(unread.map((subId) => [subId, loading])) }));
    }
    if (generation !== this.generation) return; // a `views` listener closed the socket
    for (const shared of this.viewsById.values()) this.send({ type: 'view.sub', subId: shared.subId, view: shared.view });
    for (const [subId, followed] of this.streams) this.send({ type: 'stream.sub', subId, stream: followed.ref });
    if (this.watching.projectId !== null) this.send(this.watching);
  }

  private opened(): void {
    this.stopConnectTimeout();
    this.attempts = 0;
    this.connection.update(() => 'open');
    this.heard();
  }

  /** The connection dropped: calls fail and what cannot resume ends now, views read keep their values, and the next attempt is booked after a bounded wait. */
  private lost(code?: number): void {
    if (code === SIGNED_OUT_CLOSE) {
      // Reconnecting would only be refused again; the page reloads into the Token Unlock gate instead.
      this.signedOut.update(() => true);
      this.close();
      return;
    }
    this.stopLiveness();
    this.stopConnectTimeout();
    this.wire = undefined;
    const generation = ++this.generation;
    this.connection.update(() => 'waiting');
    if (generation !== this.generation) return; // a `connection` listener closed the socket, which ended everything
    const outage = this.attempts >= OUTAGE_ATTEMPTS;
    this.endAll(
      (entry) => (outage && entry.status === 'loading' ? FAILED : entry),
      (followed) => !RESUMABLE.has(followed.ref.name),
    );
    if (generation !== this.generation) return; // a view or stream listener closed the socket: nothing is booked
    this.cancelRetry = this.timer(() => {
      this.cancelRetry = undefined;
      this.connect();
    }, retryWait(this.attempts++));
  }

  /** Every call fails, lingering views are forgotten and every other view becomes what `next` makes of it (in one store update); the streams `ending` picks end. */
  private endAll(next: (entry: ViewEntry) => ViewEntry, ending: (followed: FollowedStream) => boolean): void {
    this.rpc.failAll(disconnected());
    const forgotten = this.forgetLingering();
    this.views.update((views) => Object.fromEntries(Object.entries(views).filter(([subId]) => !forgotten.has(subId)).map(([subId, entry]) => [subId, next(entry)])));
    for (const [subId, followed] of [...this.streams]) {
      if (!ending(followed)) continue;
      this.streams.delete(subId);
      endStream(followed, LOST);
    }
  }

  /** Starts a view's subscription again: its old revisions mean nothing to the new one, so it waits for a first patch. */
  private resubscribeView(shared: SharedView): void {
    shared.awaitingFresh = true;
    if (this.views.get()[shared.subId]?.status !== 'ready') this.setView(shared.subId, { status: 'loading' });
    this.send({ type: 'view.sub', subId: shared.subId, view: shared.view });
  }

  private send(message: ClientMessage): void {
    this.wire?.send(JSON.stringify(message));
  }

  private receive(text: string): void {
    this.heard();
    let said: unknown;
    try {
      said = JSON.parse(text);
    } catch {
      return this.onProtocolError('a message that is not JSON');
    }
    let message: ServerToClient;
    try {
      message = serverToClient.parseTrusted(said, this.checkInFull);
    } catch (error) {
      if (!(error instanceof SchemaError)) throw error;
      return this.refused(said, error.issues.map((issue) => `${issue.path} ${issue.message}`).join('; '));
    }
    this.dispatch(message);
  }

  private dispatch(message: ServerToClient): void {
    if (message.type === 'server.pong') return; // hearing it was the point (`heard`)
    if (message.type === 'view.patch') return this.patch(message);
    if (message.type === 'stream.delta') return this.delta(message);
    if (message.type === 'sub.error') return this.subscriptionEnded(message.subId, new RpcFailure(message.error.code, message.error.message, problemOf(message.error)));
    if (message.type === 'server.lifecycle') return this.lifecycle.update(() => message);
    if (message.type === 'server.toast') {
      this.pushToast({
        id: message.id,
        tone: message.tone,
        title: message.title,
        body: message.body,
        ...(message.url === undefined ? {} : { url: message.url }),
        at: message.at,
      });
      return;
    }
    this.rpc.settle(message);
  }

  /**
   * A newer patch, or a new subscription's first, replaces the view's value; an older one, one for a view no longer
   * followed or already ended, is ignored, and one carrying another view than was subscribed breaks the contract.
   */
  private patch(message: ViewPatch): void {
    const shared = this.viewsById.get(message.subId);
    if (shared === undefined) return;
    if (shared.view.name !== message.view.name) return this.onProtocolError(`${message.subId} follows ${shared.view.name} but was patched as ${message.view.name}`);
    const entry = this.views.get()[message.subId];
    if (entry === undefined || entry.status === 'error' || (!shared.awaitingFresh && entry.status === 'ready' && entry.rev >= message.rev)) return;
    shared.awaitingFresh = false;
    this.setView(message.subId, { status: 'ready', rev: message.rev, value: message.view.value });
  }

  /** A delta reaches its stream's subscriber; one carrying another stream than was subscribed breaks the contract. */
  private delta(message: StreamDelta): void {
    const followed = this.streams.get(message.subId);
    if (followed === undefined) return;
    if (followed.ref.name !== message.stream.name) return this.onProtocolError(`${message.subId} follows ${followed.ref.name} but was sent ${message.stream.name}`);
    followed.ref = resumedPast(followed.ref, message.stream, followed.seen);
    followed.batcher.push({ seq: message.seq, stream: message.stream });
  }

  /** A malformed reply to a call fails that call, so its caller is never left waiting. */
  private refused(said: unknown, issues: string): void {
    const callId = isRecord(said) ? said['callId'] : undefined;
    if (typeof callId === 'number') this.rpc.fail(callId, new RpcFailure('invalid', `the answer broke the contract: ${issues}`));
    this.onProtocolError(issues);
  }

  /** The server ended a subscription: a view keeps its readers and shows why until retried or reconnected (a lingering one has none and is released); a stream ends. */
  private subscriptionEnded(subId: string, failure: RpcFailure): void {
    const message = messageOf(failure);
    const shared = this.viewsById.get(subId);
    if (shared !== undefined && this.lingering.has(shared.key)) this.release(shared);
    else if (this.views.get()[subId] !== undefined) this.setView(subId, { status: 'error', message, failure });
    const followed = this.streams.get(subId);
    this.streams.delete(subId);
    if (followed !== undefined) endStream(followed, message);
  }

  private setView(subId: string, entry: ViewEntry): void {
    this.views.update((views) => ({ ...views, [subId]: entry }));
  }
}

/**
 * A resumable stream's ref moved past what a delta carried: a chat's furthest item (by ordinal: a revised item resent
 * whole may come after newer ones), or the last pipeline event. A chat resumes just before its earliest item that may
 * still change (`mayChange`) and its latest owner's message (a retry or edit revises that turn), since the server
 * resends only items past `after`: one that changed while the connection was down comes again whole and replaces the
 * one shown. An item is settled when it comes whole as such, or a text item's last append says it stopped being written.
 */
function resumedPast(ref: StreamRef, delta: StreamDelta['stream'], seen: ChatSeen): StreamRef {
  if (ref.name === 'chat' && delta.name === 'chat') return chatResumedPast(ref, delta.chunk, seen);
  if (ref.name === 'pipeline' && delta.name === 'pipeline') {
    const last = delta.chunk.events.at(-1);
    return last === undefined ? ref : { ...ref, after: last.at };
  }
  return ref;
}

type ChatRef = Extract<StreamRef, { name: 'chat' }>;
type ChatChunk = Extract<StreamDelta['stream'], { name: 'chat' }>['chunk'];
type ChatItem = NonNullable<ChatChunk['items']>[number];

function chatResumedPast(ref: ChatRef, { items = [], appends = [] }: ChatChunk, seen: ChatSeen): ChatRef {
  if (items.length === 0 && appends.length === 0) return ref;
  for (const item of items) see(seen, item);
  for (const append of appends) if (!append.streaming) seen.changing.delete(append.id);
  const after = Math.min(seen.furthest, (seen.asked ?? Infinity) - 1, ...[...seen.changing.values()].map((ordinal) => ordinal - 1));
  if (after >= 0) return { ...ref, after };
  // before the chat's very first item no `after` can be said (an ordinal is never negative): the chat's own tail is resent
  const { name, projectId, sessionId, tail } = ref;
  return tail === undefined ? { name, projectId, sessionId } : { name, projectId, sessionId, tail };
}

function see(seen: ChatSeen, item: ChatItem): void {
  seen.furthest = Math.max(seen.furthest, item.ordinal);
  if (opensExchange(item)) seen.asked = Math.max(seen.asked ?? item.ordinal, item.ordinal);
  if (mayChange(item)) seen.changing.set(item.id, item.ordinal);
  else seen.changing.delete(item.id);
}

/** A stream the server or the connection ended: the deltas already received are delivered first, then the reason. */
function endStream(followed: FollowedStream, message: string): void {
  followed.batcher.flushNow();
  followed.onEnd(message);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

/** How long a closing socket has to report its own close (and code) before a send to it reports it closed. */
const CLOSE_EVENT_GRACE_MS = 1_000;

/**
 * The browser's `/ws` on the page's own host; what is sent while it connects is queued and sent on open. A send to a
 * socket already closing reports it closed if its close event does not, rather than dropping frames in silence.
 */
export function browserWire(url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`): OpenWire {
  return (events) => {
    const socket = new WebSocket(url);
    const queued: string[] = [];
    let reap: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const closed = (code?: number) => {
      if (done) return;
      done = true;
      clearTimeout(reap);
      queued.length = 0;
      events.closed(code);
    };
    socket.addEventListener('open', () => {
      queued.splice(0).forEach((text) => socket.send(text));
      events.opened();
    });
    socket.addEventListener('message', (event) => events.message(String(event.data)));
    socket.addEventListener('close', (event) => closed(event.code));
    return {
      send: (text) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
        else if (socket.readyState === WebSocket.CONNECTING) queued.push(text);
        else if (!done) reap ??= setTimeout(closed, CLOSE_EVENT_GRACE_MS);
      },
      close: () => socket.close(),
    };
  };
}
