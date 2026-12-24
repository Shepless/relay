import type { McpRoleScope, McpServer } from '@relay-v3/contract';
import type { SQLInputValue } from 'node:sqlite';
import { groupBy } from '../group-by';
import type { SqlConnection } from '../migrations/runner';
import { flag, writeOne } from './write';

const SERVERS = 'mcp_servers';
const SECRETS = 'mcp_server_secrets';
const OAUTH = 'mcp_oauth';
const BINDINGS = 'project_mcp_servers';

/** A value as the server sealed it with the host key: the bytes, the key's version and a masked hint for display. */
interface SealedValue {
  readonly blob: Uint8Array;
  readonly keyVersion: number;
  readonly hint: string;
}

/** One header or env row. `secret` left out keeps the stored value (and only updates `sealed`); there must be one. */
interface EntryInput {
  readonly kind: 'header' | 'env';
  readonly key: string;
  readonly sealed: boolean;
  readonly secret?: SealedValue;
}

/** What adding or editing a server sets; `entries` is the complete set, so a stored row not listed is removed. */
interface McpServerInput {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly transport: McpServer['transport'];
  readonly url: string | null;
  readonly authMode: McpServer['authMode'];
  readonly command: string | null;
  readonly args: readonly string[];
  readonly defaultScope: McpRoleScope;
  readonly entries: readonly EntryInput[];
  /** Forgets the sign-in (its state and OAuth values) as part of the same write. */
  readonly clearOauth?: boolean;
}

/** What a probe of the server found; `httpKind` null keeps the stored flavour. */
interface TestOutcome {
  readonly status: 'connected' | 'error';
  readonly toolCount: number | null;
  readonly toolNames: readonly string[];
  readonly httpKind: McpServer['httpKind'] | null;
  readonly error: string | null;
}

/** The OAuth discovery and sign-in state kept beside a server. */
interface OauthMeta {
  readonly status: 'connected' | 'auth_required' | 'error';
  readonly issuer: string | null;
  readonly authorizationEndpoint: string | null;
  readonly tokenEndpoint: string | null;
  readonly registrationEndpoint: string | null;
  readonly resource: string | null;
  readonly clientId: string | null;
  readonly clientRegistration: 'dynamic' | 'manual' | null;
  readonly redirectUri: string | null;
  readonly scope: string | null;
  /** When the owner last signed in interactively; unlike `obtainedAt`, a background token rotation leaves it alone. */
  readonly grantedAt: number | null;
  readonly obtainedAt: number | null;
  readonly expiresAt: number | null;
  readonly lastError: string | null;
}

type OauthTokenKey = 'access_token' | 'refresh_token' | 'client_secret';

interface OauthToken {
  readonly key: OauthTokenKey;
  readonly secret: SealedValue;
}

/** A sealed row with its bytes: only the server, about to unseal it, reads this. */
interface SecretRow {
  readonly kind: 'header' | 'env' | 'oauth';
  readonly key: string;
  readonly blob: Uint8Array;
  readonly keyVersion: number;
  readonly hint: string;
  readonly sealed: boolean;
}

/** A server enabled for a project and what an engine needs to resolve it, before unsealing. */
interface ResolvableServer {
  readonly id: string;
  readonly slug: string;
  readonly transport: McpServer['transport'];
  readonly url: string | null;
  readonly httpKind: McpServer['httpKind'];
  readonly authMode: McpServer['authMode'];
  readonly command: string | null;
  readonly args: string[];
  readonly scope: McpRoleScope;
  readonly secrets: SecretRow[];
}

type ServerRow = Omit<McpServer, 'args' | 'entries' | 'oauth' | 'toolNames'> & { argsJson: string; toolNamesJson: string };
type SecretMeta = { serverId: string; kind: 'header' | 'env' | 'oauth'; key: string; hint: string; sealed: number };
type OauthRow = Omit<NonNullable<McpServer['oauth']>, 'hasClientSecret'> & { serverId: string };
type SecretFullRow = Omit<SecretRow, 'sealed'> & { serverId: string; sealed: number };

// Never selects `secret_blob`: readers learn only whether a value is held and its hint.
const SERVER_SELECT = `SELECT s.id, s.name, s.slug, s.transport, s.url, s.http_kind AS httpKind, s.auth_mode AS authMode, s.command,
  s.args_json AS argsJson, s.default_scope AS defaultScope, s.status, s.tool_count AS toolCount, s.tool_names_json AS toolNamesJson,
  s.last_tested_at AS lastTestedAt, s.last_error AS lastError, COUNT(b.server_id) AS usedByProjects, s.created_at AS createdAt,
  s.updated_at AS updatedAt FROM mcp_servers s LEFT JOIN project_mcp_servers b ON b.server_id = s.id`;
const SECRET_META_SELECT = 'SELECT server_id AS serverId, kind, key, secret_hint AS hint, sealed FROM mcp_server_secrets';
const OAUTH_SELECT = `SELECT server_id AS serverId, auth_status AS status, client_id AS clientId, client_registration AS clientRegistration,
  scope, expires_at AS expiresAt, last_error AS lastError FROM mcp_oauth`;
const SECRET_FULL_SELECT = `SELECT server_id AS serverId, kind, key, secret_blob AS blob, key_version AS keyVersion, secret_hint AS hint, sealed
  FROM mcp_server_secrets`;

// Who an agent can attach now: not failed, and signed in when OAuth. Callers join `mcp_oauth o` on `o.server_id = s.id`.
const ATTACHABLE = "s.status <> 'error' AND (s.auth_mode <> 'oauth' OR o.auth_status = 'connected')";

const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(', ');

function secretOf(row: SecretFullRow): SecretRow {
  return { kind: row.kind, key: row.key, blob: row.blob, keyVersion: row.keyVersion, hint: row.hint, sealed: row.sealed === 1 };
}

function assemble(rows: ServerRow[], secrets: SecretMeta[], oauth: OauthRow[]): McpServer[] {
  const entries = groupBy(secrets, (row) => row.serverId);
  const oauthById = new Map(oauth.map((row) => [row.serverId, row]));
  return rows.map(({ argsJson, toolNamesJson, ...row }) => {
    const mine = entries.get(row.id) ?? [];
    const state = oauthById.get(row.id);
    return {
      ...row,
      args: JSON.parse(argsJson) as string[],
      toolNames: JSON.parse(toolNamesJson) as string[],
      entries: mine
        .filter((entry): entry is SecretMeta & { kind: 'header' | 'env' } => entry.kind !== 'oauth')
        .map(({ kind, key, hint, sealed }) => ({ kind, key, hint, sealed: sealed === 1, value: null })),
      oauth: state
        ? {
            status: state.status, clientId: state.clientId, clientRegistration: state.clientRegistration,
            hasClientSecret: mine.some((entry) => entry.kind === 'oauth' && entry.key === 'client_secret'),
            scope: state.scope, expiresAt: state.expiresAt, lastError: state.lastError,
          }
        : null,
    };
  });
}

/** The `mcp_servers`, `mcp_server_secrets`, `mcp_oauth` and `project_mcp_servers` tables: external MCP servers and each project's opt-in. */
export class McpServersStore {
  constructor(
    private readonly conn: SqlConnection,
    private readonly now: () => number,
  ) {}

  /** Every server, by name, in three queries however many there are. */
  list(): McpServer[] {
    return this.load();
  }

  get(id: string): McpServer | undefined {
    return this.load(id)[0];
  }

  private load(id?: string): McpServer[] {
    const scoped = id === undefined;
    const params = scoped ? [] : [id];
    const rows = this.conn.prepare(`${SERVER_SELECT}${scoped ? '' : ' WHERE s.id = ?'} GROUP BY s.id ORDER BY s.name, s.id`).all(...params) as unknown as ServerRow[];
    if (rows.length === 0) return [];
    const where = scoped ? '' : ' WHERE server_id = ?';
    const secrets = this.conn.prepare(`${SECRET_META_SELECT}${where} ORDER BY server_id, kind, key`).all(...params) as unknown as SecretMeta[];
    const oauth = this.conn.prepare(`${OAUTH_SELECT}${where}`).all(...params) as unknown as OauthRow[];
    return assemble(rows, secrets, oauth);
  }

  /**
   * Adds the server or edits it and makes its entries match `input.entries`. A change to what is probed (URL, command,
   * args, auth mode or any value) makes it untested again: what was tested is no longer what is stored. Throws, rolling
   * everything back, when an entry without a new value has none stored.
   */
  save(input: McpServerInput): void {
    this.conn.transaction(() => {
      if (input.clearOauth) this.dropOauth(input.id);
      const stored = this.conn.prepare('SELECT url, command, args_json AS argsJson, auth_mode AS authMode FROM mcp_servers WHERE id = ?').get(input.id) as unknown as
        | { url: string | null; command: string | null; argsJson: string; authMode: string }
        | undefined;
      const args = JSON.stringify(input.args);
      const wanted = new Set(input.entries.map((entry) => `${entry.kind}\0${entry.key}`));
      const existing = this.conn.prepare("SELECT kind, key FROM mcp_server_secrets WHERE server_id = ? AND kind <> 'oauth'").all(input.id) as unknown as { kind: string; key: string }[];
      const removed = existing.filter((row) => !wanted.has(`${row.kind}\0${row.key}`));
      const reset =
        !stored || stored.url !== input.url || stored.command !== input.command || stored.argsJson !== args || stored.authMode !== input.authMode ||
        removed.length > 0 || input.entries.some((entry) => entry.secret);
      const at = this.now();
      this.upsertServer(input, args, reset, at);
      for (const row of removed) this.conn.prepare('DELETE FROM mcp_server_secrets WHERE server_id = ? AND kind = ? AND key = ?').run(input.id, row.kind, row.key);
      for (const entry of input.entries) this.writeEntry(input.id, entry, at);
      this.conn.changed(SERVERS, input.id);
      if (removed.length > 0 || input.entries.length > 0) this.conn.changed(SECRETS, input.id);
    });
  }

  private upsertServer(input: McpServerInput, args: string, reset: boolean, at: number): void {
    this.conn
      .prepare(
        `INSERT INTO mcp_servers (id, name, slug, transport, url, auth_mode, command, args_json, default_scope, created_at, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
        ON CONFLICT (id) DO UPDATE SET name = ?2, slug = ?3, transport = ?4, url = ?5, auth_mode = ?6, command = ?7, args_json = ?8,
          default_scope = ?9, updated_at = ?10,
          http_kind = CASE WHEN ?11 = 1 THEN 'http' ELSE http_kind END,
          status = CASE WHEN ?11 = 1 THEN 'untested' ELSE status END,
          tool_count = CASE WHEN ?11 = 1 THEN NULL ELSE tool_count END,
          tool_names_json = CASE WHEN ?11 = 1 THEN '[]' ELSE tool_names_json END,
          last_tested_at = CASE WHEN ?11 = 1 THEN NULL ELSE last_tested_at END,
          last_error = CASE WHEN ?11 = 1 THEN NULL ELSE last_error END`,
      )
      .run(input.id, input.name, input.slug, input.transport, input.url, input.authMode, input.command, args, input.defaultScope, at, flag(reset));
  }

  private writeEntry(serverId: string, { kind, key, sealed, secret }: { kind: SecretRow['kind']; key: string; sealed: boolean; secret?: SealedValue }, at: number): void {
    if (!secret) {
      const kept = this.conn
        .prepare(
          `UPDATE mcp_server_secrets SET sealed = ?1, updated_at = CASE WHEN sealed = ?1 THEN updated_at ELSE ?2 END
          WHERE server_id = ?3 AND kind = ?4 AND key = ?5`,
        )
        .run(flag(sealed), at, serverId, kind, key);
      if (Number(kept.changes) === 0) throw new Error(`no stored value to keep for ${kind} ${key}`);
      return;
    }
    this.conn
      .prepare(
        `INSERT INTO mcp_server_secrets (server_id, kind, key, secret_blob, secret_hint, sealed, key_version, created_at, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
        ON CONFLICT (server_id, kind, key) DO UPDATE SET secret_blob = ?4, secret_hint = ?5, sealed = ?6, key_version = ?7, updated_at = ?8`,
      )
      .run(serverId, kind, key, secret.blob, secret.hint, flag(sealed), secret.keyVersion, at);
  }

  /** Records what a probe found; false when there is no such server. */
  recordTest(id: string, outcome: TestOutcome): boolean {
    return writeOne(
      this.conn,
      SERVERS,
      id,
      `UPDATE mcp_servers SET status = ?1, tool_count = ?2, tool_names_json = ?3, http_kind = COALESCE(?4, http_kind), last_error = ?5,
        last_tested_at = ?6, updated_at = ?6 WHERE id = ?7`,
      outcome.status,
      outcome.toolCount,
      JSON.stringify(outcome.toolNames),
      outcome.httpKind,
      outcome.error,
      this.now(),
      id,
    );
  }

  /** Removes the server; its values, OAuth state and every project's opt-in go with it, and each such project is announced. False when there was none. */
  remove(id: string): boolean {
    return this.conn.transaction(() => {
      const projects = this.conn.prepare('SELECT project_id AS projectId FROM project_mcp_servers WHERE server_id = ?').all(id) as unknown as { projectId: string }[];
      const removed = Number(this.conn.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id).changes) > 0;
      if (!removed) return false;
      this.conn.changed(SERVERS, id);
      for (const { projectId } of projects) this.conn.changed(BINDINGS, projectId);
      return true;
    });
  }

  /** Every header, env and OAuth row of the server with its sealed bytes; only the server, about to unseal them, calls this. */
  secretRows(id: string): SecretRow[] {
    return (this.conn.prepare(`${SECRET_FULL_SELECT} WHERE server_id = ? ORDER BY kind, key`).all(id) as unknown as SecretFullRow[]).map(secretOf);
  }

  /** The unlocked rows of every server, by server id, in one query however many there are. */
  unlockedRows(): Map<string, SecretRow[]> {
    const rows = this.conn.prepare(`${SECRET_FULL_SELECT} WHERE sealed = 0 ORDER BY server_id, kind, key`).all() as unknown as SecretFullRow[];
    return new Map([...groupBy(rows, (row) => row.serverId)].map(([serverId, mine]) => [serverId, mine.map(secretOf)]));
  }

  /** Stores the OAuth state and the given sealed tokens together: all of it or none. Other stored tokens stay unless listed in `drop`. */
  saveOauth(id: string, meta: OauthMeta, tokens: readonly OauthToken[], drop: readonly OauthTokenKey[] = []): void {
    this.conn.transaction(() => {
      const at = this.now();
      this.conn
        .prepare(
          `INSERT INTO mcp_oauth (server_id, auth_status, issuer, authorization_endpoint, token_endpoint, registration_endpoint, resource,
            client_id, client_registration, redirect_uri, scope, granted_at, obtained_at, expires_at, last_error, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
          ON CONFLICT (server_id) DO UPDATE SET auth_status = ?2, issuer = ?3, authorization_endpoint = ?4, token_endpoint = ?5,
            registration_endpoint = ?6, resource = ?7, client_id = ?8, client_registration = ?9, redirect_uri = ?10, scope = ?11,
            granted_at = ?12, obtained_at = ?13, expires_at = ?14, last_error = ?15, updated_at = ?16`,
        )
        .run(
          id, meta.status, meta.issuer, meta.authorizationEndpoint, meta.tokenEndpoint, meta.registrationEndpoint, meta.resource, meta.clientId,
          meta.clientRegistration, meta.redirectUri, meta.scope, meta.grantedAt, meta.obtainedAt, meta.expiresAt, meta.lastError, at,
        );
      for (const token of tokens) this.writeEntry(id, { kind: 'oauth', key: token.key, sealed: true, secret: token.secret }, at);
      let dropped = false;
      for (const key of drop) {
        if (Number(this.conn.prepare("DELETE FROM mcp_server_secrets WHERE server_id = ? AND kind = 'oauth' AND key = ?").run(id, key).changes) > 0) dropped = true;
      }
      this.conn.changed(OAUTH, id);
      if (tokens.length > 0 || dropped) this.conn.changed(SECRETS, id);
    });
  }

  /** The full sign-in state (endpoints, registration, expiry) that `saveOauth` writes; the public view omits the endpoints. */
  oauthMeta(id: string): OauthMeta | undefined {
    return this.conn
      .prepare(
        `SELECT auth_status AS status, issuer, authorization_endpoint AS authorizationEndpoint, token_endpoint AS tokenEndpoint,
          registration_endpoint AS registrationEndpoint, resource, client_id AS clientId, client_registration AS clientRegistration,
          redirect_uri AS redirectUri, scope, granted_at AS grantedAt, obtained_at AS obtainedAt, expires_at AS expiresAt, last_error AS lastError
        FROM mcp_oauth WHERE server_id = ?`,
      )
      .get(id) as unknown as OauthMeta | undefined;
  }

  /** Forgets the sign-in: its state and every OAuth value; false when there was none. */
  clearOauth(id: string): boolean {
    return this.conn.transaction(() => this.dropOauth(id));
  }

  /** `clearOauth`'s writes, for a caller already inside a transaction (they do not nest). */
  private dropOauth(id: string): boolean {
    const state = Number(this.conn.prepare('DELETE FROM mcp_oauth WHERE server_id = ?').run(id).changes) > 0;
    const values = Number(this.conn.prepare("DELETE FROM mcp_server_secrets WHERE server_id = ? AND kind = 'oauth'").run(id).changes) > 0;
    if (state) this.conn.changed(OAUTH, id);
    if (values) this.conn.changed(SECRETS, id);
    return state || values;
  }

  /** The servers the project has switched on, with their scope there. */
  bindings(projectId: string): { serverId: string; scope: McpRoleScope }[] {
    return this.conn.prepare('SELECT server_id AS serverId, scope FROM project_mcp_servers WHERE project_id = ? ORDER BY server_id').all(projectId) as unknown as {
      serverId: string;
      scope: McpRoleScope;
    }[];
  }

  /** Switches the server on for the project at `scope`, or off when `scope` is null. True when a row changed. */
  setBinding(projectId: string, serverId: string, scope: McpRoleScope | null): boolean {
    if (scope === null) return writeOne(this.conn, BINDINGS, projectId, 'DELETE FROM project_mcp_servers WHERE project_id = ? AND server_id = ?', projectId, serverId);
    return writeOne(
      this.conn,
      BINDINGS,
      projectId,
      `INSERT INTO project_mcp_servers (project_id, server_id, scope, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
      ON CONFLICT (project_id, server_id) DO UPDATE SET scope = ?3, updated_at = ?4`,
      projectId,
      serverId,
      scope,
      this.now(),
    );
  }

  /** What an engine is told of: the project's servers an agent can attach now (not failed, and signed in when OAuth), by slug. */
  enabledFor(projectId: string): { id: string; slug: string; scope: McpRoleScope }[] {
    return this.conn
      .prepare(
        `SELECT s.id, s.slug, b.scope FROM project_mcp_servers b JOIN mcp_servers s ON s.id = b.server_id
          LEFT JOIN mcp_oauth o ON o.server_id = s.id
        WHERE b.project_id = ? AND ${ATTACHABLE} ORDER BY s.slug`,
      )
      .all(projectId) as unknown as { id: string; slug: string; scope: McpRoleScope }[];
  }

  /**
   * Those of `ids` the project has switched on and an agent can attach now, with every sealed row, in two queries. Another
   * project's servers, and any that failed or lost their sign-in since the engine was told of them, never come back.
   */
  resolvable(projectId: string, ids: readonly string[]): ResolvableServer[] {
    if (ids.length === 0) return [];
    const params: SQLInputValue[] = [projectId, ...ids];
    const servers = this.conn
      .prepare(
        `SELECT s.id, s.slug, s.transport, s.url, s.http_kind AS httpKind, s.auth_mode AS authMode, s.command, s.args_json AS argsJson,
          b.scope FROM project_mcp_servers b JOIN mcp_servers s ON s.id = b.server_id LEFT JOIN mcp_oauth o ON o.server_id = s.id
        WHERE b.project_id = ? AND s.id IN (${placeholders(ids.length)}) AND ${ATTACHABLE} ORDER BY s.slug`,
      )
      .all(...params) as unknown as (Omit<ResolvableServer, 'args' | 'secrets'> & { argsJson: string })[];
    if (servers.length === 0) return [];
    const secrets = this.conn
      .prepare(`${SECRET_FULL_SELECT} WHERE server_id IN (${placeholders(servers.length)}) ORDER BY kind, key`)
      .all(...servers.map((server) => server.id)) as unknown as SecretFullRow[];
    const byServer = groupBy(secrets, (row) => row.serverId);
    return servers.map(({ argsJson, ...server }) => ({ ...server, args: JSON.parse(argsJson) as string[], secrets: (byServer.get(server.id) ?? []).map(secretOf) }));
  }
}
