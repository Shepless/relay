import type { EngineToServer, ServerToEngine } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { randomUUID } from 'node:crypto';

type LeaseMessage = Extract<EngineToServer, { type: 'lease.request' | 'lease.renew' | 'lease.release' }>;
type LeaseKind = Extract<LeaseMessage, { type: 'lease.request' }>['kind'];
type Answer = Extract<ServerToEngine, { type: 'lease.grant' | 'lease.deny' }>;

/** How much memory and disk the host has free now, in bytes. */
interface HostRoom {
  freeMemoryBytes(): number;
  freeDiskBytes(): number;
}

interface ArbiterOptions {
  /** How many leases of each kind may be live across the host at once. */
  readonly caps: Readonly<Record<LeaseKind, number>>;
  /** How long a lease lives unless renewed. */
  readonly ttlMs: number;
  readonly room: HostRoom;
  /** Below either, no new lease is granted: the host is too full to start more work. */
  readonly minFreeMemoryBytes: number;
  readonly minFreeDiskBytes: number;
  /** Answers an engine. */
  readonly send: (projectId: string, answer: Answer) => void;
  /** Runs `run` once, `delayMs` from now: the sweep that frees slots whose holder stopped renewing. */
  readonly schedule: (delayMs: number, run: () => void) => void;
  /** The clock the free-disk reading is cached by. */
  readonly now: () => number;
}

const KINDS = ['agent', 'chat', 'test'] as const satisfies readonly LeaseKind[];
/** How long a free-disk reading (a `statfs` call) is trusted: requests come in bursts, the disk fills slowly. */
const DISK_READING_MS = 3_000;

interface Waiter {
  readonly projectId: string;
  readonly requestId: string;
  readonly leaseId: string;
}

/** A lease id carries its kind, so a release (which names only the id) finds its scope without a lookup. */
const leaseIdFor = (kind: LeaseKind): string => `${kind}:${randomUUID()}`;

/**
 * The host-wide arbiter of `concurrency_leases`: engines ask for a slot per dispatch (`agent`), interactive chat turn
 * (`chat`, its own cap, so slice builds filling `agent` never hold up a chat) or test run (`test`). A request past
 * the cap waits its turn and is granted the moment a slot frees, to the waiting project holding the fewest slots of
 * that kind, first come first served between equals, so one busy project cannot starve another: on a
 * release, a refused renewal, or (for a holder that died without releasing) the sweep that runs every `ttlMs` while
 * anyone waits. Nothing is granted while the host is below a watermark: a request then is refused, and so is
 * everyone waiting when a slot frees. The leases themselves live in `global.db`, so a server restart keeps every
 * grant; only the queue of open requests is in memory, and an engine whose request was lost asks again.
 */
export class LeaseArbiter {
  private waiting: Record<LeaseKind, Waiter[]> = { agent: [], chat: [], test: [] };
  private sweeping = false;
  private disk = { readAt: -Infinity, freeBytes: 0 };

  constructor(
    private readonly store: GlobalStore,
    private readonly options: ArbiterOptions,
  ) {}

  receive(projectId: string, message: LeaseMessage): void {
    if (message.type === 'lease.request') return this.request(projectId, message.requestId, message.kind);
    if (message.type === 'lease.renew') return this.renew(projectId, message.requestId, message.leaseId, message.kind);
    const kind = kindOf(message.leaseId);
    this.store.leases.release(kind, message.leaseId);
    this.grantWaiting(kind);
  }

  /** Forgets an engine that stopped: its open requests leave the queues, so no slot is granted to it, and those behind it move up. */
  drop(projectId: string): void {
    for (const kind of KINDS) {
      this.waiting[kind] = this.waiting[kind].filter((waiter) => waiter.projectId !== projectId);
      this.grantWaiting(kind);
    }
  }

  private request(projectId: string, requestId: string, kind: LeaseKind): void {
    const full = this.hostFull();
    if (full) return this.options.send(projectId, { type: 'lease.deny', requestId, reason: full });
    this.waiting[kind].push({ projectId, requestId, leaseId: leaseIdFor(kind) });
    this.grantWaiting(kind);
    this.sweepWhileWaiting();
  }

  private renew(projectId: string, requestId: string, leaseId: string, kind: LeaseKind): void {
    if (this.store.leases.renew(kind, leaseId, this.options.ttlMs)) {
      return this.options.send(projectId, { type: 'lease.grant', requestId, leaseId });
    }
    this.options.send(projectId, { type: 'lease.deny', requestId, reason: 'expired' });
    // the lapsed lease's slot is free for whoever waits
    this.grantWaiting(kind);
  }

  /**
   * Grants waiting requests while slots are free, fairest first (see `nextFair`); once one does not fit, everyone
   * waits. While the host is below a watermark every waiter is refused instead: it asks again later.
   */
  private grantWaiting(kind: LeaseKind): void {
    const queue = this.waiting[kind];
    if (queue.length === 0) return;
    const full = this.hostFull();
    if (full) {
      for (const { projectId, requestId } of queue.splice(0)) this.options.send(projectId, { type: 'lease.deny', requestId, reason: full });
      return;
    }
    // live leases per project, read once from `global.db` (so a lapsed lease counts for nothing) and kept up to date below
    const holding = queue.length > 1 ? this.store.leases.liveByProject(kind) : new Map<string, number>();
    while (queue.length > 0) {
      const at = nextFair(queue, holding);
      const next = queue[at]!;
      const granted = this.store.leases.acquire({
        scope: kind,
        holder: next.leaseId,
        projectId: next.projectId,
        capacity: this.options.caps[kind],
        ttlMs: this.options.ttlMs,
      });
      if (!granted) return;
      queue.splice(at, 1);
      holding.set(next.projectId, (holding.get(next.projectId) ?? 0) + 1);
      this.options.send(next.projectId, { type: 'lease.grant', requestId: next.requestId, leaseId: next.leaseId });
    }
  }

  /** One pending sweep at most: a lapsed lease's slot goes to its waiter within `ttlMs` with no lease traffic at all. */
  private sweepWhileWaiting(): void {
    if (this.sweeping || KINDS.every((kind) => this.waiting[kind].length === 0)) return;
    this.sweeping = true;
    this.options.schedule(this.options.ttlMs, () => {
      this.sweeping = false;
      for (const kind of KINDS) this.grantWaiting(kind);
      this.sweepWhileWaiting();
    });
  }

  private hostFull(): 'memory' | 'disk' | null {
    const { room, minFreeMemoryBytes, minFreeDiskBytes } = this.options;
    if (room.freeMemoryBytes() < minFreeMemoryBytes) return 'memory';
    if (this.freeDiskBytes() < minFreeDiskBytes) return 'disk';
    return null;
  }

  private freeDiskBytes(): number {
    const now = this.options.now();
    if (now - this.disk.readAt >= DISK_READING_MS) this.disk = { readAt: now, freeBytes: this.options.room.freeDiskBytes() };
    return this.disk.freeBytes;
  }
}

/** The index of the earliest waiter in a non-empty `queue` whose project holds the fewest leases in `holding`. */
function nextFair(queue: readonly Waiter[], holding: ReadonlyMap<string, number>): number {
  let best = 0;
  let fewest = Infinity;
  queue.forEach((waiter, at) => {
    const count = holding.get(waiter.projectId) ?? 0;
    if (count < fewest) [best, fewest] = [at, count];
  });
  return best;
}

function kindOf(leaseId: string): LeaseKind {
  const kind = leaseId.slice(0, leaseId.indexOf(':'));
  const known = KINDS.find((each) => each === kind);
  if (known) return known;
  throw new Error(`Lease ${leaseId} was not granted by this server`);
}
