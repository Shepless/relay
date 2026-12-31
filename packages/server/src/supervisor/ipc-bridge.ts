import { engineToServer, type EngineToServer, type ServerToEngine, type Subscription } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { ChildProcess } from 'node:child_process';
import { storeInboxHead } from '../control/inbox-head';
import { configSnapshot, pushMcp, pushQuota, pushSecrets, pushTo, pushWorkflows, type ActiveEngines, type Catalog, type SecretsSnapshot } from '../control/engines';
import type { LeaseArbiter } from '../control/leases';

/** What the supervisor needs of an engine process: a forked `relay-engine` with its IPC channel. */
export type EngineChild = Pick<ChildProcess, 'send' | 'on' | 'once' | 'kill' | 'connected' | 'channel' | 'disconnect'>;

type SummaryFrame = Extract<EngineToServer, { type: 'sync.summary' }>;
type LeaseMessage = Extract<EngineToServer, { type: 'lease.request' | 'lease.renew' | 'lease.release' }>;
type HandoffAck = Extract<EngineToServer, { type: 'handoff.previewsAck' | 'handoff.pullAck' }>;
type Handled = LeaseMessage | HandoffAck | Extract<EngineToServer, { type: 'lifecycle.ready' | 'lifecycle.drained' | 'sync.summary' | 'sync.inbox' | 'usage.turn' | 'usage.backfill' }>;
/** What the bridge does not answer itself: RPC, view and stream answers, models and preview calls, for the server's router. */
type Routed = Exclude<EngineToServer, Handled>;

export interface BridgeOptions {
  readonly store: GlobalStore;
  readonly leases: Pick<LeaseArbiter, 'receive' | 'drop'>;
  /** The slices one project may build at once, sent with its config snapshot. */
  readonly maxParallelSlices?: () => number;
  readonly receiveHandoff?: (projectId: string, ack: HandoffAck) => void;
  readonly route: (projectId: string, message: Routed) => void;
  /** Takes a reported Inbox head in place of the plain store: the server alerts from what changed in it. */
  readonly receiveHead?: (projectId: string, head: Parameters<typeof storeInboxHead>[2]) => void;
  /**
   * Whether the frames the server only relays to browsers are checked in full (the default) or by their type alone;
   * every message the server itself acts on is always checked in full.
   */
  readonly checkInFull?: boolean;
}

interface LinkEvents {
  /** The engine said `lifecycle.ready`. */
  ready(): void;
  /** The engine took or gave back a concurrency lease. */
  leasesChanged(): void;
}

/** The hot frames the server only passes on to browsers, which check them again; the rest the server acts on itself. */
const RELAYED: ReadonlySet<EngineToServer['type']> = new Set(['rpc.answer', 'rpc.error', 'view.patch', 'stream.delta']);

/** The live-turn report `TokenUsageStore.recordTurn` takes. */
type UsageTurn = Parameters<GlobalStore['tokenUsage']['recordTurn']>[1];
const MAX_HELD_TURNS = 256;

type Handlers = { readonly [T in Handled['type']]: (message: Extract<Handled, { type: T }>) => void };

/**
 * One running engine's side of the IPC: every message it sends is checked against the contract (a relayed frame by its
 * type alone when `checkInFull` is false; every message the server acts on, such as `host.call`, in full), its summary is
 * written to `global.db`, and its lease traffic goes to the host's arbiter. The link counts the concurrency leases
 * the engine holds (work under way keeps it awake), and gives them all back when the engine stops.
 */
export class EngineLink {
  private readonly held = new Set<string>();
  /** Renewals awaiting an answer, by request: a refused one means that lease has lapsed. */
  private readonly renewals = new Map<string, string>();
  /**
   * Live turns held back until the engine's wake backfill ends (`null` once it has). A live turn counted first would
   * move the watermark past turns the backfill has yet to count; held ones are re-offered after it, and those it
   * counted are then below the watermark. Held only in memory: a crash loses them, and the next backfill finds them.
   */
  private heldTurns: UsageTurn[] | null = [];
  /**
   * A backfill chunk was refused or failed to apply: later chunks would move the watermark over the turns it carried,
   * so every further chunk on this link is ignored and the gate stays shut; the next wake backfills from the watermark.
   */
  private backfillFailed = false;
  /**
   * The oldest live turn the ledger failed to take (`null` when none). The watermark stays below it for the rest of this
   * link, so the next wake's backfill replays it; later turns are still counted, as inflight ones the backfill skips.
   * Memory is enough: a crash before then leaves the watermark where it is, still below the turn.
   */
  private uncountedFrom: number | null = null;
  /** The engine has stopped: a message still queued from it must not overwrite what the host, or a newer engine, recorded since. */
  private closed = false;
  // Generation numbers restart with the child. A closed link rejects even a queued final page.
  private pullGeneration = 0;
  private pendingPulls: { next: number; total: number; repo: string | null | undefined } | undefined;

  constructor(
    private readonly projectId: string,
    private readonly child: EngineChild,
    private readonly options: BridgeOptions,
    private readonly events: LinkEvents,
  ) {
    child.on('message', (raw) => this.receive(raw));
  }

  holdsLeases(): boolean {
    return this.held.size > 0;
  }

  /** Sends `message` to the engine; false when it could not go, because the channel is closed or the send failed. */
  send(message: ServerToEngine): boolean {
    if (message.type === 'lease.grant') this.track(() => this.granted(message.requestId, message.leaseId));
    else if (message.type === 'lease.deny') this.track(() => this.lapsed(message.requestId));
    // a cancelled placement is no longer work that keeps the engine awake
    else if (message.type === 'lease.cancel') this.track(() => this.held.delete(message.leaseId));
    if (!this.child.connected) return false;
    try {
      this.child.send(message);
      return true;
    } catch (error) {
      console.error(`relay-server: could not send ${message.type} to the engine of ${this.projectId}:`, error);
      return false;
    }
  }

  /** The engine stopped: its waiting requests are forgotten and the slots it held go to whoever waits. */
  close(): void {
    this.closed = true;
    if (this.pendingPulls) this.options.store.githubPulls.discardPullPages(this.projectId);
    this.options.leases.drop(this.projectId);
    for (const leaseId of this.held) this.options.leases.receive(this.projectId, { type: 'lease.release', leaseId });
    this.held.clear();
    this.renewals.clear();
  }

  private acceptsPage({ generation, offset, total }: NonNullable<SummaryFrame['pullPage']>, repo: SummaryFrame['githubRepo']): boolean {
    if (generation > this.pullGeneration && offset === 0) {
      this.pullGeneration = generation;
      this.pendingPulls = { next: 0, total, repo };
    }
    const pending = this.pendingPulls;
    return generation === this.pullGeneration && pending?.next === offset && pending.total === total && pending.repo === repo;
  }

  private receiveSummary({ summary, openPulls, pullPage, githubRepo }: SummaryFrame): void {
    const { store } = this.options;
    if (openPulls) {
      if (pullPage && !this.acceptsPage(pullPage, githubRepo)) return;
      store.githubPulls.syncProjectPulls(this.projectId, openPulls, pullPage, githubRepo);
      if (pullPage && this.pendingPulls) {
        this.pendingPulls.next += openPulls.length;
        if (this.pendingPulls.next !== pullPage.total) return;
      }
      this.pendingPulls = undefined;
    } else if (githubRepo !== undefined) {
      if (this.pendingPulls) store.githubPulls.discardPullPages(this.projectId);
      this.pendingPulls = undefined;
      store.githubPulls.setProjectRepo(this.projectId, githubRepo);
    }
    writeSummary(store, this.projectId, summary);
  }

  private readonly on: Handlers = {
    'lifecycle.ready': () => this.events.ready(),
    // Route synchronously before the supervisor commits this frame against the spawning child's generation.
    'lifecycle.drained': ({ schedule }) => {
      if (schedule) this.options.route(this.projectId, { type: 'sync.triggers', ...schedule });
    },
    'handoff.previewsAck': (ack) => this.options.receiveHandoff?.(this.projectId, ack),
    'handoff.pullAck': (ack) => this.options.receiveHandoff?.(this.projectId, ack),
    'sync.summary': (frame) => this.receiveSummary(frame),
    'sync.inbox': ({ head }) => {
      if (this.options.receiveHead) this.options.receiveHead(this.projectId, head);
      else storeInboxHead(this.options.store.inboxHead, this.projectId, head, Date.now());
    },
    // fire-and-forget: a repeat of either is counted once by the ledger's watermark
    'usage.turn': ({ turnId, minActiveTurnId, bucket }) => this.recordTurn({ turnId, minActiveTurnId, bucket }),
    'usage.backfill': ({ upToTurnId, buckets, final }) => {
      if (this.backfillFailed) return;
      try {
        this.options.store.tokenUsage.applyBackfill(this.projectId, { upToTurnId, buckets });
      } catch (error) {
        this.backfillFailed = true;
        throw error;
      }
      if (final) this.endBackfill();
    },
    'lease.request': (message) => this.options.leases.receive(this.projectId, message),
    'lease.renew': (message) => {
      this.renewals.set(message.requestId, message.leaseId);
      this.options.leases.receive(this.projectId, message);
    },
    'lease.release': (message) => {
      this.track(() => this.held.delete(message.leaseId));
      this.options.leases.receive(this.projectId, message);
    },
  };

  private receive(raw: unknown): void {
    if (this.closed) return;
    let message: EngineToServer;
    try {
      const tagged = engineToServer.parseTrusted(raw, false);
      message = this.options.checkInFull === false && RELAYED.has(tagged.type) ? tagged : engineToServer.parse(raw);
    } catch (error) {
      if (isBackfill(raw)) this.backfillFailed = true;
      console.error(`relay-server: refused a message from the engine of ${this.projectId}:`, error);
      return;
    }
    const handle = this.on[message.type as Handled['type']] as ((message: EngineToServer) => void) | undefined;
    try {
      if (handle) handle(message);
      else this.options.route(this.projectId, message as Routed);
    } catch (error) {
      // one bad message (a lease this server never granted, say) is refused; it never takes the server down
      console.error(`relay-server: could not handle ${message.type} from the engine of ${this.projectId}:`, error);
    }
  }

  private recordTurn(turn: UsageTurn): void {
    if (this.heldTurns === null) this.countTurn(turn);
    // past the bound the turn is dropped, never counted: counting it would bury what the backfill has yet to count,
    // while `project.db` keeps it for the next wake's backfill
    else if (this.heldTurns.length < MAX_HELD_TURNS) this.heldTurns.push(turn);
    else this.holdCutoffBelow(turn.turnId);
  }

  /** Writes one live turn to the ledger; a failed write is logged and holds the recovery cutoff below that turn. */
  private countTurn(turn: UsageTurn): void {
    const floor = this.uncountedFrom;
    const minActiveTurnId = floor === null ? turn.minActiveTurnId : Math.min(floor, turn.minActiveTurnId ?? floor);
    try {
      this.options.store.tokenUsage.recordTurn(this.projectId, { ...turn, minActiveTurnId });
    } catch (error) {
      this.holdCutoffBelow(turn.turnId);
      console.error(`relay-server: could not count turn ${turn.turnId} of ${this.projectId}; the next wake replays it:`, error);
    }
  }

  private holdCutoffBelow(turnId: number): void {
    this.uncountedFrom = Math.min(turnId, this.uncountedFrom ?? turnId);
  }

  private endBackfill(): void {
    const turns = this.heldTurns ?? [];
    this.heldTurns = null;
    for (const turn of turns) this.countTurn(turn);
  }

  private granted(requestId: string, leaseId: string): void {
    this.renewals.delete(requestId);
    this.held.add(leaseId);
  }

  private lapsed(requestId: string): void {
    const leaseId = this.renewals.get(requestId);
    if (leaseId === undefined) return;
    this.renewals.delete(requestId);
    this.held.delete(leaseId);
  }

  /** Runs `change` and tells the supervisor when it changed whether the engine holds any lease. */
  private track(change: () => void): void {
    const before = this.holdsLeases();
    change();
    if (this.holdsLeases() !== before) this.events.leasesChanged();
  }
}

function isBackfill(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'usage.backfill';
}

/** The engine reports only what `project.db` holds; the project's title is the server's: the name the owner gave it. */
function writeSummary(store: GlobalStore, projectId: string, summary: SummaryFrame['summary']): void {
  const title = store.projects.get(projectId)?.name ?? summary.title;
  store.projects.setSummary(projectId, { ...summary, title });
}

/** Sends one engine the host's snapshots it needs before work: config, its effective workflows, secrets, quota and attachable MCP servers, and its token-ledger watermark. */
export function pushSnapshots(
  store: GlobalStore,
  catalog: Catalog,
  subscriptions: () => Subscription[],
  secrets: SecretsSnapshot,
  projectId: string,
  send: (message: ServerToEngine) => void,
  maxParallelSlices?: number,
): void {
  const only: ActiveEngines = { active: () => [projectId], send: (_, message) => send(message) };
  pushTo(only, projectId, () => configSnapshot(store, maxParallelSlices));
  pushWorkflows(store, only, catalog, projectId);
  pushSecrets(secrets, only, projectId);
  // before quota: a quota snapshot resumes queued chats and pipelines, which must already know their MCP servers
  pushMcp(store, only, projectId);
  // before quota: quota resumes queued work, whose first turns must not outrun the engine's backfill of the turns the ledger missed
  // (the engine runs that backfill when the quota snapshot, which names the providers its buckets carry, arrives)
  send({ type: 'lifecycle.wake', projectId, usageWatermark: store.tokenUsage.watermark(projectId) });
  pushQuota(subscriptions, only);
}
