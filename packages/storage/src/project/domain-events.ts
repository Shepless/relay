import { createHash } from 'node:crypto';
import { eventPolicy, type DomainEvent } from '@relay-v3/contract';
import type { BlobStore } from '../blobs/store';
import type { SqlConnection } from '../migrations/runner';

type Listener = ReturnType<typeof eventPolicy>['subscribers'][number];
interface Destination {
  listener: Listener;
  destination: string;
  configRevision: number;
}
interface Receipt extends Destination {
  eventId: string;
  attempts: number;
  dueAt: number;
}
interface Due extends Receipt {
  state: 'pending' | 'claimed';
}
type Fact = DomainEvent & {
  subject: string;
  occurrence: string;
  occurredAt: number;
  schemaVersion: number;
  payload: Readonly<Record<string, unknown>>;
};
type SourceRevision = { expected: string | number; current(): string | number | null };
type Cursor = { occurredAt: number; sequence: number };
type Outcome = 'delivered' | 'skipped' | 'retry' | 'deferred' | 'dead';
const INLINE_BYTES = 2048;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const DAY = 86_400_000;
const PAGE = 100;
const ACTIVE = "state IN ('pending', 'claimed')";
const MATCH = 'event_id = ? AND listener = ? AND destination = ? AND config_revision = ? AND attempts = ? AND state = ? AND due_at = ?';

function checkPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || 'toJSON' in payload && typeof payload.toJSON === 'function') {
    throw new Error('Expected an event payload object');
  }
}

function key(row: Due) {
  return [row.eventId, row.listener, row.destination, row.configRevision, row.attempts, row.state, row.dueAt] as const;
}

/** All writes join the caller's transaction, including settlement alongside the local effect. */
export class DomainEventsStore {
  constructor(private readonly conn: SqlConnection, private readonly blobs: BlobStore) {}

  private requireTransaction(): void {
    if (!this.conn.db.isTransaction) throw new Error('Domain event writes require a transaction');
  }

  private encode(fact: Fact) {
    const { payload } = fact;
    checkPayload(payload);
    // Wrap application data only when scope needs disambiguating from an ordinary payload field.
    const scoped = 'scope' in fact || Object.hasOwn(payload, 'scope');
    const json = JSON.stringify(scoped ? { scope: 'scope' in fact ? fact.scope : null, payload } : payload);
    const bytes = Buffer.byteLength(json);
    if (bytes > MAX_PAYLOAD_BYTES) throw new RangeError('Event payload exceeds 1 MiB');
    return { json, bytes };
  }

  /** Keep the checked file pinned around the caller's entire synchronous transaction. */
  withPrepared<T>(
    fact: Fact,
    source: SourceRevision,
    work: (record: (destinations: readonly Destination[]) => string, hash: string | null) => T,
  ): T {
    if (this.conn.db.isTransaction) throw new Error('Prepare events before opening a transaction');
    const snapshot = { ...fact };
    const { json, bytes } = this.encode(snapshot);
    const { expected } = source;
    const staged = bytes > INLINE_BYTES ? this.blobs.stage(json) : null;
    const hash = staged?.hash ?? null;
    let active = true;
    try {
      return work(destinations => {
        this.requireTransaction();
        if (!active) throw new Error('Expired event preparation');
        if (source.current() !== expected) throw new Error('Stale event source revision');
        return this.insert(snapshot, destinations, staged ? '{}' : json, hash);
      }, hash);
    } finally {
      active = false;
      staged?.release();
    }
  }

  record(fact: Fact, destinations: readonly Destination[]): string {
    this.requireTransaction();
    const { json, bytes } = this.encode(fact);
    if (bytes > INLINE_BYTES) throw new Error('Prepare overflow events before opening a transaction');
    return this.insert(fact, destinations, json, null);
  }

  /** Destinations are the enabled subscriptions at capture time. Replay never re-subscribes. */
  private insert(fact: Fact, destinations: readonly Destination[], inline: string, hash: string | null): string {
    const { kind, subject, occurrence, occurredAt, schemaVersion } = fact;
    const { subscribers } = eventPolicy(fact);
    if (destinations.some(d => !subscribers.includes(d.listener))) throw new Error('Invalid event subscriber');
    const eventId = createHash('sha256').update(JSON.stringify([kind, subject, occurrence])).digest('hex');
    const result = this.conn.prepare(`INSERT INTO domain_events
      (event_id, kind, subject, occurrence, occurred_at, schema_version, payload_json, blob_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind, subject, occurrence) DO NOTHING`)
      .run(eventId, kind, subject, occurrence, occurredAt, schemaVersion, inline, hash);
    if (!result.changes) {
      const same = this.conn.prepare(`SELECT 1 FROM domain_events WHERE event_id = ? AND occurred_at = ?
        AND schema_version = ? AND payload_json = ? AND blob_hash IS ?`).get(eventId, occurredAt, schemaVersion, inline, hash);
      if (!same) throw new Error('Conflicting event occurrence');
      return eventId;
    }
    if (destinations.length) {
      this.conn.prepare(`INSERT INTO event_deliveries (event_id, listener, destination, config_revision, due_at)
        SELECT ?, value ->> 'listener', value ->> 'destination', value ->> 'configRevision', ? FROM json_each(?)`)
        .run(eventId, occurredAt, JSON.stringify(destinations));
    }
    this.conn.changed('domain_events', eventId);
    return eventId;
  }

  read(eventId: string): Fact | null {
    const row = this.conn.prepare(`SELECT kind, subject, occurrence, occurred_at AS occurredAt, schema_version AS schemaVersion,
      payload_json AS json, blob_hash AS hash FROM domain_events WHERE event_id = ?`).get(eventId) as
      (Omit<Fact, 'payload'> & { json: string; hash: string | null }) | undefined;
    if (!row) return null;
    const { json, hash, ...fields } = row;
    const body = JSON.parse(hash ? this.blobs.read(hash) : json) as Record<string, unknown>;
    const fact = {
      ...fields, payload: 'scope' in body ? body.payload : body,
      ...(body.scope == null ? {} : { scope: body.scope }),
    } as Fact;
    eventPolicy(fact);
    checkPayload(fact.payload);
    return fact;
  }

  nextDue(): number | null {
    const row = this.conn.prepare(`SELECT due_at FROM event_deliveries WHERE ${ACTIVE} AND due_at >= 0
      ORDER BY due_at LIMIT 1`).get();
    return row ? Number(row.due_at) : null;
  }

  due(listener: Listener, now: number): Due[] {
    return this.conn.prepare(`SELECT event_id AS eventId, listener, destination, config_revision AS configRevision,
      attempts, state, due_at AS dueAt FROM event_deliveries WHERE listener = ? AND ${ACTIVE} AND due_at <= ?
      ORDER BY due_at, event_id, destination LIMIT ${PAGE}`).all(listener, now) as unknown as Due[];
  }

  /** A missing revision means the destination was removed. Expiry consumes the failed attempt. */
  claim(row: Due, now: number, currentRevision: number | null): Receipt | null {
    this.requireTransaction();
    if (row.dueAt > now) return null;
    if (currentRevision !== row.configRevision) {
      this.finish(row, now, 'skipped', 'Configuration changed');
      return null;
    }
    if (row.state === 'claimed') {
      this.finish(row, now, 'retry', 'Claim expired');
      return null;
    }
    const dueAt = now + 30_000;
    const result = this.conn.prepare(`UPDATE event_deliveries SET state = 'claimed', attempts = attempts + 1,
      due_at = ?, reason = NULL WHERE ${MATCH}`).run(dueAt, ...key(row));
    if (!result.changes) return null;
    return { eventId: row.eventId, listener: row.listener, destination: row.destination,
      configRevision: row.configRevision, attempts: row.attempts + 1, dueAt };
  }

  /** Throw on a lost lease so any local effect in this transaction rolls back too. */
  settle(claim: Receipt, now: number, outcome: Outcome): void {
    this.requireTransaction();
    const reasons = { delivered: null, skipped: 'Guard refused', deferred: 'Destination busy', retry: 'Temporary failure', dead: 'Permanent failure' };
    if (now >= claim.dueAt || !this.finish({ ...claim, state: 'claimed' }, now, outcome, reasons[outcome])) {
      throw new Error('Stale delivery claim');
    }
  }

  private finish(row: Due, now: number, outcome: Outcome, reason: string | null): boolean {
    if (outcome === 'deferred') {
      // Keep the lease deadline as the next wake so a busy destination cannot spin.
      return !!this.conn.prepare(`UPDATE event_deliveries SET state = 'pending', attempts = attempts - 1,
        reason = ? WHERE ${MATCH}`).run(reason, ...key(row)).changes;
    }
    const state = outcome === 'retry' ? (row.attempts >= 8 ? 'dead' : 'pending') : outcome;
    const due = state === 'pending' ? now + Math.min(900_000, 5000 * 2 ** (row.attempts - 1)) : null;
    return !!this.conn.prepare(`UPDATE event_deliveries SET state = ?, due_at = ?, terminal_at = ?, reason = ?
      WHERE ${MATCH}`).run(state, due, due === null ? now : null, reason, ...key(row)).changes;
  }

  /** Advance past retained rows too, so old blocked receipts cannot starve the next page. */
  prune(now: number, after: Cursor | null = null): { cursor: Cursor | null; candidates: string[] } {
    this.requireTransaction();
    const cutoff = now - 7 * DAY;
    const time = after?.occurredAt ?? 0;
    // Seek within a tied timestamp too. SQLite can start a tuple range at the first row of the tie.
    const page = this.conn.prepare(`SELECT occurred_at AS occurredAt, sequence FROM domain_events
      WHERE occurred_at = ? AND sequence > ? AND occurred_at <= ?
      UNION ALL SELECT occurred_at, sequence FROM domain_events WHERE occurred_at > ? AND occurred_at <= ?
      ORDER BY occurredAt, sequence LIMIT ${PAGE}`).all(time, after?.sequence ?? 0, cutoff, time, cutoff) as Cursor[];
    const end = page.at(-1);
    if (!end) return { cursor: null, candidates: [] };
    const deleted = this.conn.prepare(`DELETE FROM domain_events WHERE sequence IN
      (SELECT value FROM json_each(?)) AND NOT EXISTS (
        SELECT 1 FROM event_deliveries d WHERE d.event_id = domain_events.event_id
          AND (terminal_at IS NULL OR terminal_at > ? OR (state = 'dead' AND terminal_at > ?))
      ) RETURNING blob_hash`).all(JSON.stringify(page.map(row => row.sequence)), cutoff, now - 30 * DAY);
    // Pass these to sweepOrphanBlobs only after commit, even on the last page.
    const candidates = deleted.flatMap(row => typeof row.blob_hash === 'string' ? [row.blob_hash] : []);
    return { cursor: page.length === PAGE ? end : null, candidates };
  }
}
