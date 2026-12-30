import type { SqlConnection } from '../migrations/runner';

const TABLE = 'host_access';
const DEFAULT_PORT = 4170;

/** How this host listens and authenticates remote browsers; the sealed blobs stay opaque to storage. */
export interface HostAccess {
  readonly listenMode: 'local' | 'network';
  readonly port: number;
  readonly authMode: 'local' | 'token' | 'cloudflare';
  readonly tokenBlob: Uint8Array | null;
  readonly tokenKeyVersion: number | null;
  readonly tokenHint: string | null;
  readonly tokenGeneration: number;
  readonly cookieSecretBlob: Uint8Array | null;
  readonly cookieSecretKeyVersion: number | null;
  readonly cfTeamDomain: string | null;
  readonly cfAudienceCsv: string | null;
  readonly cfAllowedEmailsCsv: string | null;
  readonly previewDomain: string | null;
  readonly publicUrl: string | null;
  readonly onboardingDismissedAt: number | null;
  readonly updatedAt: number;
}

/** Every field `save` may change; onboarding has its own method. */
export type HostAccessPatch = Partial<Omit<HostAccess, 'onboardingDismissedAt' | 'updatedAt'>>;

/** Each patchable field's column, a `Record` so a field added to {@link HostAccess} does not compile until it has one. */
const COLUMN: Record<keyof HostAccessPatch, string> = {
  listenMode: 'listen_mode',
  port: 'port',
  authMode: 'auth_mode',
  tokenBlob: 'token_blob',
  tokenKeyVersion: 'token_key_version',
  tokenHint: 'token_hint',
  tokenGeneration: 'token_generation',
  cookieSecretBlob: 'cookie_secret_blob',
  cookieSecretKeyVersion: 'cookie_secret_key_version',
  cfTeamDomain: 'cf_team_domain',
  cfAudienceCsv: 'cf_audience_csv',
  cfAllowedEmailsCsv: 'cf_allowed_emails_csv',
  previewDomain: 'preview_domain',
  publicUrl: 'public_url',
};
const FIELDS = Object.keys(COLUMN) as (keyof HostAccessPatch)[];

const SELECT = `SELECT ${FIELDS.map((field) => `${COLUMN[field]} AS ${field}`).join(', ')},
  onboarding_dismissed_at AS onboardingDismissedAt, updated_at AS updatedAt FROM ${TABLE} WHERE id = 1`;

/** The singleton `host_access` row, kept apart from `settings` so sealed secrets never reach an engine's snapshot. */
export class HostAccessStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  get(): HostAccess {
    return this.conn.prepare(SELECT).get() as unknown as HostAccess;
  }

  /** Applies the fields present in `patch` (null clears a nullable one); rejects a network listener without token or Cloudflare auth. */
  save(patch: HostAccessPatch): HostAccess {
    return this.conn.transaction(() => {
      const next = { ...this.get(), ...patch };
      if (next.listenMode === 'network' && next.authMode === 'local') throw new Error('A network listener needs token or Cloudflare authentication');
      const fields = FIELDS.filter((field) => field in patch);
      const assignments = [...fields.map((field) => `${COLUMN[field]} = ?`), 'updated_at = ?'];
      this.conn.prepare(`UPDATE ${TABLE} SET ${assignments.join(', ')} WHERE id = 1`).run(...fields.map((field) => next[field] ?? null), this.now());
      this.conn.changed(TABLE, 1);
      return this.get();
    });
  }

  /** Marks the first-run wizard done at `at`, epoch milliseconds. */
  dismissOnboarding(at: number): void {
    this.conn.transaction(() => {
      this.conn.prepare(`UPDATE ${TABLE} SET onboarding_dismissed_at = ?, updated_at = ? WHERE id = 1`).run(at, this.now());
      this.conn.changed(TABLE, 1);
    });
  }

  /** The local-only recovery hatch: loopback, no auth, token, cookie secret and Cloudflare config cleared. Preview domain, public URL and onboarding stay. */
  reset(): HostAccess {
    return this.save({
      listenMode: 'local',
      port: DEFAULT_PORT,
      authMode: 'local',
      tokenBlob: null,
      tokenKeyVersion: null,
      tokenHint: null,
      cookieSecretBlob: null,
      cookieSecretKeyVersion: null,
      cfTeamDomain: null,
      cfAudienceCsv: null,
      cfAllowedEmailsCsv: null,
    });
  }
}
