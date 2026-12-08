import { modelsFromOptions, quotaWindowsFor, type LaunchConfig, type QuotaWindow, type Subscription } from '@relay-v3/contract';
import { groupBy } from '../group-by';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

const TABLE = 'subscriptions';

/** What adding or editing a subscription sets; a sign-in command or version detail left out keeps what is stored. */
export interface SubscriptionInput {
  readonly id: string;
  readonly label: string;
  readonly providerKey: Subscription['providerKey'];
  readonly launch: LaunchConfig;
  readonly signInCommand?: string;
  readonly version?: Pick<Subscription['version'], 'packageName' | 'updateKind'>;
}

/** What one probe of a subscription's tool found out. */
export interface ProbeRecord {
  readonly status: Subscription['status'];
  readonly lastError: string | null;
  readonly auth: Subscription['auth'];
  readonly capabilities: Subscription['capabilities'];
  readonly options: Subscription['options'];
  /** The tool's version when the probe could read it; null keeps the one stored. */
  readonly versionCurrent: string | null;
}

/**
 * One quota window as its provider reports it; `id` is its stable key within the subscription. `polledAt` is given
 * only for a reading older than the write (one carried over from v2); otherwise the write's own time is used.
 */
export type QuotaWindowInput = Omit<QuotaWindow, 'polledAt'> & { readonly polledAt?: number };

/** The built-in subscriptions, by runner: the one place what each is (its launch, sign-in and update path) is said. */
const BUILT_IN_SUBSCRIPTIONS: Readonly<Record<string, Omit<SubscriptionInput, 'id'>>> = {
  claude: {
    label: 'Claude Code', providerKey: 'claude', signInCommand: 'claude',
    launch: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], env: {} },
    version: { packageName: '@agentclientprotocol/claude-agent-acp', updateKind: 'npm' },
  },
  agy: {
    label: 'Antigravity', providerKey: 'agy', signInCommand: 'agy',
    launch: { command: 'agy', args: ['acp'], env: {} },
    version: { packageName: 'agy', updateKind: 'cli' },
  },
  codex: {
    label: 'Codex', providerKey: 'codex', signInCommand: 'codex login',
    launch: { command: 'npx', args: ['-y', '@zed-industries/codex-acp'], env: {} },
    version: { packageName: '@zed-industries/codex-acp', updateKind: 'npm' },
  },
};

/** The built-in subscription of `runner` under that id; undefined when the runner is not a built-in one. */
export function builtInSubscription(runner: string): SubscriptionInput | undefined {
  const subscription = Object.hasOwn(BUILT_IN_SUBSCRIPTIONS, runner) ? BUILT_IN_SUBSCRIPTIONS[runner] : undefined;
  return subscription && { id: runner, ...subscription };
}

interface SubscriptionRow {
  id: string;
  label: string;
  providerKey: string;
  command: string;
  argsJson: string;
  envJson: string;
  status: Subscription['status'];
  lastError: string | null;
  lastProbedAt: number | null;
  signedIn: number;
  accountJson: string | null;
  signInCommand: string | null;
  authMethodsJson: string;
  capabilitiesJson: string;
  optionsJson: string;
  versionCurrent: string | null;
  versionAvailable: string | null;
  packageName: string | null;
  updateKind: Subscription['version']['updateKind'];
  trying: string | null;
  noteJson: string | null;
}

interface WindowRow extends QuotaWindow {
  subscriptionId: string;
}

const SELECT = `SELECT id, label, provider_key AS providerKey, launch_command AS command, launch_args_json AS argsJson,
  launch_env_json AS envJson, status, last_error AS lastError, last_probed_at AS lastProbedAt, signed_in AS signedIn,
  account_json AS accountJson, sign_in_command AS signInCommand, auth_methods_json AS authMethodsJson,
  capabilities_json AS capabilitiesJson, options_json AS optionsJson, version_current AS versionCurrent,
  version_available AS versionAvailable, version_package_name AS packageName, version_update_kind AS updateKind,
  version_trying AS trying, version_note_json AS noteJson FROM subscriptions`;

const SELECT_WINDOWS = `SELECT subscription_id AS subscriptionId, window_key AS id, label, scope, used_percent AS usedPercent,
  resets_at AS resetsAt, status, polled_at AS polledAt FROM subscription_quota_windows`;

const INSERT_WINDOW = `INSERT INTO subscription_quota_windows
  (subscription_id, window_key, label, scope, used_percent, resets_at, status, polled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

// The SELECT's WHERE refuses a window of no subscription (and lets SQLite tell the upsert's ON CONFLICT from a join).
const UPSERT_WINDOW = `INSERT INTO subscription_quota_windows
  (subscription_id, window_key, label, scope, used_percent, resets_at, status, polled_at)
  SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)
  ON CONFLICT (subscription_id, window_key) DO UPDATE SET label = excluded.label, scope = excluded.scope,
    used_percent = excluded.used_percent, resets_at = excluded.resets_at, status = excluded.status, polled_at = excluded.polled_at`;

const parse = <T>(json: string): T => JSON.parse(json) as T;

function windowOf(row: WindowRow): QuotaWindow {
  const { id, label, scope, usedPercent, resetsAt, status, polledAt } = row;
  return { id, label, scope, usedPercent, resetsAt, status, polledAt };
}

function subscriptionOf(row: SubscriptionRow, windows: readonly WindowRow[]): Subscription {
  const options = parse<Subscription['options']>(row.optionsJson);
  return {
    id: row.id,
    label: row.label,
    providerKey: row.providerKey,
    launch: { command: row.command, args: parse(row.argsJson), env: parse(row.envJson) },
    status: row.status,
    lastError: row.lastError,
    lastProbedAt: row.lastProbedAt,
    auth: {
      signedIn: row.signedIn === 1,
      account: row.accountJson === null ? null : parse(row.accountJson),
      signInCommand: row.signInCommand,
      authMethods: parse(row.authMethodsJson),
    },
    capabilities: parse(row.capabilitiesJson),
    options,
    models: modelsFromOptions(options),
    version: {
      current: row.versionCurrent,
      available: row.versionAvailable,
      packageName: row.packageName,
      updateKind: row.updateKind,
      trying: row.trying,
      note: row.noteJson === null ? null : parse(row.noteJson),
    },
    quotaWindows: quotaWindowsFor(row.providerKey, windows).map(windowOf),
  };
}

const windowValues = (id: string, window: QuotaWindowInput, polledAt: number) =>
  [id, window.id, window.label, window.scope, window.usedPercent, window.resetsAt, window.status, window.polledAt ?? polledAt] as const;

/** The `subscriptions` table and each subscription's child `subscription_quota_windows`. */
export class SubscriptionsStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every subscription with its windows, in label order: two queries however many there are. */
  list(): Subscription[] {
    const rows = this.conn.prepare(`${SELECT} ORDER BY label, id`).all() as unknown as SubscriptionRow[];
    const windows = this.conn.prepare(`${SELECT_WINDOWS} ORDER BY subscription_id, label, window_key`).all() as unknown as WindowRow[];
    const byOwner = groupBy(windows, (window) => window.subscriptionId);
    return rows.map((row) => subscriptionOf(row, byOwner.get(row.id) ?? []));
  }

  /** The subscription `id`, found by its key and its windows' index; undefined when there is none. */
  get(id: string): Subscription | undefined {
    const row = this.conn.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as SubscriptionRow | undefined;
    if (!row) return undefined;
    const windows = this.conn.prepare(`${SELECT_WINDOWS} WHERE subscription_id = ? ORDER BY label, window_key`).all(id) as unknown as WindowRow[];
    return subscriptionOf(row, windows);
  }

  /** The built-in subscription of `providerKey`, as a new one of that provider starts; undefined for any other provider. */
  builtIn(providerKey: string): SubscriptionInput | undefined {
    return builtInSubscription(providerKey);
  }

  /**
   * Adds the subscription or edits its label, provider and launch; its probe results are kept, and its windows too, but
   * those its provider does not count (`quotaWindowsFor`), in one transaction.
   */
  save(input: SubscriptionInput): void {
    const { id, label, providerKey, launch } = input;
    this.conn.transaction(() => {
      this.conn.prepare(`INSERT INTO subscriptions (id, label, provider_key, launch_command, launch_args_json, launch_env_json, sign_in_command,
        version_package_name, version_update_kind, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, COALESCE(?9, 'own'), ?10, ?10)
      ON CONFLICT (id) DO UPDATE SET label = ?2, provider_key = ?3, launch_command = ?4, launch_args_json = ?5,
        launch_env_json = ?6, sign_in_command = COALESCE(?7, sign_in_command),
        version_package_name = CASE WHEN ?11 = 1 THEN ?8 ELSE version_package_name END,
        version_update_kind = COALESCE(?9, version_update_kind), updated_at = ?10`).run(
        id,
        label,
        providerKey,
        launch.command,
        JSON.stringify(launch.args),
        JSON.stringify(launch.env),
        input.signInCommand ?? null,
        input.version?.packageName ?? null,
        input.version?.updateKind ?? null,
        this.now(),
        flag(input.version !== undefined),
      );
      this.dropUncounted(id, providerKey);
      this.conn.changed(TABLE, id);
    });
  }

  /** Deletes the windows of `id` that `providerKey` does not count, such as a Claude window left on one edited to Antigravity. */
  private dropUncounted(id: string, providerKey: string): void {
    const stored = this.conn.prepare('SELECT window_key AS id, scope FROM subscription_quota_windows WHERE subscription_id = ?').all(id) as unknown as Pick<QuotaWindow, 'id' | 'scope'>[];
    const counted = new Set(quotaWindowsFor(providerKey, stored));
    const remove = this.conn.prepare('DELETE FROM subscription_quota_windows WHERE subscription_id = ? AND window_key = ?');
    for (const window of stored) if (!counted.has(window)) remove.run(id, window.id);
  }

  /** Moves the subscription to `status`; `trying` is the version an update is trying, cleared when not given. */
  setStatus(id: string, status: Subscription['status'], lastError: string | null = null, trying: string | null = null): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      'UPDATE subscriptions SET status = ?, last_error = ?, version_trying = ?, updated_at = ? WHERE id = ?',
      status,
      lastError,
      trying,
      this.now(),
      id,
    );
  }

  /** What a probe of the subscription's tool found; true when the subscription exists. */
  recordProbe(id: string, probe: ProbeRecord): boolean {
    const now = this.now();
    return writeOne(
      this.conn,
      TABLE,
      id,
      `UPDATE subscriptions SET status = ?, last_error = ?, last_probed_at = ?, signed_in = ?, account_json = ?,
        sign_in_command = ?, auth_methods_json = ?, capabilities_json = ?, options_json = ?,
        version_current = COALESCE(?, version_current), updated_at = ? WHERE id = ?`,
      probe.status,
      probe.lastError,
      now,
      flag(probe.auth.signedIn),
      probe.auth.account === null ? null : JSON.stringify(probe.auth.account),
      probe.auth.signInCommand,
      JSON.stringify(probe.auth.authMethods),
      JSON.stringify(probe.capabilities),
      JSON.stringify(probe.options),
      probe.versionCurrent,
      now,
      id,
    );
  }

  /** The tool's version facts and, after a successful probe-before-switch, the launch it switches to, in one write. */
  recordVersion(id: string, version: Subscription['version'], launch?: LaunchConfig): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      `UPDATE subscriptions SET version_current = ?, version_available = ?, version_package_name = ?, version_update_kind = ?,
        version_trying = ?, version_note_json = ?, launch_command = COALESCE(?, launch_command),
        launch_args_json = COALESCE(?, launch_args_json), launch_env_json = COALESCE(?, launch_env_json), updated_at = ?
      WHERE id = ?`,
      version.current,
      version.available,
      version.packageName,
      version.updateKind,
      version.trying,
      version.note === null ? null : JSON.stringify(version.note),
      launch?.command ?? null,
      launch === undefined ? null : JSON.stringify(launch.args),
      launch === undefined ? null : JSON.stringify(launch.env),
      this.now(),
      id,
    );
  }

  /**
   * Puts `windows` (those its provider counts) in place of every window the subscription had, and its sign-in when given, in one transaction with
   * one change. False (and nothing written) when there is no such subscription.
   */
  replaceQuotaWindows(id: string, windows: readonly QuotaWindowInput[], polledAt: number, signedIn?: boolean): boolean {
    return this.conn.transaction(() => {
      const touched = this.conn
        .prepare('UPDATE subscriptions SET signed_in = COALESCE(?, signed_in), updated_at = ? WHERE id = ? RETURNING provider_key AS providerKey')
        .get(signedIn === undefined ? null : flag(signedIn), this.now(), id) as { providerKey: string } | undefined;
      if (!touched) return false;
      this.conn.prepare('DELETE FROM subscription_quota_windows WHERE subscription_id = ?').run(id);
      const insert = this.conn.prepare(INSERT_WINDOW);
      for (const window of quotaWindowsFor(touched.providerKey, windows)) insert.run(...windowValues(id, window, polledAt));
      this.conn.changed(TABLE, id);
      return true;
    });
  }

  /** Adds or refreshes one window (a reading the tool pushed by itself); false when there is no such subscription. */
  upsertQuotaWindow(id: string, window: QuotaWindowInput, polledAt: number): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      UPSERT_WINDOW,
      ...windowValues(id, window, polledAt),
      id,
    );
  }

  /** Removes the subscription; its windows go with it through the foreign key. */
  remove(id: string): boolean {
    return writeOne(this.conn, TABLE, id, 'DELETE FROM subscriptions WHERE id = ?', id);
  }

  /**
   * Settles every subscription a crash left `probing` or `updating` (or mid-update), so no badge stays stuck: run once
   * when the server starts. Returns how many it settled.
   */
  resetTransientStates(): number {
    return this.conn.transaction(() => {
      const settled = Number(
        this.conn
          .prepare(`UPDATE subscriptions SET status = CASE WHEN last_error IS NOT NULL THEN 'error' ELSE 'ready' END, version_trying = NULL
            WHERE status IN ('probing', 'updating') OR version_trying IS NOT NULL`)
          .run().changes,
      );
      if (settled > 0) this.conn.changed(TABLE, '*');
      return settled;
    });
  }
}
