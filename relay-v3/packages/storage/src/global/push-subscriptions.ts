import type { SqlConnection } from '../migrations/runner';
import type { IdRow } from './write';

/** A browser's Web Push subscription: where to send and the keys to encrypt with. */
interface PushSubscription {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** The `push_subscriptions` table, keyed by endpoint. */
export class PushSubscriptions {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  list(): PushSubscription[] {
    return this.conn.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions ORDER BY id').all() as unknown as PushSubscription[];
  }

  /** Adds the subscription, or replaces the keys of one already held for its endpoint. */
  save(subscription: PushSubscription): void {
    this.conn.transaction(() => {
      const { id } = this.conn
        .prepare(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth RETURNING id`)
        .get(subscription.endpoint, subscription.p256dh, subscription.auth, this.now()) as IdRow;
      this.conn.changed('push_subscriptions', id);
    });
  }

  /** Drops a subscription the push service refused or the browser left; true when it was held. */
  remove(endpoint: string): boolean {
    return this.conn.transaction(() => {
      const removed = this.conn.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? RETURNING id').get(endpoint) as IdRow | undefined;
      if (removed) this.conn.changed('push_subscriptions', removed.id);
      return removed !== undefined;
    });
  }
}
