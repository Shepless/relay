import type { IntegrationConnection } from '@relay-v3/contract';
import type { SqlConnection } from '../migrations/runner';
import { writeOne } from './write';

const TABLE = 'integration_connections';

/** What adding or editing a connection sets. `secret` left out keeps the stored one; null removes it. */
interface IntegrationConnectionInput {
  readonly id: string;
  readonly integrationKey: IntegrationConnection['integrationKey'];
  readonly label: string;
  readonly config: IntegrationConnection['config'];
  readonly secret?: SealedSecret | null;
}

/** A secret as the server sealed it with the host key: the bytes, the key's version and a masked hint for display. */
interface SealedSecret {
  readonly blob: Uint8Array;
  readonly keyVersion: number;
  readonly hint: string;
}

/** A connection with its sealed secret: only the server, about to unseal it, reads this. */
interface SecretRow {
  readonly id: string;
  readonly integrationKey: IntegrationConnection['integrationKey'];
  readonly label: string;
  readonly config: IntegrationConnection['config'];
  readonly secretBlob: Uint8Array | null;
  readonly keyVersion: number;
}

/** What a connection test found. */
interface TestOutcome {
  readonly status: Exclude<IntegrationConnection['status'], 'untested'>;
  readonly error: string | null;
}

type Row = Omit<IntegrationConnection, 'config' | 'hasSecret'> & { configJson: string; hasSecret: number };

// Never selects `secret_blob`: whether one is held is all a reader learns.
const SELECT = `SELECT id, integration_key AS integrationKey, label, config_json AS configJson, secret_blob IS NOT NULL AS hasSecret,
  secret_hint AS secretHint, status, last_tested_at AS lastTestedAt, last_error AS lastError, created_at AS createdAt,
  updated_at AS updatedAt FROM integration_connections`;

function connectionOf(row: Row): IntegrationConnection {
  const { configJson, hasSecret, ...rest } = row;
  return { ...rest, config: JSON.parse(configJson) as IntegrationConnection['config'], hasSecret: hasSecret === 1 };
}

/** The `integration_connections` table: the host's connections to external integrations. */
export class IntegrationsStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every connection, in label order, in one query. */
  list(): IntegrationConnection[] {
    return (this.conn.prepare(`${SELECT} ORDER BY label, id`).all() as unknown as Row[]).map(connectionOf);
  }

  get(id: string): IntegrationConnection | undefined {
    const row = this.conn.prepare(`${SELECT} WHERE id = ?`).get(id) as unknown as Row | undefined;
    return row && connectionOf(row);
  }

  /** The connection `id` with its sealed secret, for the server to unseal; undefined when there is none. */
  secretRow(id: string): SecretRow | undefined {
    const row = this.conn
      .prepare(`SELECT id, integration_key AS integrationKey, label, config_json AS configJson, secret_blob AS secretBlob,
        key_version AS keyVersion FROM integration_connections WHERE id = ?`)
      .get(id) as unknown as (Omit<SecretRow, 'config'> & { configJson: string }) | undefined;
    if (!row) return undefined;
    const { configJson, ...rest } = row;
    return { ...rest, config: JSON.parse(configJson) as SecretRow['config'] };
  }

  /**
   * Adds the connection or edits its label, config and (when given) secret. Any edit makes it untested again: what
   * was tested is no longer what is stored.
   */
  save(input: IntegrationConnectionInput): void {
    const { id, integrationKey, label, config, secret } = input;
    const keepSecret = secret === undefined ? 1 : 0;
    writeOne(
      this.conn,
      TABLE,
      id,
      `INSERT INTO integration_connections (id, integration_key, label, config_json, secret_blob, secret_hint, key_version, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
      ON CONFLICT (id) DO UPDATE SET label = ?3, config_json = ?4,
        secret_blob = CASE WHEN ?9 = 1 THEN secret_blob ELSE ?5 END,
        secret_hint = CASE WHEN ?9 = 1 THEN secret_hint ELSE ?6 END,
        key_version = CASE WHEN ?9 = 1 THEN key_version ELSE ?7 END,
        status = 'untested', last_tested_at = NULL, last_error = NULL, updated_at = ?8`,
      id,
      integrationKey,
      label,
      JSON.stringify(config),
      secret?.blob ?? null,
      secret?.hint ?? null,
      secret?.keyVersion ?? 1,
      this.now(),
      keepSecret,
    );
  }

  /** Records what a test of the connection found; false when there is no such connection. */
  recordTest(id: string, outcome: TestOutcome): boolean {
    return writeOne(
      this.conn,
      TABLE,
      id,
      'UPDATE integration_connections SET status = ?1, last_error = ?2, last_tested_at = ?3, updated_at = ?3 WHERE id = ?4',
      outcome.status,
      outcome.error,
      this.now(),
      id,
    );
  }

  /**
   * Removes the connection; the self-update stops using it (`ON DELETE SET NULL`), so the settings row is announced
   * too. False when there was no such connection.
   */
  remove(id: string): boolean {
    return this.conn.transaction(() => {
      const usedForUpdates = this.conn.prepare('SELECT 1 FROM settings WHERE update_connection_id = ?').get(id) !== undefined;
      const removed = Number(this.conn.prepare('DELETE FROM integration_connections WHERE id = ?').run(id).changes) > 0;
      if (removed) this.conn.changed(TABLE, id);
      if (usedForUpdates) this.conn.changed('settings', 1);
      return removed;
    });
  }
}
