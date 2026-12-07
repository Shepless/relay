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
}

interface Waiter {
  readonly projectId: string;
  readonly requestId: string;
  readonly leaseId: string;
}

/** A lease id carries its kind, so a release (which names only the id) finds its scope without a lookup. */
const leaseIdFor = (kind: LeaseKind): string => `${kind}:${randomUUID()}`;

/**
 * The host-wide arbiter of `concurrency_leases`: engines ask for a slot per dispatch (`agent`) or test run (`test`).
 * A request past the cap waits its turn, first come first served, and is granted the moment a slot frees: on a
 * release, a refused renewal, or (for a holder that died without releasing) the sweep that runs every `ttlMs` while
 * anyone waits. Nothing is granted while the host is below a watermark: a request then is refused, and so is
 * everyone waiting when a slot frees. The leases themselves live in `global.db`, so a server restart keeps every
 * grant; only the queue of open requests is in memory, and an engine whose request was lost asks again.
 */
export class LeaseArbiter {
  private waiting: Record<LeaseKind, Waiter[]> = { agent: [], test: [] };
  private sweeping = false;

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
    for (const kind of ['agent', 'test'] as const) {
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
   * Grants waiting requests in order while slots are free; the first that does not fit keeps everyone behind it
   * waiting. While the host is below a watermark every waiter is refused instead: it asks again later.
   */
  private grantWaiting(kind: LeaseKind): void {
    const queue = this.waiting[kind];
    const full = queue.length > 0 ? this.hostFull() : null;
    if (full) {
      for (const { projectId, requestId } of queue.splice(0)) this.options.send(projectId, { type: 'lease.deny', requestId, reason: full });
      return;
    }
    for (let next = queue[0]; next; next = queue[0]) {
      const granted = this.store.leases.acquire({
        scope: kind,
        holder: next.leaseId,
        projectId: next.projectId,
        capacity: this.options.caps[kind],
        ttlMs: this.options.ttlMs,
      });
      if (!granted) return;
      queue.shift();
      this.options.send(next.projectId, { type: 'lease.grant', requestId: next.requestId, leaseId: next.leaseId });
    }
  }

  /** One pending sweep at most: a lapsed lease's slot goes to its waiter within `ttlMs` with no lease traffic at all. */
  private sweepWhileWaiting(): void {
    if (this.sweeping || (this.waiting.agent.length === 0 && this.waiting.test.length === 0)) return;
    this.sweeping = true;
    this.options.schedule(this.options.ttlMs, () => {
      this.sweeping = false;
      this.grantWaiting('agent');
      this.grantWaiting('test');
      this.sweepWhileWaiting();
    });
  }

  private hostFull(): 'memory' | 'disk' | null {
    const { room, minFreeMemoryBytes, minFreeDiskBytes } = this.options;
    if (room.freeMemoryBytes() < minFreeMemoryBytes) return 'memory';
    if (room.freeDiskBytes() < minFreeDiskBytes) return 'disk';
    return null;
  }
}

function kindOf(leaseId: string): LeaseKind {
  const kind = leaseId.slice(0, leaseId.indexOf(':'));
  if (kind === 'agent' || kind === 'test') return kind;
  throw new Error(`Lease ${leaseId} was not granted by this server`);
}
