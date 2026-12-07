import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type RunnerKind, type Subscription } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

/** The usage the quota poller read for a subscription: its one window's fill and reset. */
type Usage = { readonly usedPercent: number; readonly resetsAt: number | null } | null;

interface SubscriptionRow {
  id: string;
  runner: RunnerKind;
  label: string;
  signedIn: number;
  usedPercent: number | null;
  resetsAt: number | null;
  polledAt: number | null;
}

/**
 * A `usage_limits` row in the canonical `Subscription` shape: its runner is its provider and the program it launches,
 * and its one usage reading is its one quota window. (Migration `004` replaces this table with `subscriptions`.)
 */
function subscriptionOf(row: SubscriptionRow): Subscription {
  const { id, runner, label, usedPercent, resetsAt, polledAt } = row;
  const window = { id: `${id}/usage`, label, scope: null, usedPercent: usedPercent ?? 0, resetsAt, status: null, polledAt: polledAt ?? 0 };
  return {
    id,
    label,
    providerKey: runner,
    launch: { command: runner, args: [], env: {} },
    status: 'ready',
    lastError: null,
    lastProbedAt: polledAt,
    auth: { signedIn: row.signedIn === 1, account: null, signInCommand: null, authMethods: [] },
    capabilities: EMPTY_CAPABILITIES,
    options: [],
    models: [],
    version: DEFAULT_VERSION,
    quotaWindows: usedPercent === null ? [] : [window],
  };
}

const SELECT = `SELECT id, runner, label, signed_in AS signedIn, used_percent AS usedPercent, resets_at AS resetsAt,
  polled_at AS polledAt FROM usage_limits`;

/** The `usage_limits` table: runner subscriptions and the usage the quota poller last read for each. */
export class UsageLimits {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  list(): Subscription[] {
    const rows = this.conn.prepare(`${SELECT} ORDER BY label, id`).all() as unknown as SubscriptionRow[];
    return rows.map(subscriptionOf);
  }

  /** The subscription `id`, or null when there is none. */
  get(id: string): Subscription | null {
    const row = this.conn.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as SubscriptionRow | undefined;
    return row ? subscriptionOf(row) : null;
  }

  /** Adds the subscription or renames it; its usage is left as it is. */
  save(subscription: { id: string; runner: RunnerKind; label: string }): void {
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
  recordUsage(id: string, signedIn: boolean, usage: Usage): boolean {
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
