// Interactive MCP OAuth sign-in (start / finish / disconnect) and the single-flight token refresh every session spawn
// goes through. Pending sign-ins live only in memory: a restart mid-sign-in costs one more click and leaves nothing half-written.
import { isLoopbackUrl, oauthUrlProblem } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { CodedError } from '../ws/project-served';
import type { SecretBox } from '../control/secret-box';
import { guardedFetch } from './bounded-fetch';
import { authorizationUrl, discover, exchange, OAuthError, randomToken, refresh, register, type OAuthEndpoints } from './oauth-client';

const MAX_PENDING = 8;
const PENDING_TTL_MS = 10 * 60_000;

interface OAuthFlowDeps {
  /** Replaces the connect-time-guarded network fetch; tests inject a scripted one. */
  readonly fetch?: typeof fetch;
  readonly now: () => number;
  readonly random: (bytes: number) => Uint8Array;
}

type Meta = NonNullable<ReturnType<GlobalStore['mcpServers']['oauthMeta']>>;
type Registration = 'dynamic' | 'manual';

interface Pending {
  readonly serverId: string;
  readonly serverUrl: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly endpoints: OAuthEndpoints;
  readonly clientId: string;
  readonly registration: Registration;
  readonly expiresAt: number;
}

// The redirect origin is Relay's own (loopback in development), not something a remote server chose.
const originProblem = (value: string): string | null => {
  const problem = oauthUrlProblem(value, { allowLoopback: true });
  if (problem !== null) return problem;
  return new URL(value).origin === value ? null : 'redirectOrigin must be an origin: no path, query or fragment';
};

export class McpOAuth {
  private readonly pending = new Map<string, Pending>();
  private readonly refreshing = new Map<string, Promise<string | null>>();
  /** How many times each server was disconnected, so a token exchange a disconnect overtook saves nothing. */
  private readonly disconnects = new Map<string, number>();
  private readonly deps: OAuthFlowDeps;

  constructor(
    private readonly store: GlobalStore,
    private readonly box: SecretBox,
    deps: Partial<OAuthFlowDeps> = {},
  ) {
    this.deps = { now: Date.now, random: (bytes) => crypto.getRandomValues(new Uint8Array(bytes)), ...deps };
  }

  /** Network access for one server: loopback is reachable only when that server's own URL is on loopback. */
  private fetchDeps(mcpUrl: string): { fetch: typeof fetch } {
    return { fetch: this.deps.fetch ?? guardedFetch({ allowLoopback: isLoopbackUrl(mcpUrl) }) };
  }

  /** Begins a sign-in; the caller opens the returned URL in the owner's browser. A second start for a server replaces its first. */
  async start(serverId: string, redirectOrigin: string): Promise<{ authorizationUrl: string }> {
    const problem = originProblem(redirectOrigin);
    if (problem !== null) throw new CodedError('invalid', problem);
    const server = this.store.mcpServers.get(serverId);
    if (!server) throw new CodedError('notFound', 'That server no longer exists');
    if (server.transport !== 'http' || server.authMode !== 'oauth' || !server.url) throw new CodedError('invalid', 'This server does not use OAuth sign-in');
    this.assertCapacity(serverId);
    const redirectUri = new URL('/api/mcp/oauth/callback', redirectOrigin).href;
    try {
      const endpoints = await discover(this.fetchDeps(server.url), server.url);
      const client = await this.clientFor(serverId, endpoints, redirectUri);
      const state = randomToken(this.deps.random);
      const verifier = randomToken(this.deps.random);
      this.sweep();
      this.dropFor(serverId);
      if (this.pending.size >= MAX_PENDING) throw new CodedError('conflict', 'Too many sign-ins are waiting — finish or wait for one to expire');
      this.pending.set(state, { serverId, serverUrl: server.url, verifier, redirectUri, endpoints, clientId: client.clientId, registration: client.registration, expiresAt: this.deps.now() + PENDING_TTL_MS });
      return { authorizationUrl: authorizationUrl(endpoints, { clientId: client.clientId, redirectUri, state, verifier }) };
    } catch (error) {
      throw asCoded(error);
    }
  }

  /**
   * Completes a sign-in from the callback's `code` and `state` (or the authorization server's `error`). `state` is single use.
   * A callback for a server other than `expectedServerId` is refused before its state is consumed or any token is exchanged.
   */
  async finish(input: { state: string; code?: string; error?: string; expectedServerId?: string }): Promise<{ serverId: string }> {
    this.sweep();
    const entry = this.pending.get(input.state);
    if (entry && input.expectedServerId !== undefined && entry.serverId !== input.expectedServerId) throw new CodedError('invalid', 'That sign-in was for a different server');
    this.pending.delete(input.state);
    if (!entry) throw new CodedError('notFound', 'This sign-in expired or was already used — start again');
    if (input.error !== undefined) throw new CodedError('failed', `Sign-in was refused (${/^[a-z_]{1,40}$/.test(input.error) ? input.error : 'unknown_error'})`);
    if (!input.code) throw new CodedError('invalid', 'The sign-in response carried no code');
    const { serverId } = entry;
    const assertLive = this.signInGuard(serverId, entry.serverUrl);
    assertLive();
    try {
      const secret = entry.registration === 'manual' ? this.openSecret(serverId, 'client_secret') : null;
      const client = { clientId: entry.clientId, ...(secret === null ? {} : { clientSecret: secret }) };
      const tokens = await exchange(this.fetchDeps(entry.serverUrl), entry.endpoints, client, { code: input.code, redirectUri: entry.redirectUri, verifier: entry.verifier });
      assertLive();
      const now = this.deps.now();
      const { endpoints } = entry;
      this.store.mcpServers.saveOauth(
        serverId,
        {
          status: 'connected',
          issuer: null,
          authorizationEndpoint: endpoints.authorizationEndpoint,
          tokenEndpoint: endpoints.tokenEndpoint,
          registrationEndpoint: endpoints.registrationEndpoint,
          resource: endpoints.resource,
          clientId: entry.clientId,
          clientRegistration: entry.registration,
          redirectUri: entry.redirectUri,
          scope: endpoints.scope,
          grantedAt: now,
          obtainedAt: now,
          expiresAt: expiryOf(now, tokens.expiresInSeconds),
          lastError: null,
        },
        this.sealed(serverId, tokens.accessToken, tokens.refreshToken),
        tokens.refreshToken === null ? ['refresh_token'] : [],
      );
      this.refreshing.delete(serverId);
      return { serverId };
    } catch (error) {
      throw asCoded(error);
    }
  }

  /** Forgets the sign-in and any pending one; false when there was nothing. */
  disconnect(serverId: string): boolean {
    this.disconnects.set(serverId, (this.disconnects.get(serverId) ?? 0) + 1);
    this.dropFor(serverId);
    this.refreshing.delete(serverId);
    return this.store.mcpServers.clearOauth(serverId);
  }

  /** The access token, refreshed when it expires within `minTtlMs`; null when the owner must sign in again. Concurrent callers share one refresh. */
  ensureFresh(serverId: string, minTtlMs: number): Promise<string | null> {
    const running = this.refreshing.get(serverId);
    if (running) return running;
    const meta = this.store.mcpServers.oauthMeta(serverId);
    if (!meta || meta.status === 'auth_required') return Promise.resolve(null);
    const current = this.openSecret(serverId, 'access_token');
    if (current !== null && meta.status === 'connected' && (meta.expiresAt === null || meta.expiresAt - this.deps.now() >= minTtlMs)) return Promise.resolve(current);
    // Both closures run only after the first await, by which point `flight` is initialised.
    const flight: Promise<string | null> = this.refreshToken(serverId, meta, current, () => this.refreshing.get(serverId) === flight).finally(() => {
      if (this.refreshing.get(serverId) === flight) this.refreshing.delete(serverId);
    });
    this.refreshing.set(serverId, flight);
    return flight;
  }

  private async refreshToken(serverId: string, meta: Meta, current: string | null, isActive: () => boolean): Promise<string | null> {
    const input = this.refreshInput(serverId, meta);
    if (input === null) {
      // A sign-in with no refresh token (or none this host can open) is still good until it expires.
      if (current !== null && (meta.expiresAt === null || meta.expiresAt > this.deps.now())) return current;
      return this.reject(serverId, meta, 'Sign in again: the stored sign-in cannot be refreshed');
    }
    const outcome = await refresh(this.fetchDeps(input.serverUrl), input.endpoints, input.client, input.refreshToken);
    if (!this.stillCurrent(serverId, meta, input.serverUrl, isActive)) return null;
    const now = this.deps.now();
    if (outcome.kind === 'reauthorise') return this.reject(serverId, meta, 'Sign in again: the server revoked this sign-in');
    if (outcome.kind === 'transient') {
      if (current !== null && (meta.expiresAt === null || meta.expiresAt > now)) return current;
      this.store.mcpServers.saveOauth(serverId, { ...meta, status: 'error', lastError: 'Could not refresh the sign-in; the server did not answer' }, []);
      return null;
    }
    const { tokens } = outcome;
    // The rotated refresh token and the new access token are one write: a crash can never keep an invalidated token.
    this.store.mcpServers.saveOauth(serverId, { ...meta, status: 'connected', obtainedAt: now, expiresAt: expiryOf(now, tokens.expiresInSeconds), lastError: null }, this.sealed(serverId, tokens.accessToken, tokens.refreshToken));
    return tokens.accessToken;
  }

  /** What a refresh request needs from the stored sign-in; null when something it needs is missing. */
  private refreshInput(serverId: string, meta: Meta): { serverUrl: string; endpoints: OAuthEndpoints; client: { clientId: string; clientSecret?: string }; refreshToken: string } | null {
    const server = this.store.mcpServers.get(serverId);
    if (!server || server.authMode !== 'oauth' || !server.url) return null;
    const refreshToken = this.openSecret(serverId, 'refresh_token');
    if (!meta.tokenEndpoint || !meta.clientId || refreshToken === null) return null;
    const secret = meta.clientRegistration === 'manual' ? this.openSecret(serverId, 'client_secret') : null;
    const endpoints: OAuthEndpoints = {
      resource: meta.resource ?? server.url,
      authorizationEndpoint: meta.authorizationEndpoint ?? '',
      tokenEndpoint: meta.tokenEndpoint,
      registrationEndpoint: meta.registrationEndpoint,
      tokenAuthMethods: [],
      scope: meta.scope,
    };
    return { serverUrl: server.url, endpoints, client: { clientId: meta.clientId, ...(secret === null ? {} : { clientSecret: secret }) }, refreshToken };
  }

  private stillCurrent(serverId: string, meta: Meta, serverUrl: string, isActive: () => boolean): boolean {
    if (!isActive()) return false;
    const server = this.store.mcpServers.get(serverId);
    if (!server || server.authMode !== 'oauth' || server.url !== serverUrl) return false;
    const latest = this.store.mcpServers.oauthMeta(serverId);
    return latest !== undefined && latest.obtainedAt === meta.obtainedAt && latest.clientId === meta.clientId;
  }

  /** Throws once the server stopped using OAuth at `expectedUrl`, or was disconnected after this guard was made. */
  private signInGuard(serverId: string, expectedUrl: string): () => void {
    const disconnects = this.disconnects.get(serverId);
    return () => {
      const server = this.store.mcpServers.get(serverId);
      if (!server || server.authMode !== 'oauth' || server.url !== expectedUrl) throw new CodedError('notFound', 'That server no longer uses OAuth sign-in');
      if (this.disconnects.get(serverId) !== disconnects) throw new CodedError('notFound', 'This sign-in was disconnected — start again');
    };
  }

  private assertCapacity(serverId: string): void {
    this.sweep();
    for (const entry of this.pending.values()) if (entry.serverId === serverId) return;
    if (this.pending.size >= MAX_PENDING) throw new CodedError('conflict', 'Too many sign-ins are waiting — finish or wait for one to expire');
  }

  private reject(serverId: string, meta: Meta, message: string): null {
    this.store.mcpServers.saveOauth(serverId, { ...meta, status: 'auth_required', lastError: message }, []);
    return null;
  }

  /** A manual client when the owner set one; else the stored dynamic registration for this redirect URI, else a new one. */
  private async clientFor(serverId: string, endpoints: OAuthEndpoints, redirectUri: string): Promise<{ clientId: string; registration: Registration }> {
    const meta = this.store.mcpServers.oauthMeta(serverId);
    if (meta?.clientId && meta.clientRegistration === 'manual') return { clientId: meta.clientId, registration: 'manual' };
    if (meta?.clientId && meta.clientRegistration === 'dynamic' && meta.redirectUri === redirectUri) return { clientId: meta.clientId, registration: 'dynamic' };
    return { clientId: (await register(this.fetchDeps(endpoints.resource), endpoints, redirectUri)).clientId, registration: 'dynamic' };
  }

  private sealed(serverId: string, accessToken: string, refreshToken: string | null) {
    const seal = (key: 'access_token' | 'refresh_token', secret: string) => ({ key, secret: this.box.seal(`${serverId}:oauth:${key}`, secret) });
    return refreshToken === null ? [seal('access_token', accessToken)] : [seal('access_token', accessToken), seal('refresh_token', refreshToken)];
  }

  private openSecret(serverId: string, key: string): string | null {
    const row = this.store.mcpServers.secretRows(serverId).find((entry) => entry.kind === 'oauth' && entry.key === key);
    return row ? this.box.open(`${serverId}:oauth:${key}`, row.blob, row.keyVersion) : null;
  }

  private sweep(): void {
    const now = this.deps.now();
    for (const [state, entry] of this.pending) if (entry.expiresAt <= now) this.pending.delete(state);
  }

  private dropFor(serverId: string): void {
    for (const [state, entry] of this.pending) if (entry.serverId === serverId) this.pending.delete(state);
  }
}

const expiryOf = (now: number, expiresInSeconds: number | null): number | null => (expiresInSeconds === null ? null : now + expiresInSeconds * 1000);

function asCoded(error: unknown): CodedError {
  if (error instanceof CodedError) return error;
  return new CodedError('failed', error instanceof OAuthError ? error.message : 'Sign-in failed');
}
