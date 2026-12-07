import { engineToServer, type EngineToServer, type RpcInput, type RpcName, type RpcOutput, type ServerToEngine, type StreamDelta, type ViewPatch, type ViewSub } from '@relay-v3/contract';
import { animationFrames, FrameBatcher, type FrameScheduler } from './raf-batcher';
import { RpcClient, RpcFailure, type RpcCallMessage } from './rpc';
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

/** One server subscription to a view, shared by every reader of the same ref. */
interface SharedView {
  readonly subId: string;
  readonly key: string;
  readonly name: ViewName;
  readers: number;
}

interface FollowedStream {
  readonly name: StreamRef['name'];
  readonly batcher: FrameBatcher<StreamChunk>;
  readonly onEnd: (message: string) => void;
}

/** One subscribed view as a screen sees it: waiting for its first patch, its latest value, or why it ended. */
export type ViewEntry = { readonly status: 'loading' } | { readonly status: 'ready'; readonly rev: number; readonly value: unknown } | { readonly status: 'error'; readonly message: string };

/** Every subscribed view's latest state, by subscription id (one per distinct view ref). */
export type ViewState = Readonly<Record<string, ViewEntry>>;

type ClientMessage = RpcCallMessage | Extract<ServerToEngine, { type: 'view.sub' | 'view.unsub' | 'stream.sub' | 'stream.unsub' }>;
type ToClient = Extract<EngineToServer, { type: 'rpc.answer' | 'rpc.error' | 'view.patch' | 'stream.delta' }>;

/** The connection under the socket: `/ws` in the browser, a fake in tests. */
export interface Wire {
  send(text: string): void;
}

export type OpenWire = (events: { message(text: string): void; closed(): void }) => Wire;

interface SocketOptions {
  readonly frames?: FrameScheduler;
  /** Told about a message from the server that breaks the contract; it is dropped. */
  readonly onProtocolError?: (problem: string) => void;
}

const LOST = 'The connection to Relay was lost';

/**
 * The one `/ws` client: typed RPC calls, scoped view subscriptions kept as normalized patch state in one store (by
 * subscription id, one subscription per distinct view ref however many read it), and scoped streams whose deltas reach their subscriber once a frame. Every message from the
 * server is checked against the contract before it touches any state.
 */
export class RelaySocket {
  readonly views = new Store<ViewState>({});
  private readonly rpc: RpcClient;
  private readonly wire: Wire;
  /** Each followed view by its ref's JSON, and the same by its subscription id. */
  private readonly viewsByRef = new Map<string, SharedView>();
  private readonly viewsById = new Map<string, SharedView>();
  private readonly streams = new Map<string, FollowedStream>();
  private readonly frames: FrameScheduler;
  private readonly onProtocolError: (problem: string) => void;
  private nextSubId = 1;
  /** Set once the connection is gone: nothing is sent on a dead wire, and what is asked of it fails at once. */
  private closed = false;

  constructor(open: OpenWire, options: SocketOptions = {}) {
    this.frames = options.frames ?? animationFrames;
    this.onProtocolError = options.onProtocolError ?? ((problem) => console.error(`relay /ws: ${problem}`));
    this.rpc = new RpcClient((message) => this.send(message));
    this.wire = open({ message: (text) => this.receive(text), closed: () => this.lost() });
  }

  call<N extends RpcName>(name: N, input: RpcInput<N>, projectId?: string): Promise<RpcOutput<N>> {
    if (this.closed) return Promise.reject(new RpcFailure('failed', LOST));
    return this.rpc.call(name, input, projectId);
  }

  /**
   * Reads a view; its state is `views.get()[subId]` until this reader calls `unsubscribeView(subId)`. Readers of the
   * same ref share one server subscription, so a later reader sees the current entry at once.
   */
  subscribeView(view: ViewRef): string {
    const key = JSON.stringify(view);
    const shared = this.viewsByRef.get(key);
    if (shared !== undefined) {
      shared.readers++;
      return shared.subId;
    }
    const subId = `v${this.nextSubId++}`;
    const added: SharedView = { subId, key, name: view.name, readers: 1 };
    this.viewsByRef.set(key, added);
    this.viewsById.set(subId, added);
    this.setView(subId, this.closed ? { status: 'error', message: LOST } : { status: 'loading' });
    if (!this.closed) this.send({ type: 'view.sub', subId, view });
    return subId;
  }

  /** One reader leaves; the subscription ends when the last one does. */
  unsubscribeView(subId: string): void {
    const shared = this.viewsById.get(subId);
    if (shared === undefined || --shared.readers > 0) return;
    this.viewsById.delete(subId);
    this.viewsByRef.delete(shared.key);
    if (!this.closed) this.send({ type: 'view.unsub', subId });
    this.views.update((views) => {
      const rest = { ...views };
      delete rest[subId];
      return rest;
    });
  }

  /** Follows a stream until it ends or the returned unsubscribe is called; on a closed connection it ends at once. */
  subscribeStream(stream: StreamRef, listener: StreamListener): () => void {
    if (this.closed) {
      listener.onEnd(LOST);
      return () => undefined;
    }
    const subId = `s${this.nextSubId++}`;
    this.streams.set(subId, { name: stream.name, batcher: new FrameBatcher((chunks) => listener.onChunks(chunks), this.frames), onEnd: (message) => listener.onEnd(message) });
    this.send({ type: 'stream.sub', subId, stream });
    return () => {
      const followed = this.streams.get(subId);
      if (followed === undefined) return;
      followed.batcher.cancel();
      this.streams.delete(subId);
      if (!this.closed) this.send({ type: 'stream.unsub', subId });
    };
  }

  private send(message: ClientMessage): void {
    this.wire.send(JSON.stringify(message));
  }

  private receive(text: string): void {
    let said: unknown;
    try {
      said = JSON.parse(text);
    } catch {
      return this.onProtocolError('a message that is not JSON');
    }
    if (isSubError(said)) return this.subscriptionEnded(said.subId, said.error.message);
    const checked = engineToServer.safeParse(said);
    if (!checked.ok) return this.refused(said, checked.issues.map((issue) => `${issue.path} ${issue.message}`).join('; '));
    if (!isToClient(checked.value)) return this.onProtocolError(`an engine-only ${checked.value.type} message`);
    this.dispatch(checked.value);
  }

  private dispatch(message: ToClient): void {
    if (message.type === 'view.patch') return this.patch(message);
    if (message.type === 'stream.delta') return this.delta(message);
    this.rpc.settle(message);
  }

  /**
   * A newer patch replaces the view's value; an older one, one for a view no longer followed or already ended, is
   * ignored, and one carrying another view than was subscribed breaks the contract.
   */
  private patch(message: ViewPatch): void {
    const shared = this.viewsById.get(message.subId);
    if (shared === undefined) return;
    if (shared.name !== message.view.name) return this.onProtocolError(`${message.subId} follows ${shared.name} but was patched as ${message.view.name}`);
    const entry = this.views.get()[message.subId];
    if (entry === undefined || entry.status === 'error' || (entry.status === 'ready' && entry.rev >= message.rev)) return;
    this.setView(message.subId, { status: 'ready', rev: message.rev, value: message.view.value });
  }

  /** A delta reaches its stream's subscriber; one carrying another stream than was subscribed breaks the contract. */
  private delta(message: StreamDelta): void {
    const followed = this.streams.get(message.subId);
    if (followed === undefined) return;
    if (followed.name !== message.stream.name) return this.onProtocolError(`${message.subId} follows ${followed.name} but was sent ${message.stream.name}`);
    followed.batcher.push({ seq: message.seq, stream: message.stream });
  }

  /** A malformed reply to a call fails that call, so its caller is never left waiting. */
  private refused(said: unknown, issues: string): void {
    const callId = isRecord(said) ? said['callId'] : undefined;
    if (typeof callId === 'number') this.rpc.fail(callId, new RpcFailure('invalid', `the answer broke the contract: ${issues}`));
    this.onProtocolError(issues);
  }

  private subscriptionEnded(subId: string, message: string): void {
    if (this.views.get()[subId] !== undefined) this.setView(subId, { status: 'error', message });
    const followed = this.streams.get(subId);
    this.streams.delete(subId);
    if (followed !== undefined) endStream(followed, message);
  }

  /** The connection is gone: every call fails, every view shows why (in one store update), every stream ends. */
  private lost(): void {
    this.closed = true;
    this.rpc.failAll(new RpcFailure('failed', LOST));
    const failed: ViewEntry = { status: 'error', message: LOST };
    this.views.update((views) => Object.fromEntries(Object.keys(views).map((subId) => [subId, failed])));
    const ended = [...this.streams.values()];
    this.streams.clear();
    for (const followed of ended) endStream(followed, LOST);
  }

  private setView(subId: string, entry: ViewEntry): void {
    this.views.update((views) => ({ ...views, [subId]: entry }));
  }
}

/** A stream the server or the connection ended: the deltas already received are delivered first, then the reason. */
function endStream(followed: FollowedStream, message: string): void {
  followed.batcher.flushNow();
  followed.onEnd(message);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;

/** `sub.error` is the server's own (a subscription it could not serve), so it is not in the engine's union. */
function isSubError(said: unknown): said is { subId: string; error: { message: string } } {
  if (!isRecord(said) || said['type'] !== 'sub.error' || typeof said['subId'] !== 'string') return false;
  const error = said['error'];
  return isRecord(error) && typeof error['message'] === 'string';
}

const CLIENT_BOUND = new Set<string>(['rpc.answer', 'rpc.error', 'view.patch', 'stream.delta']);
const isToClient = (message: EngineToServer): message is ToClient => CLIENT_BOUND.has(message.type);

/** The browser's `/ws` on the page's own host; what is sent while it connects is queued and sent on open. */
export function browserWire(url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`): OpenWire {
  return (events) => {
    const socket = new WebSocket(url);
    const queued: string[] = [];
    socket.addEventListener('open', () => queued.splice(0).forEach((text) => socket.send(text)));
    socket.addEventListener('message', (event) => events.message(String(event.data)));
    socket.addEventListener('close', () => {
      queued.length = 0;
      events.closed();
    });
    return {
      send: (text) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
        else if (socket.readyState === WebSocket.CONNECTING) queued.push(text);
      },
    };
  };
}
