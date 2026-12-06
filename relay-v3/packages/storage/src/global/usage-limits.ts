import type { RpcOutput } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

/** One runner subscription and its usage, exactly as `global.subscriptions.list` answers it. */
type Subscription = RpcOutput<'global.subscriptions.list'>['subscriptions'][number];

interface SubscriptionRow {
  id: string;
  runner: Subscription['runner'];
  label: string;
  signedIn: number;
  usedPercent: number | null;
  resetsAt: number | null;
}

/** The `usage_limits` table: runner subscriptions and the usage the quota poller last read for each. */
export class UsageLimits {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  list(): Subscription[] {
    const rows = this.conn
      .prepare(`SELECT id, runner, label, signed_in AS signedIn, used_percent AS usedPercent, resets_at AS resetsAt
        FROM usage_limits ORDER BY label, id`)
      .all() as unknown as SubscriptionRow[];
    return rows.map(({ signedIn, usedPercent, resetsAt, ...rest }) => ({
      ...rest,
      signedIn: signedIn === 1,
      usage: usedPercent === null ? null : { usedPercent, resetsAt },
    }));
  }

  /** Adds the subscription or renames it; its usage is left as it is. */
  save(subscription: { id: string; runner: Subscription['runner']; label: string }): void {
    writeOne(
      this.conn,
      'usage_limits',
      subscription.id,
      `INSERT INTO usage_limits (id, runner, label) VALUES (?, ?, ?)
        ON CONFLICT (id) DO UPDATE SET label = excluded.label`,
      subscription.id,
      subscription.runner,
      subscription.label,
    );
  }

  /** What the quota poller read; `usage` null when it could not read any. True when the subscription exists. */
  recordUsage(id: string, signedIn: boolean, usage: Subscription['usage']): boolean {
    return writeOne(
      this.conn,
      'usage_limits',
      id,
      'UPDATE usage_limits SET signed_in = ?, used_percent = ?, resets_at = ?, polled_at = ? WHERE id = ?',
      flag(signedIn),
      usage?.usedPercent ?? null,
      usage?.resetsAt ?? null,
      this.now(),
      id,
    );
  }

  remove(id: string): boolean {
    return writeOne(this.conn, 'usage_limits', id, 'DELETE FROM usage_limits WHERE id = ?', id);
  }
}
