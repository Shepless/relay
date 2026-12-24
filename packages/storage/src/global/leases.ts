import type { SqlConnection } from '../migrations/runner';
import type { IdRow } from './write';

/** A request for one slot of `scope`, which holds at most `capacity` live leases across the host. */
interface LeaseRequest {
  readonly scope: string;
  /** Who holds the slot, unique within its scope (an engine, a dispatch). */
  readonly holder: string;
  readonly projectId: string;
  readonly capacity: number;
  /** How long the lease lives unless acquired again; a holder that stops renewing loses its slot. */
  readonly ttlMs: number;
}

/**
 * The `concurrency_leases` table: host-wide caps on concurrent work. Each acquire, renewal and release runs in one
 * `BEGIN IMMEDIATE` transaction, so two callers can never both take the last slot. Expiry is by the store's clock:
 * a lease past `expires_at` holds nothing and is cleared by the next acquire in its scope.
 */
export class Leases {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Takes a slot, or renews the one `holder` already has; false when the scope is at capacity. */
  acquire(request: LeaseRequest): boolean {
    const { scope, holder, projectId, capacity, ttlMs } = request;
    if (!(ttlMs > 0)) throw new RangeError(`A lease must live for some time; ttlMs was ${ttlMs}`);
    return this.conn.transaction(() => {
      const now = this.now();
      this.clearExpired(scope, now);
      const renewed = this.conn
        .prepare('UPDATE concurrency_leases SET expires_at = ? WHERE scope = ? AND holder = ? RETURNING id')
        .get(now + ttlMs, scope, holder) as IdRow | undefined;
      if (renewed) {
        this.conn.changed('concurrency_leases', renewed.id);
        return true;
      }
      const { live } = this.conn.prepare('SELECT count(*) AS live FROM concurrency_leases WHERE scope = ?').get(scope) as { live: number };
      if (live >= capacity) return false;
      const taken = this.conn
        .prepare('INSERT INTO concurrency_leases (scope, holder, project_id, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
        .get(scope, holder, projectId, now, now + ttlMs) as IdRow;
      this.conn.changed('concurrency_leases', taken.id);
      return true;
    });
  }

  /**
   * Extends `holder`'s live lease by `ttlMs` from now; false when it has lapsed (or never was), so the holder learns
   * its slot is gone instead of quietly taking a new one past the scope's cap.
   */
  renew(scope: string, holder: string, ttlMs: number): boolean {
    if (!(ttlMs > 0)) throw new RangeError(`A lease must live for some time; ttlMs was ${ttlMs}`);
    return this.conn.transaction(() => {
      const now = this.now();
      const renewed = this.conn
        .prepare('UPDATE concurrency_leases SET expires_at = ? WHERE scope = ? AND holder = ? AND expires_at > ? RETURNING id')
        .get(now + ttlMs, scope, holder, now) as IdRow | undefined;
      if (renewed) this.conn.changed('concurrency_leases', renewed.id);
      return renewed !== undefined;
    });
  }

  /** Gives the slot back; true when `holder` had a live one (a lapsed lease held nothing to give back). */
  release(scope: string, holder: string): boolean {
    return this.conn.transaction(() => {
      this.clearExpired(scope, this.now());
      const released = this.conn.prepare('DELETE FROM concurrency_leases WHERE scope = ? AND holder = ? RETURNING id').get(scope, holder) as
        | IdRow
        | undefined;
      if (released) this.conn.changed('concurrency_leases', released.id);
      return released !== undefined;
    });
  }

  /** Drops every lease, live or not: at server boot, all of them belong to an instance that is gone. */
  purgeAll(): void {
    this.conn.transaction(() => {
      const purged = this.conn.prepare('DELETE FROM concurrency_leases RETURNING id').all() as IdRow[];
      for (const { id } of purged) this.conn.changed('concurrency_leases', id);
    });
  }

  /** How many live leases of `scope` each project holds now; a project holding none is absent. */
  liveByProject(scope: string): Map<string, number> {
    const rows = this.conn
      .prepare('SELECT project_id AS projectId, count(*) AS live FROM concurrency_leases WHERE scope = ? AND expires_at > ? GROUP BY project_id')
      .all(scope, this.now()) as { projectId: string; live: number }[];
    return new Map(rows.map(({ projectId, live }) => [projectId, live]));
  }

  private clearExpired(scope: string, now: number): void {
    const expired = this.conn.prepare('DELETE FROM concurrency_leases WHERE scope = ? AND expires_at <= ? RETURNING id').all(scope, now) as IdRow[];
    for (const { id } of expired) this.conn.changed('concurrency_leases', id);
  }
}
