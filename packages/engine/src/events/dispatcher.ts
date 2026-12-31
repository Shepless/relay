import { eventPolicy, SchemaError } from '@relay-v3/contract';
import { DomainEventsStore, type BlobStore, type openProjectDatabase } from '@relay-v3/storage';
import type { Listeners, Subscription } from './subscription';

type Page = ReturnType<DomainEventsStore['due']>;
type Receipt = Parameters<DomainEventsStore['settle']>[0];
type Acceptance = Awaited<ReturnType<Subscription['prepare']>>;
interface Attempt {
  receipt: Receipt;
  controller: AbortController;
}

/** The destination is occupied. Release the claim without charging a failed attempt. */
export class DeliveryDeferred extends Error {}

const DRAIN_MS = 2_000;

/** One slot per member of the closed listener catalog. Each turn takes at most one row per free slot. */
export class EventDispatcher {
  private readonly store: DomainEventsStore;
  private readonly active = new Map<Receipt['listener'], Attempt>();
  private readonly pages = new Map<Receipt['listener'], Page>();
  private unsubscribe?: () => void;
  private timer: NodeJS.Timeout | undefined;
  private wakeAt = Infinity;
  private closing?: Promise<void>;
  private drainDeadline = Infinity;
  private drained?: () => void;

  constructor(
    private readonly conn: ReturnType<typeof openProjectDatabase>,
    blobs: BlobStore,
    private readonly listeners: Listeners,
  ) {
    this.store = new DomainEventsStore(conn, blobs);
  }

  start(): void {
    if (this.unsubscribe || this.closing || !this.listeners.size) return;
    this.unsubscribe = this.conn.onChange(({ table }) => {
      if (table !== 'domain_events') return;
      this.schedule(Date.now());
    });
    this.schedule(Date.now());
  }

  drain(): Promise<void> {
    if (!this.closing) {
      this.unsubscribe?.();
      this.drainDeadline = Date.now() + DRAIN_MS;
      this.closing = new Promise(resolve => { this.drained = resolve; });
      this.tick();
    }
    return this.closing;
  }

  private schedule(at: number): void {
    if (at >= this.wakeAt) return;
    clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = setTimeout(() => this.tick(), Math.min(2_147_483_647, Math.max(0, at - Date.now())));
  }

  private tick(): void {
    clearTimeout(this.timer);
    this.wakeAt = Infinity;
    for (const [name, subscription] of this.listeners) {
      const current = this.active.get(name);
      const now = Date.now();
      if (current) {
        const deadline = Math.min(current.receipt.dueAt, this.drainDeadline);
        if (deadline > now) {
          this.schedule(deadline);
          continue;
        }
        this.finish(current, 'retry');
      }
      if (this.closing) continue;
      try {
        const row = this.next(name, now);
        if (!row) continue;
        const receipt = this.conn.transaction(() => this.store.claim(row, now, subscription.revision(row.destination)));
        if (!receipt) {
          this.schedule(now);
          continue;
        }
        const attempt = { receipt, controller: new AbortController() };
        this.active.set(name, attempt);
        this.schedule(receipt.dueAt);
        void this.prepare(attempt, subscription);
      } catch {
        this.pages.delete(name);
        console.error('relay-engine: could not claim event for', name);
        this.schedule(now + 5000);
      }
    }
    if (!this.active.size) this.drained?.();
  }

  private next(name: Receipt['listener'], now: number): Page[number] | undefined {
    const ready = this.pages.get(name)?.shift();
    if (ready) return ready;
    // Seek by listener so a blocked sibling's backlog cannot cause immediate wakes.
    const page = this.store.due(name, Number.MAX_SAFE_INTEGER);
    const first = page.shift();
    if (!first) return;
    if (first.dueAt > now) {
      this.schedule(first.dueAt);
      return;
    }
    // A new commit or retry can precede any future row.
    this.pages.set(name, page.filter(item => item.dueAt <= now));
    return first;
  }

  private async prepare(attempt: Attempt, subscription: Subscription): Promise<void> {
    const { receipt: { eventId, destination, listener }, controller: { signal } } = attempt;
    let result: Acceptance | 'retry' | 'deferred';
    try {
      const fact = this.store.read(eventId);
      result = fact && fact.schemaVersion === 1 && eventPolicy(fact).subscribers.includes(listener)
        ? await subscription.prepare({ eventId, destination, fact, signal })
        : 'dead';
    } catch (error) {
      result = error instanceof DeliveryDeferred ? 'deferred'
        : error instanceof SchemaError || error instanceof SyntaxError ? 'dead' : 'retry';
    }
    this.finish(attempt, result);
  }

  private finish(attempt: Attempt, result: Acceptance | 'retry' | 'deferred'): void {
    const { receipt } = attempt;
    if (this.active.get(receipt.listener) !== attempt) return;
    this.active.delete(receipt.listener);
    try {
      const now = Date.now();
      if (now >= receipt.dueAt) {
        // Use the same fenced expiry path as crash recovery.
        attempt.controller.abort();
        this.conn.transaction(() => this.store.claim({ ...receipt, state: 'claimed' }, now, receipt.configRevision));
        return;
      }
      if (now >= this.drainDeadline) {
        attempt.controller.abort();
        result = 'retry';
      }
      this.conn.transaction(() => {
        let outcome;
        if (typeof result === 'function') {
          const revision = this.listeners.get(receipt.listener)?.revision(receipt.destination);
          outcome = revision === receipt.configRevision ? result() : 'skipped';
        } else outcome = result;
        this.store.settle(receipt, Date.now(), outcome);
      });
    } catch (error) {
      // Roll back the local effect before retrying. A lost fence must never affect its successor.
      try {
        this.conn.transaction(() => this.store.settle(receipt, Date.now(), error instanceof DeliveryDeferred ? 'deferred' : 'retry'));
      } catch {
        console.error('relay-engine: could not settle event for', receipt.listener);
      }
    } finally {
      if (!this.closing) this.schedule(Date.now());
      else if (!this.active.size) {
        clearTimeout(this.timer);
        this.drained?.();
      }
    }
  }
}
