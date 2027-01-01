import { SchemaError, type ProblemPayload, type EngineToServer, type RpcHandlerMap, type RpcInput, type RpcOutput, type ServerLifecycle, type ServerToast, type ServerToClient, type ServerToEngine, type StreamDelta, type ViewPatch } from '@relay-v3/contract';
import { CodedError, ProjectScope, replyErrorOf, type ProjectServices } from './project-served';
import { parseClient, safeJson, WatchPresence, type ClientMessage } from './client';
import type { Peer } from './socket';
import type { PolledViewName, PolledViewService } from './server-view';
import { readLiveJobs, readOverruled, type ActiveJob, type Overruled } from './fleet-work';
import { isSystemView, type SystemViewName } from './system-views';

type RpcCall = Extract<ClientMessage, { type: 'rpc.call' }>['call'];
type RpcError = Extract<EngineToServer, { type: 'rpc.error' }>['error'];
/** What a call is told when its answer does not fit one socket message. */
const ANSWER_TOO_LARGE: RpcError = { code: 'failed', message: 'The answer is too large to send to this page. Ask for less at a time.' };
/** What the engine answers that belongs to a socket. */
type EngineReply = Extract<EngineToServer, { type: 'rpc.answer' | 'rpc.error' | 'view.patch' | 'stream.delta' }>;

interface MultiplexerOptions {
  /** The procedures the server answers itself (the `global.*` control plane). */
  readonly global: Partial<RpcHandlerMap>;
  /** The supervisor: a project is held (its engine awake) while a call or subscription needs it. */
  readonly engines: { hold(projectId: string): Promise<() => void>; send(projectId: string, message: ServerToEngine): boolean };
  /** Reads a server-served view's whole value. */
  readonly readView: (name: SystemViewName) => ViewPatch['view'];
  /** What the server serves itself for a project (what it owns, such as its preview): its engine is never woken for it. */
  readonly project: ProjectServices;
  /** The host's timer-polled views (`server`, `host`), each read only while a tab follows it; one not given is not served. */
  readonly polled?: { readonly [N in PolledViewName]?: Pick<PolledViewService<N>, 'follow'> };
  /** The clock `server.lifecycle` replays are aged by; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** How long a tab that connects after `server.lifecycle` was announced is still told of it (it may have reloaded mid-update). */
const LIFECYCLE_REPLAY_MS = 45_000;
/** How long an engine has to answer a call the server made itself; no socket closing would ever drop it. */
const ENGINE_CALL_TIMEOUT_MS = 60_000;

interface Connection {
  readonly id: number;
  readonly peer: Peer;
  /** The cookie session that let the socket in; undefined for any other sign-in. */
  readonly sessionId: string | undefined;
  /** Its subscriptions by the client's own `subId`. */
  readonly subs: Map<string, Subscription>;
  /** Its calls an engine has not answered yet, by engine call id. */
  readonly calls: Set<number>;
  open: boolean;
}

type Subscription =
  | { readonly kind: 'system'; readonly view: SystemViewName; readonly route: Route }
  | { readonly kind: 'view' | 'stream'; readonly projectId: string; readonly engineSubId: string; release?: () => void }
  | { readonly kind: 'served'; stop: () => void };

/** Where a message for one subscription goes: the socket and the client's id for it. */
interface Route {
  readonly conn: Connection;
  readonly subId: string;
}

interface Served {
  readonly rev: number;
  readonly json: string;
}

type RpcReply = Extract<EngineReply, { type: 'rpc.answer' | 'rpc.error' }>;

interface Pending {
  /** The socket that asked; none for a call the server itself made (`callEngine`). */
  readonly conn: Connection | null;
  readonly projectId: string;
  readonly release: () => void;
  /** Delivers the engine's answer, or the error of it stopping, to whoever asked. */
  readonly reply: (message: RpcReply) => void;
}

/**
 * The one `/ws` multiplexer. Each socket's calls go to the control plane or, held, to the project's engine; each
 * subscription is kept per socket, and a `view.patch` or `stream.delta` reaches only the socket that subscribed to it.
 * Engine-side ids are the server's own (a subscription counter, a call counter), so two tabs never collide, and a
 * reused `subId` never receives what was still in flight for the subscription it replaced. What a project's engine
 * owes its tabs is indexed by project, so when that engine stops, its calls and subscriptions are ended without
 * looking at any other.
 */
export class Multiplexer {
  private nextConnection = 1;
  private nextCall = 1;
  private nextSub = 1;
  private readonly pending = new Map<number, Pending>();
  /** Per project: its pending calls (engine call ids) and its live subscriptions (engine sub ids). */
  private readonly owed = new Map<string, { calls: Set<number>; subs: Set<string> }>();
  /** Engine-side subscription id → the socket and the client's id for it. */
  private readonly routes = new Map<string, Route>();
  /** The subscriptions to each served view, so a change is sent to its followers without looking at any other socket. */
  private readonly followers = new Map<SystemViewName, Set<Route>>();
  /** Each served view's last value sent and its revision, read once per change however many sockets follow it. */
  private readonly served = new Map<SystemViewName, Served>();
  private readonly dirty = new Set<SystemViewName>();
  private readonly presence = new WatchPresence();
  /** Every open socket, so a server-wide announcement reaches each tab without looking at their subscriptions. */
  private readonly connections = new Set<Connection>();
  private lifecycle: { readonly event: ServerLifecycle; readonly at: number } | undefined;
  private readonly scope: ProjectScope;

  constructor(private readonly options: MultiplexerOptions) {
    this.scope = new ProjectScope(options.project);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** Starts serving one socket; returns what the socket calls with each text message and when it closes. */
  connect(peer: Peer, sessionId?: string): { message(text: string): void; closed(): void } {
    const conn: Connection = { id: this.nextConnection++, peer, sessionId, subs: new Map(), calls: new Set(), open: true };
    this.connections.add(conn);
    const announced = this.lifecycle;
    if (announced && this.now() - announced.at <= LIFECYCLE_REPLAY_MS) this.send(conn, announced.event);
    return { message: (text) => this.receive(conn, text), closed: () => this.disconnect(conn) };
  }

  /** Closes every socket that is not a direct local one with `code` and `reason`, so a tab that lost its access reloads into the sign-in gate. */
  disconnectRemote(code: number, reason: string): void {
    for (const conn of [...this.connections]) if (!conn.peer.isLocal) conn.peer.close(code, reason);
  }

  /** Closes the sockets the cookie session `sessionId` let in, once it is logged out. */
  disconnectSession(sessionId: string, code: number, reason: string): void {
    for (const conn of [...this.connections]) if (conn.sessionId === sessionId) conn.peer.close(code, reason);
  }

  /** Tells every open tab the server is about to update or restart; a tab that connects within 45 s is told too. */
  broadcastLifecycle(event: ServerLifecycle): void {
    this.lifecycle = { event, at: this.now() };
    for (const conn of this.connections) this.send(conn, event);
  }

  /** Sends a gated notification toast to every open tab (never replayed to tabs that connect later). */
  broadcastToast(toast: ServerToast): void {
    for (const conn of this.connections) this.send(conn, toast);
  }

  /** A committed `global.db` change to a served view: it is re-read once, after the current turn, and sent if it changed. */
  changed(view: SystemViewName): void {
    if (this.dirty.size === 0) queueMicrotask(() => this.flush());
    this.dirty.add(view);
  }

  /** A committed change to what a server-served project view shows: its followers are sent the new value, if it changed. */
  projectChanged(view: Parameters<ProjectScope['changed']>[0], projectId: string): void {
    this.scope.changed(view, projectId);
  }

  previewConfigChanged(projectId: string): void {
    this.scope.previewConfigChanged(projectId);
  }

  /** A committed change to what a server-served project view shows for every project: each followed copy is re-read. */
  projectChangedAll(view: Parameters<ProjectScope['changedAll']>[0]): void {
    this.scope.changedAll(view);
  }

  /** Whether a socket's visible tab is viewing this chat now: a notification for it is held back. */
  isWatched(projectId: string, sessionId: string): boolean {
    return this.presence.isWatched(projectId, sessionId);
  }

  /** An engine's answer or update; false when it is not one the multiplexer delivers. */
  fromEngine(projectId: string, message: EngineToServer): boolean {
    if (message.type === 'rpc.answer' || message.type === 'rpc.error') this.answered(projectId, message);
    else if (message.type === 'view.patch' || message.type === 'stream.delta') this.deliver(projectId, message);
    else return false;
    return true;
  }

  /**
   * The project's engine stopped (it exited, crashed or was killed): every call it was given is answered with an
   * error, every subscription it was serving is ended with `sub.error` (the tab subscribes again, waking a new one),
   * and their holds are released. The `projects` view shows the engine's new state.
   */
  engineStopped(projectId: string): void {
    this.changed('projects');
    const owed = this.owed.get(projectId);
    if (!owed) return;
    this.owed.delete(projectId);
    const error = errorOf(new CodedError('failed', 'The project engine stopped', { reason: 'project_restarting' }));
    for (const engineCallId of owed.calls) {
      const pending = this.settle(engineCallId);
      pending?.release();
      pending?.reply({ type: 'rpc.error', callId: engineCallId, error });
    }
    for (const engineSubId of owed.subs) {
      const route = this.routes.get(engineSubId);
      const sub = route?.conn.subs.get(route.subId);
      if (!route || !sub || sub.kind === 'system' || sub.kind === 'served') continue;
      this.forget(route.conn, route.subId);
      sub.release?.();
      this.send(route.conn, { type: 'sub.error', subId: route.subId, error });
    }
  }

  private receive(conn: Connection, text: string): void {
    // a frame read in the same packet as the one that closed the socket starts nothing
    if (!conn.open) return;
    let message: ClientMessage;
    let projectId: string | undefined;
    try {
      ({ message, projectId } = parseClient(text));
    } catch (error) {
      this.refuse(conn, text, error);
      return;
    }
    if (message.type === 'rpc.call') void this.call(conn, message.callId, message.call, projectId);
    else if (message.type === 'view.sub') this.subscribeView(conn, message);
    else if (message.type === 'stream.sub') this.subscribeStream(conn, message);
    else if (message.type === 'client.watching') this.presence.set(conn.id, message);
    else if (message.type === 'client.ping') this.send(conn, { type: 'server.pong' });
    else this.unsubscribe(conn, message.subId);
  }

  private async call(conn: Connection, callId: number, call: RpcCall, projectId: string | undefined): Promise<void> {
    const handler = this.options.global[call.name] as ((input: unknown) => Promise<unknown>) | undefined;
    if (handler) return this.answer(conn, callId, call.name, () => handler(call.input));
    const served = projectId === undefined ? undefined : this.scope.rpc(call.name);
    if (served && projectId !== undefined) return this.answer(conn, callId, call.name, () => served(projectId, call.input));
    if (projectId === undefined) {
      this.send(conn, { type: 'rpc.error', callId, error: errorOf(new CodedError('notFound', `${call.name} is not served yet`, { reason: 'not_available_here' })) });
      return;
    }
    let release: () => void;
    try {
      release = await this.options.engines.hold(projectId);
    } catch (error) {
      this.send(conn, { type: 'rpc.error', callId, error: errorOf(error) });
      return;
    }
    // the tab closed while the engine woke: nobody is left to answer
    if (!conn.open) return release();
    const engineCallId = this.nextCall++;
    this.pending.set(engineCallId, { conn, projectId, release, reply: (message) => this.send(conn, { ...message, callId }) });
    conn.calls.add(engineCallId);
    this.owedBy(projectId).calls.add(engineCallId);
    const failure = this.sendFailure(projectId, { type: 'rpc.call', callId: engineCallId, call }, call.name);
    if (failure === undefined) return;
    this.settle(engineCallId)?.release();
    this.send(conn, { type: 'rpc.error', callId, error: errorOf(new CodedError('failed', failure, { reason: 'project_restarting' })) });
  }

  /**
   * Calls a procedure of the project's engine on the server's own behalf, waking it for the call; rejects with what the
   * engine refused, when it stops, when the call cannot be sent, or when no answer comes in time.
   */
  async callEngine<N extends RpcCall['name']>(projectId: string, name: N, input: RpcInput<N>): Promise<RpcOutput<N>> {
    const release = await this.options.engines.hold(projectId);
    const engineCallId = this.nextCall++;
    return new Promise((resolve, reject) => {
      const fail = (reason: string, timedOut = false): void => {
        this.settle(engineCallId)?.release();
        clearTimeout(timer);
        reject(new CodedError('failed', reason, { reason: timedOut ? 'project_slow' : 'project_restarting' }));
      };
      const timer = setTimeout(() => fail(`The project engine did not answer ${name} in time`, true), ENGINE_CALL_TIMEOUT_MS).unref();
      this.pending.set(engineCallId, {
        conn: null,
        projectId,
        release,
        reply: (message) => {
          clearTimeout(timer);
          if (message.type === 'rpc.answer') resolve(message.answer.output as RpcOutput<N>);
          else reject(new CodedError(message.error.code, message.error.message, problemOf(message.error)));
        },
      });
      this.owedBy(projectId).calls.add(engineCallId);
      const failure = this.sendFailure(projectId, { type: 'rpc.call', callId: engineCallId, call: { name, input } as RpcCall }, name);
      if (failure !== undefined) fail(failure);
    });
  }

  /** The jobs the given open engines are running now, for the Workers view. */
  liveJobs(projectIds: readonly string[]): Promise<ActiveJob[]> {
    return readLiveJobs((projectId, name, input) => this.callEngine(projectId, name, input), projectIds);
  }

  /** The workers whose failed checks the owner overruled, read from the given open engines' Check Health. */
  overruledChecks(projectIds: readonly string[]): Promise<Overruled> {
    return readOverruled((projectId, name, input) => this.callEngine(projectId, name, input), projectIds);
  }

  /** Hands a message to the project's engine; why it could not be, when its channel refuses it or throws. */
  private sendFailure(projectId: string, message: ServerToEngine, what: string): string | undefined {
    const unsent = `${what} could not be sent to the project engine`;
    try {
      return this.options.engines.send(projectId, message) ? undefined : unsent;
    } catch (error) {
      return `${unsent}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Answers a call the server serves itself; the handler is the one held for `name`, so its output is that procedure's. */
  private async answer(conn: Connection, callId: number, name: RpcCall['name'], run: () => Promise<unknown>): Promise<void> {
    try {
      const output = await run();
      this.send(conn, { type: 'rpc.answer', callId, answer: { name, output } } as EngineReply);
    } catch (error) {
      this.send(conn, { type: 'rpc.error', callId, error: errorOf(error) });
    }
  }

  private answered(projectId: string, message: Extract<EngineReply, { type: 'rpc.answer' | 'rpc.error' }>): void {
    if (this.pending.get(message.callId)?.projectId !== projectId) return;
    const pending = this.settle(message.callId);
    pending?.release();
    pending?.reply(message);
  }

  /** Takes a call out of every index it is in; answers it, if it was still pending. */
  private settle(engineCallId: number): Pending | undefined {
    const pending = this.pending.get(engineCallId);
    if (!pending) return undefined;
    this.pending.delete(engineCallId);
    pending.conn?.calls.delete(engineCallId);
    this.owed.get(pending.projectId)?.calls.delete(engineCallId);
    return pending;
  }

  private subscribeView(conn: Connection, message: Extract<ClientMessage, { type: 'view.sub' }>): void {
    const ref = message.view;
    if (isSystemView(ref)) {
      this.unsubscribe(conn, message.subId);
      const route = { conn, subId: message.subId };
      conn.subs.set(message.subId, { kind: 'system', view: ref.name, route });
      this.followersOf(ref.name).add(route);
      const current = this.current(ref.name);
      this.sendViewPatch(conn, message.subId, current.rev, current.json);
      return;
    }
    const polled = ref.name === 'server' || ref.name === 'host' ? this.options.polled?.[ref.name] : undefined;
    if (polled) {
      const subId = message.subId;
      this.subscribeServed<ViewPatch['view']>(conn, subId, (follower) => polled.follow(follower), (rev, view: ViewPatch['view']) => ({ type: 'view.patch', subId, rev, view }));
      return;
    }
    if ('projectId' in ref && this.scope.servesView(ref)) {
      const subId = message.subId;
      this.subscribeServed<ViewPatch['view']>(conn, subId, (follower) => this.scope.followView(ref, follower), (rev, view: ViewPatch['view']) => ({ type: 'view.patch', subId, rev, view }));
      return;
    }
    if (!('projectId' in ref)) {
      this.send(conn, { type: 'sub.error', subId: message.subId, error: errorOf(new CodedError('notFound', `The ${ref.name} view is not served yet`, { reason: 'not_available_here' })) });
      return;
    }
    this.subscribeProject(conn, 'view', message.subId, ref.projectId, message);
  }

  private subscribeStream(conn: Connection, message: Extract<ClientMessage, { type: 'stream.sub' }>): void {
    const { subId, stream } = message;
    if (!this.scope.servesStream(stream)) return this.subscribeProject(conn, 'stream', subId, stream.projectId, message);
    this.subscribeServed<StreamDelta['stream']>(conn, subId, (follower) => this.scope.followStream(stream, follower), (seq, value: StreamDelta['stream']) => ({ type: 'stream.delta', subId, seq, stream: value }));
  }

  /** A subscription the server serves itself: no engine is held; a failure ends it with `sub.error`. */
  private subscribeServed<T>(
    conn: Connection,
    subId: string,
    follow: (follower: { send(n: number, value: T): void; fail(error: unknown): void }) => () => void,
    messageOf: (n: number, value: T) => ServerToClient,
  ): void {
    this.unsubscribe(conn, subId);
    const sub: Subscription = { kind: 'served', stop: () => undefined };
    conn.subs.set(subId, sub);
    const live = () => conn.subs.get(subId) === sub;
    sub.stop = follow({
      send: (n, value) => {
        if (live()) this.send(conn, messageOf(n, value));
      },
      fail: (error) => {
        if (!live()) return;
        this.unsubscribe(conn, subId);
        this.send(conn, { type: 'sub.error', subId, error: errorOf(error) });
      },
    });
    // it failed while starting: what it started is stopped too
    if (!live()) sub.stop();
  }

  /** Holds the project and forwards the subscription under the server's own id; a reused `subId` replaces the old one. */
  private subscribeProject(conn: Connection, kind: 'view' | 'stream', subId: string, projectId: string, message: Extract<ClientMessage, { type: 'view.sub' | 'stream.sub' }>): void {
    this.unsubscribe(conn, subId);
    const engineSubId = `s${this.nextSub++}`;
    const sub: Subscription = { kind, projectId, engineSubId };
    conn.subs.set(subId, sub);
    this.routes.set(engineSubId, { conn, subId });
    this.options.engines.hold(projectId).then(
      (release) => {
        // the socket unsubscribed or closed while the engine woke
        if (conn.subs.get(subId) !== sub) return release();
        sub.release = release;
        this.owedBy(projectId).subs.add(engineSubId);
        const failure = this.sendFailure(projectId, { ...message, subId: engineSubId }, message.type);
        if (failure === undefined) return;
        this.forget(conn, subId);
        release();
        this.send(conn, { type: 'sub.error', subId, error: errorOf(new CodedError('failed', failure, { reason: 'project_restarting' })) });
      },
      (error: unknown) => {
        if (conn.subs.get(subId) !== sub) return;
        this.forget(conn, subId);
        this.send(conn, { type: 'sub.error', subId, error: errorOf(error) });
      },
    );
  }

  private unsubscribe(conn: Connection, subId: string): void {
    const sub = conn.subs.get(subId);
    if (!sub) return;
    this.forget(conn, subId);
    if (sub.kind === 'served') return sub.stop();
    if (sub.kind === 'system' || !sub.release) return;
    this.options.engines.send(sub.projectId, { type: sub.kind === 'view' ? 'view.unsub' : 'stream.unsub', subId: sub.engineSubId });
    sub.release();
  }

  private forget(conn: Connection, subId: string): void {
    const sub = conn.subs.get(subId);
    conn.subs.delete(subId);
    if (sub?.kind === 'system') this.unfollow(sub.view, sub.route);
    else if (sub && sub.kind !== 'served') {
      this.routes.delete(sub.engineSubId);
      this.owed.get(sub.projectId)?.subs.delete(sub.engineSubId);
    }
  }

  /** Once nobody follows a served view, its cached value goes, so a later change reads nothing for it. */
  private unfollow(view: SystemViewName, route: Route): void {
    const routes = this.followers.get(view);
    routes?.delete(route);
    if (routes?.size) return;
    this.followers.delete(view);
    this.served.delete(view);
  }

  private owedBy(projectId: string): { calls: Set<number>; subs: Set<string> } {
    let owed = this.owed.get(projectId);
    if (!owed) this.owed.set(projectId, (owed = { calls: new Set(), subs: new Set() }));
    return owed;
  }

  private deliver(projectId: string, message: Extract<EngineReply, { type: 'view.patch' | 'stream.delta' }>): void {
    const route = this.routes.get(message.subId);
    const sub = route?.conn.subs.get(route.subId);
    if (!route || !sub || sub.kind === 'system' || sub.kind === 'served' || sub.projectId !== projectId) return;
    this.send(route.conn, { ...message, subId: route.subId });
  }

  private disconnect(conn: Connection): void {
    conn.open = false;
    this.connections.delete(conn);
    this.presence.set(conn.id, { projectId: null, sessionId: null });
    for (const subId of [...conn.subs.keys()]) this.unsubscribe(conn, subId);
    for (const engineCallId of conn.calls) this.settle(engineCallId)?.release();
  }

  private current(view: SystemViewName): Served {
    let current = this.served.get(view);
    if (!current) {
      current = { rev: 0, json: JSON.stringify(this.options.readView(view)) };
      this.served.set(view, current);
    }
    return current;
  }

  private flush(): void {
    const views = [...this.dirty];
    this.dirty.clear();
    for (const view of views) {
      const before = this.served.get(view);
      if (!before) continue; // nobody has followed it yet: the next subscriber reads it fresh
      const json = JSON.stringify(this.options.readView(view));
      if (json === before.json) continue;
      const rev = before.rev + 1;
      this.served.set(view, { rev, json });
      this.broadcastView(view, rev, json);
    }
  }

  /** Sends a served view's new value, serialized once already, to the sockets following it, and to no other. */
  private broadcastView(view: SystemViewName, rev: number, json: string): void {
    for (const route of this.followersOf(view)) this.sendViewPatch(route.conn, route.subId, rev, json);
  }

  /** A `view.patch` around a view's JSON as served, so a value is serialized once however many sockets follow it. */
  private sendViewPatch(conn: Connection, subId: string, rev: number, json: string): void {
    if (!conn.open) return;
    const envelope = JSON.stringify({ type: 'view.patch', subId, rev } satisfies Omit<ViewPatch, 'view'>);
    conn.peer.send(`${envelope.slice(0, -1)},"view":${json}}`);
  }

  private followersOf(view: SystemViewName): Set<Route> {
    let routes = this.followers.get(view);
    if (!routes) this.followers.set(view, (routes = new Set()));
    return routes;
  }

  private send(conn: Connection, message: ServerToClient): void {
    if (!conn.open) return;
    const instead = message.type !== 'rpc.answer' ? undefined : () =>
      JSON.stringify({ type: 'rpc.error', callId: message.callId, error: ANSWER_TOO_LARGE } satisfies ServerToClient);
    conn.peer.send(JSON.stringify(message), instead);
  }

  /** A message that is not a valid client message: answered against its call or subscription when it names one. */
  private refuse(conn: Connection, text: string, error: unknown): void {
    const said = safeJson(text);
    const invalid = { code: 'invalid' as const, message: error instanceof Error ? error.message : String(error) };
    if (typeof said?.['callId'] === 'number') this.send(conn, { type: 'rpc.error', callId: said['callId'], error: invalid });
    else if (typeof said?.['subId'] === 'string' && said['subId'] !== '') this.send(conn, { type: 'sub.error', subId: said['subId'], error: invalid });
    else conn.peer.close();
  }
}

/** The reason, values and detail an engine's refusal carries, if it carries a reason. */
function problemOf({ reason, params, detail }: RpcError): ProblemPayload | undefined {
  return reason === undefined ? undefined : { reason, ...(params ? { params } : {}), ...(detail === undefined ? {} : { detail }) };
}

function errorOf(error: unknown): RpcError {
  if (error instanceof SchemaError) return { code: 'invalid', message: error.message };
  return replyErrorOf(error);
}
