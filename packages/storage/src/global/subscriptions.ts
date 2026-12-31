import {
  modelsFromOptions,
  quotaWindowsFor,
  subscriptionSecretKeyProblems,
  type LaunchConfig,
  type QuotaWindow,
  type Subscription,
  type SubscriptionSecretHint,
  type ToolBridge,
} from '@relay-v3/contract';
import { groupBy } from '../group-by';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

const TABLE = 'subscriptions';

/** What adding or editing a subscription sets; a sign-in command, version detail or tool bridge left out keeps what is stored (`mcp` for a new one). */
export interface SubscriptionInput {
  readonly id: string;
  readonly label: string;
  readonly providerKey: Subscription['providerKey'];
  readonly launch: LaunchConfig;
  readonly signInCommand?: string;
  readonly version?: Pick<Subscription['version'], 'packageName' | 'updateKind'>;
  readonly toolBridge?: ToolBridge;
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

/** A secret as the server sealed it with the host key: the bytes, the key's version and a masked hint for display. */
interface SealedSecret {
  readonly blob: Uint8Array;
  readonly keyVersion: number;
  readonly hint: string;
}

/** One sealed secret row: only the server, about to unseal it, reads this. */
interface SubscriptionSecretRow {
  readonly subscriptionId: string;
  readonly envKey: string;
  readonly secretBlob: Uint8Array;
  readonly keyVersion: number;
}

/** A sign-in that lapsed, and when. */
interface AuthLoss {
  readonly id: string;
  readonly label: string;
  readonly lostAt: number;
}

/** The built-in subscriptions, by runner: the one place what each is (its launch, sign-in and update path) is said. */
const BUILT_IN_SUBSCRIPTIONS: Readonly<Record<string, Omit<SubscriptionInput, 'id'>>> = {
  claude: {
    label: 'Claude Code', providerKey: 'claude', signInCommand: 'claude auth login',
    launch: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], env: {} },
    version: { packageName: '@agentclientprotocol/claude-agent-acp', updateKind: 'npm' },
  },
  agy: {
    label: 'Antigravity', providerKey: 'agy', signInCommand: 'agy acp --login',
    launch: { command: 'agy', args: ['acp'], env: {} },
    version: { packageName: 'agy', updateKind: 'cli' },
  },
  copilot: {
    label: 'GitHub Copilot', providerKey: 'copilot', signInCommand: 'gh auth login',
    launch: { command: 'npx', args: ['-y', '@github/copilot', '--acp'], env: {} },
    version: { packageName: '@github/copilot', updateKind: 'npm' },
  },
  codex: {
    label: 'Codex', providerKey: 'codex', signInCommand: 'codex login --device-auth',
    launch: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], env: {} },
    version: { packageName: '@agentclientprotocol/codex-acp', updateKind: 'npm' },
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
  toolBridge: ToolBridge;
}

interface WindowRow extends Omit<Required<QuotaWindow>, 'unlimited'> {
  subscriptionId: string;
  unlimited: number;
}

interface SecretHintRow extends SubscriptionSecretHint {
  subscriptionId: string;
}

const SELECT = `SELECT id, label, provider_key AS providerKey, launch_command AS command, launch_args_json AS argsJson,
  launch_env_json AS envJson, status, last_error AS lastError, last_probed_at AS lastProbedAt, signed_in AS signedIn,
  account_json AS accountJson, sign_in_command AS signInCommand, auth_methods_json AS authMethodsJson,
  capabilities_json AS capabilitiesJson, options_json AS optionsJson, version_current AS versionCurrent,
  version_available AS versionAvailable, version_package_name AS packageName, version_update_kind AS updateKind,
  version_trying AS trying, version_note_json AS noteJson, tool_bridge AS toolBridge FROM subscriptions`;

const SELECT_WINDOWS = `SELECT subscription_id AS subscriptionId, window_key AS id, label, scope, used_percent AS usedPercent,
  resets_at AS resetsAt, status, polled_at AS polledAt, used_value AS usedValue, limit_value AS limitValue, unit,
  unlimited, note FROM subscription_quota_windows`;

// Never selects `secret_blob`: readers learn only which keys are stored and their masked hints.
const SELECT_SECRET_HINTS = `SELECT subscription_id AS subscriptionId, env_key AS envKey, secret_hint AS hint,
  updated_at AS updatedAt FROM subscription_secrets`;

const SELECT_SECRET_ROWS = `SELECT subscription_id AS subscriptionId, env_key AS envKey, secret_blob AS secretBlob,
  key_version AS keyVersion FROM subscription_secrets`;

const UPSERT_SECRET = `INSERT INTO subscription_secrets
  (subscription_id, env_key, secret_blob, secret_hint, key_version, created_at, updated_at)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6 WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?1)
  ON CONFLICT (subscription_id, env_key) DO UPDATE SET secret_blob = excluded.secret_blob,
    secret_hint = excluded.secret_hint, key_version = excluded.key_version, updated_at = excluded.updated_at`;

const INSERT_WINDOW = `INSERT INTO subscription_quota_windows
  (subscription_id, window_key, label, scope, used_percent, resets_at, status, polled_at, used_value, limit_value, unit, unlimited, note)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// The SELECT's WHERE refuses a window of no subscription (and lets SQLite tell the upsert's ON CONFLICT from a join).
const UPSERT_WINDOW = `INSERT INTO subscription_quota_windows
  (subscription_id, window_key, label, scope, used_percent, resets_at, status, polled_at, used_value, limit_value, unit, unlimited, note)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM subscriptions WHERE id = ?)
  ON CONFLICT (subscription_id, window_key) DO UPDATE SET label = excluded.label, scope = excluded.scope,
    used_percent = excluded.used_percent, resets_at = excluded.resets_at, status = excluded.status, polled_at = excluded.polled_at,
    used_value = excluded.used_value, limit_value = excluded.limit_value, unit = excluded.unit, unlimited = excluded.unlimited,
    note = excluded.note`;

const parse = <T>(json: string): T => JSON.parse(json) as T;

function windowOf(row: WindowRow): QuotaWindow {
  const { id, label, scope, usedPercent, resetsAt, status, polledAt, usedValue, limitValue, unit, note } = row;
  return { id, label, scope, usedPercent, resetsAt, status, polledAt, usedValue, limitValue, unit, unlimited: row.unlimited === 1, note };
}

function secretHintOf(row: SecretHintRow): SubscriptionSecretHint {
  const { envKey, hint, updatedAt } = row;
  return { envKey, hint, updatedAt };
}

function subscriptionOf(row: SubscriptionRow, windows: readonly WindowRow[], secretHints: readonly SecretHintRow[]): Subscription {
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
      secretHints: secretHints.map(secretHintOf),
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
    toolBridge: row.toolBridge,
  };
}

const windowValues = (id: string, window: QuotaWindowInput, polledAt: number) =>
  [id, window.id, window.label, window.scope, window.usedPercent, window.resetsAt, window.status, window.polledAt ?? polledAt,
    window.usedValue ?? null, window.limitValue ?? null, window.unit ?? 'percent', window.unlimited === true ? 1 : 0, window.note ?? null] as const;

/** The `subscriptions` table and each subscription's child `subscription_quota_windows`. */
export class SubscriptionsStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every subscription with its windows and masked secret hints, in label order: three queries however many there are. */
  list(): Subscription[] {
    const rows = this.conn.prepare(`${SELECT} ORDER BY label, id`).all() as unknown as SubscriptionRow[];
    const windows = this.conn.prepare(`${SELECT_WINDOWS} ORDER BY subscription_id, label, window_key`).all() as unknown as WindowRow[];
    const hints = this.conn.prepare(`${SELECT_SECRET_HINTS} ORDER BY subscription_id, env_key`).all() as unknown as SecretHintRow[];
    const windowsByOwner = groupBy(windows, (window) => window.subscriptionId);
    const hintsByOwner = groupBy(hints, (hint) => hint.subscriptionId);
    return rows.map((row) => subscriptionOf(row, windowsByOwner.get(row.id) ?? [], hintsByOwner.get(row.id) ?? []));
  }

  /** The subscription `id`, found by its key and its children's indexes; undefined when there is none. */
  get(id: string): Subscription | undefined {
    const row = this.conn.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as SubscriptionRow | undefined;
    if (!row) return undefined;
    const windows = this.conn.prepare(`${SELECT_WINDOWS} WHERE subscription_id = ? ORDER BY label, window_key`).all(id) as unknown as WindowRow[];
    const hints = this.conn.prepare(`${SELECT_SECRET_HINTS} WHERE subscription_id = ? ORDER BY env_key`).all(id) as unknown as SecretHintRow[];
    return subscriptionOf(row, windows, hints);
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
        version_package_name, version_update_kind, tool_bridge, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, COALESCE(?9, 'own'), COALESCE(?12, 'mcp'), ?10, ?10)
      ON CONFLICT (id) DO UPDATE SET label = ?2, provider_key = ?3, launch_command = ?4, launch_args_json = ?5,
        launch_env_json = ?6, sign_in_command = COALESCE(?7, sign_in_command),
        version_package_name = CASE WHEN ?11 = 1 THEN ?8 ELSE version_package_name END,
        version_update_kind = COALESCE(?9, version_update_kind), tool_bridge = COALESCE(?12, tool_bridge), updated_at = ?10`).run(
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
        input.toolBridge ?? null,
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

  /**
   * Every subscription whose sign-in lapsed and is not yet restored, oldest first. The stamp follows `signed_in` going
   * from true to false, so a probe in flight (which changes only `status`) neither sets nor moves it.
   */
  authLosses(): AuthLoss[] {
    return this.conn
      .prepare('SELECT id, label, auth_lost_at AS lostAt FROM subscriptions WHERE auth_lost_at IS NOT NULL ORDER BY auth_lost_at, id')
      .all() as unknown as AuthLoss[];
  }

  /** What a probe of the subscription's tool found; true when the subscription exists. */
  recordProbe(id: string, probe: ProbeRecord): boolean {
    const now = this.now();
    return writeOne(
      this.conn,
      TABLE,
      id,
      `UPDATE subscriptions SET auth_lost_at = CASE WHEN ? = 1 THEN NULL WHEN signed_in = 1 THEN ? ELSE auth_lost_at END,
        status = ?, last_error = ?, last_probed_at = ?, signed_in = ?, account_json = ?,
        sign_in_command = ?, auth_methods_json = ?, capabilities_json = ?, options_json = ?,
        version_note_json = CASE WHEN COALESCE(?, version_current) IS NOT version_current
          AND json_type(version_note_json, '$.bad') = 'true' THEN NULL ELSE version_note_json END,
        version_current = COALESCE(?, version_current), updated_at = ? WHERE id = ?`,
      flag(probe.auth.signedIn),
      now,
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
   * Marks `id` as needing authentication and clears `signed_in`; false when absent. `clearAccount` is the owner signing
   * out: the account goes too, and nothing counts as lost. Without it, a signed-in subscription is stamped as lapsed.
   */
  markAuthRequired(id: string, lastError: string | null, clearAccount = false): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      `UPDATE subscriptions SET status = 'auth_required', signed_in = 0, last_error = ?1,
        auth_lost_at = CASE WHEN ?2 = 1 THEN NULL WHEN signed_in = 1 THEN ?3 ELSE auth_lost_at END,
        account_json = CASE WHEN ?2 = 1 THEN NULL ELSE account_json END, updated_at = ?3 WHERE id = ?4`,
      lastError,
      flag(clearAccount),
      this.now(),
      id,
    );
  }

  /** Stores or replaces one sealed secret for `subscriptionId`; throws on an unsafe env key, false when absent. */
  setSecret(subscriptionId: string, envKey: string, sealed: SealedSecret): boolean {
    const problems = subscriptionSecretKeyProblems(envKey);
    if (problems.length > 0) throw new Error(problems[0]);
    return writeOne(
      this.conn,
      TABLE,
      subscriptionId,
      UPSERT_SECRET,
      subscriptionId,
      envKey,
      sealed.blob,
      sealed.hint,
      sealed.keyVersion,
      this.now(),
    );
  }

  /** Removes one sealed secret from `subscriptionId`; false when none was stored. */
  clearSecret(subscriptionId: string, envKey: string): boolean {
    return writeOne(
      this.conn,
      TABLE,
      subscriptionId,
      'DELETE FROM subscription_secrets WHERE subscription_id = ? AND env_key = ?',
      subscriptionId,
      envKey,
    );
  }

  /** Removes every sealed secret of `subscriptionId`, returning how many were deleted. */
  clearAllSecrets(subscriptionId: string): number {
    return this.conn.transaction(() => {
      const removed = Number(this.conn.prepare('DELETE FROM subscription_secrets WHERE subscription_id = ?').run(subscriptionId).changes);
      if (removed > 0) this.conn.changed(TABLE, subscriptionId);
      return removed;
    });
  }

  /** Sealed secret rows for the server to unseal (all subscriptions, or one when `subscriptionId` is given). */
  listSecretRows(subscriptionId?: string): SubscriptionSecretRow[] {
    if (subscriptionId === undefined) {
      return this.conn.prepare(`${SELECT_SECRET_ROWS} ORDER BY subscription_id, env_key`).all() as unknown as SubscriptionSecretRow[];
    }
    return this.conn.prepare(`${SELECT_SECRET_ROWS} WHERE subscription_id = ? ORDER BY env_key`).all(subscriptionId) as unknown as SubscriptionSecretRow[];
  }

  /**
   * Puts `windows` (those its provider counts) in place of every window the subscription had, and its sign-in and
   * account metadata when given (`undefined` keeps the stored account; `null` clears it), in one transaction with one
   * change. False (and nothing written) when there is no such subscription.
   */
  replaceQuotaWindows(
    id: string,
    windows: readonly QuotaWindowInput[],
    polledAt: number,
    signedIn?: boolean,
    account?: Subscription['auth']['account'],
  ): boolean {
    return this.conn.transaction(() => {
      const touched = this.conn
        .prepare(`UPDATE subscriptions SET signed_in = COALESCE(?1, signed_in),
          auth_lost_at = CASE WHEN ?1 = 1 THEN NULL WHEN ?1 = 0 AND signed_in = 1 THEN ?4 ELSE auth_lost_at END,
          status = CASE WHEN ?1 = 0 THEN 'auth_required' WHEN ?1 = 1 AND status = 'auth_required' THEN 'ready' ELSE status END,
          account_json = CASE WHEN ?2 = 1 THEN ?3 ELSE account_json END,
          updated_at = ?4 WHERE id = ?5 RETURNING provider_key AS providerKey`)
        .get(
          signedIn === undefined ? null : flag(signedIn),
          flag(account !== undefined),
          account === undefined || account === null ? null : JSON.stringify(account),
          this.now(),
          id,
        ) as { providerKey: string } | undefined;
      if (!touched) return false;
      this.conn.prepare('DELETE FROM subscription_quota_windows WHERE subscription_id = ?').run(id);
      const insert = this.conn.prepare(INSERT_WINDOW);
      for (const window of quotaWindowsFor(touched.providerKey, windows)) insert.run(...windowValues(id, window, polledAt));
      this.conn.changed(TABLE, id);
      return true;
    });
  }

  /** Updates only the stored account metadata for `id` without touching quota windows or status; false when absent. */
  setAccount(id: string, account: Subscription['auth']['account']): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      'UPDATE subscriptions SET account_json = ?, updated_at = ? WHERE id = ?',
      account === null ? null : JSON.stringify(account),
      this.now(),
      id,
    );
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
