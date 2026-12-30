// How this host listens and who it lets in. The stored choice (`host_access`) is read together with the environment's
// overrides, which win and make their fields read-only; a change binds the new address, swaps the sign-in and the
// preview domain, and signs remote tabs out, all without a restart.
import { normalizePublicUrl } from '@relay-v3/contract';
import type { GlobalStore, HostAccess, HostAccessPatch } from '@relay-v3/storage';
import { randomBytes } from 'node:crypto';
import { cloudflareAccessProvider, normalizeHost, testCloudflareCerts } from '../auth/cloudflare';
import { localProvider, type AuthProvider, type AuthRequest, type Identity } from '../auth/provider';
import { tokenProvider, type TokenGate, type TokenOptions } from '../auth/token';
import type { LiveHttpServer } from '../http/live-server';
import type { PreviewManager } from '../previews/manager';
import type { PreviewRouteProber } from '../previews/route-probe';
import { CodedError } from '../ws/project-served';
import type { Multiplexer } from '../ws/multiplexer';
import type { SecretBox } from './secret-box';

/** A setting the environment fixes: its value and the variable that sets it, named in the refusal to edit it. */
interface Managed<T> {
  readonly value: T;
  readonly name: string;
}

interface CloudflareConfig {
  readonly teamDomain: string;
  readonly audience: readonly string[];
  readonly allowedEmails: readonly string[];
}

/** The fields the environment overrides; null is "not set", so the stored choice applies. */
export interface EnvOverrides {
  readonly port: Managed<number> | null;
  readonly host: Managed<string> | null;
  readonly previewDomain: Managed<string> | null;
  readonly cloudflare: Managed<CloudflareConfig> | null;
}

/** What the host actually does: the stored choice with the environment applied. */
interface Effective {
  readonly listenMode: 'local' | 'network';
  readonly bindHost: string;
  readonly port: number;
  readonly authMode: HostAccess['authMode'];
  readonly cloudflare: CloudflareConfig | null;
  readonly previewDomain: string | null;
}

/** What an owner may change; each field left out is kept. */
interface AccessChange {
  readonly listenMode?: 'local' | 'network';
  readonly port?: number;
  readonly authMode?: HostAccess['authMode'];
  readonly cfTeamDomain?: string | null;
  readonly cfAudience?: readonly string[];
  readonly cfAllowedEmails?: readonly string[];
  readonly previewDomain?: string | null;
  readonly publicUrl?: string | null;
}

const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_BIND = '127.0.0.1';
const NETWORK_BIND = '0.0.0.0';
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** WebSocket close code that tells a tab its sign-in is gone, so it reloads into the unlock gate. */
export const SIGNED_OUT = 4401;

const csv = (value: string | null): string[] => (value ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
const joinCsv = (items: readonly string[]): string | null => (items.length === 0 ? null : items.join(','));

// a Cloudflare deployment from the environment is a network one unless RELAY_HOST says otherwise
function listenModeOf(row: HostAccess, env: EnvOverrides): Effective['listenMode'] {
  if (env.host) return LOCAL_HOSTS.has(env.host.value) ? 'local' : 'network';
  return env.cloudflare ? 'network' : row.listenMode;
}

/** The stored Cloudflare setup, or null until it has a team domain and at least one audience tag. */
function storedCloudflare(row: HostAccess): CloudflareConfig | null {
  const audience = csv(row.cfAudienceCsv);
  if (!row.cfTeamDomain || audience.length === 0) return null;
  return { teamDomain: row.cfTeamDomain, audience, allowedEmails: csv(row.cfAllowedEmailsCsv) };
}

/** The stored choice with the environment's overrides applied; pure, so boot and every later change agree. */
export function effectiveAccess(row: HostAccess, env: EnvOverrides): Effective {
  const listenMode = listenModeOf(row, env);
  return {
    listenMode,
    bindHost: env.host?.value ?? (listenMode === 'network' ? NETWORK_BIND : LOOPBACK_BIND),
    port: env.port?.value ?? row.port,
    authMode: env.cloudflare ? 'cloudflare' : row.authMode,
    cloudflare: env.cloudflare?.value ?? storedCloudflare(row),
    previewDomain: env.previewDomain?.value ?? row.previewDomain,
  };
}

/** Which settings the environment fixes, and the variables that fix them, for the Access panel's read-only notes. */
function envManagedOf(env: EnvOverrides) {
  const vars = [env.port, env.host, env.cloudflare, env.previewDomain].flatMap((managed) => (managed ? [managed.name] : []));
  // Cloudflare from the environment fixes the listen mode too (see listenModeOf)
  return { any: vars.length > 0, port: env.port !== null, host: env.host !== null || env.cloudflare !== null, cloudflare: env.cloudflare !== null, previewDomain: env.previewDomain !== null, vars };
}

/** Whether `before` and `after` let in the same people, so the live sign-in (its sessions, rate limits and key cache) is kept. */
const sameAuth = (before: Effective, after: Effective, patch: HostAccessPatch): boolean =>
  before.authMode === after.authMode && JSON.stringify(before.cloudflare) === JSON.stringify(after.cloudflare) && patch.tokenBlob === undefined;

/** What decides how previews are reached; a change to any of it moves them. */
const reaches = (access: Effective): string => JSON.stringify([access.listenMode, access.previewDomain, access.port, access.bindHost]);

const trimmedCsv = (items: readonly string[]): string | null => joinCsv(items.map((item) => item.trim()).filter((item) => item !== ''));
const hostnameOrNull = (value: string | null): string | null => value?.trim().toLowerCase() || null;

/** A bare https origin as stored, or null to clear; anything else is refused so a webhook can never be aimed at a path or credentials. */
function publicUrlOrNull(value: string | null): string | null {
  if (value === null || value.trim() === '') return null;
  const result = normalizePublicUrl(value);
  if (!result.ok) throw new CodedError('invalid', result.problem);
  return result.value;
}

/** The stored columns an owner's change sets, each field left out kept as it is. */
function columnsOf(change: AccessChange): { -readonly [K in keyof HostAccessPatch]: HostAccessPatch[K] } {
  const patch: { -readonly [K in keyof HostAccessPatch]: HostAccessPatch[K] } = {};
  if (change.listenMode !== undefined) patch.listenMode = change.listenMode;
  if (change.port !== undefined) patch.port = change.port;
  if (change.authMode !== undefined) patch.authMode = change.authMode;
  if (change.cfTeamDomain !== undefined) patch.cfTeamDomain = hostnameOrNull(change.cfTeamDomain);
  if (change.cfAudience !== undefined) patch.cfAudienceCsv = trimmedCsv(change.cfAudience);
  if (change.cfAllowedEmails !== undefined) patch.cfAllowedEmailsCsv = trimmedCsv(change.cfAllowedEmails);
  if (change.previewDomain !== undefined) patch.previewDomain = hostnameOrNull(change.previewDomain);
  if (change.publicUrl !== undefined) patch.publicUrl = publicUrlOrNull(change.publicUrl);
  return patch;
}

/** The sign-in every request and upgrade passes, swappable while the server runs. */
export class MutableAuthProvider implements AuthProvider {
  private provider: AuthProvider = localProvider();
  private tokens: TokenGate | undefined;

  authenticate(request: AuthRequest): Promise<Identity | null> {
    return this.provider.authenticate(request);
  }

  /** The token gate while token sign-in is active, for the unlock and logout routes. */
  gate = (): TokenGate | undefined => this.tokens;

  set(provider: AuthProvider, gate?: TokenGate): void {
    this.provider = provider;
    this.tokens = gate;
  }

  /** What puts the current sign-in back, for a change that fails after it was swapped in. */
  snapshot(): () => void {
    const [provider, gate] = [this.provider, this.tokens];
    return () => this.set(provider, gate);
  }
}

interface HostAccessDeps {
  readonly store: GlobalStore['hostAccess'];
  readonly box: SecretBox;
  readonly env: EnvOverrides;
  readonly auth: MutableAuthProvider;
  /** Where token sign-in keeps logouts, and what ends a logged-out session's open sockets. */
  readonly sessions: Required<Pick<TokenOptions, 'revocations' | 'onLogout'>>;
  readonly live: Pick<LiveHttpServer, 'listen' | 'rebind' | 'address'>;
  readonly previews: Pick<PreviewManager, 'setNetwork' | 'vacatePort'>;
  readonly mux: Pick<Multiplexer, 'disconnectRemote'>;
  /** The open preview sockets, which the multiplexer does not hold. */
  readonly previewSockets: { disconnectRemote(): void };
  readonly testCerts?: typeof testCloudflareCerts;
  readonly routeProber: Pick<PreviewRouteProber, 'test'>;
}

/** The sealed token pair: both open together or the token mode cannot be served. */
interface Secrets {
  readonly token: string;
  readonly cookieSecret: Buffer;
}

export class HostAccessService {
  /** Changes run one at a time: each reads the row the previous one committed, never one still being bound. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: HostAccessDeps) {}

  /** Applies the stored sign-in and starts listening where the stored choice and the environment say. */
  async listen(): Promise<void> {
    const row = this.deps.store.get();
    const now = effectiveAccess(row, this.deps.env);
    // the same refusal a change gets: an environment-fixed or stored setup must not boot a listener that fails open
    this.assertSafe(now);
    this.applyAuth(row, now);
    await this.deps.live.listen(now.bindHost, now.port);
    await this.deps.previews.setNetwork(this.networkOf(now));
  }

  /** How previews are reached under `access`, with the port Relay actually listens on. */
  private networkOf(access: Effective): Parameters<PreviewManager['setNetwork']>[0] {
    return { listenMode: access.listenMode, previewDomain: access.previewDomain, relayPort: this.deps.live.address()?.port ?? access.port, bindHost: access.bindHost };
  }

  /** What the Access panel shows; never the token itself, which {@link revealToken} gives on request. */
  get() {
    const row = this.deps.store.get();
    const now = effectiveAccess(row, this.deps.env);
    return {
      listenMode: now.listenMode,
      bindHost: now.bindHost,
      port: now.port,
      authMode: now.authMode,
      tokenHint: row.tokenHint,
      tokenGeneration: row.tokenGeneration,
      activeSessionCount: this.deps.auth.gate()?.activeSessionCount() ?? 0,
      cloudflare: now.cloudflare,
      previewDomain: now.previewDomain,
      publicUrl: row.publicUrl,
      onboardingDismissedAt: row.onboardingDismissedAt,
      envManaged: envManagedOf(this.deps.env),
    };
  }

  /** Validates `change`, then moves the listener, the sign-in and the preview domain together; a bind failure changes nothing. */
  set(change: AccessChange): Promise<ReturnType<HostAccessService['get']>> {
    return this.serialized(() => this.change(change));
  }

  private async change(change: AccessChange): Promise<ReturnType<HostAccessService['get']>> {
    const row = this.deps.store.get();
    const before = effectiveAccess(row, this.deps.env);
    const patch = this.patchOf(row, this.withoutManaged(change, before));
    const next = { ...row, ...patch };
    const after = effectiveAccess(next, this.deps.env);
    this.assertSafe(after);
    await this.apply(before, next, after, patch);
    return this.get();
  }

  /** The access token, opened on request so a screen holds it only while it is copied. */
  revealToken(): string {
    const secrets = this.secretsOf(this.deps.store.get());
    if (!secrets) throw new CodedError('notFound', 'No access token is set');
    return secrets.token;
  }

  /** A new token and cookie secret: every browser signed in with the old one is signed out at once. */
  rotateToken(): Promise<ReturnType<HostAccessService['get']>> {
    return this.serialized(async () => this.rotate());
  }

  private rotate(): ReturnType<HostAccessService['get']> {
    const row = this.deps.store.get();
    // the effective mode: a stored token choice under an environment Cloudflare setup is not the live sign-in
    if (effectiveAccess(row, this.deps.env).authMode !== 'token') throw new CodedError('conflict', 'Access token sign-in is not on');
    const patch = { ...this.sealedSecrets(), tokenGeneration: row.tokenGeneration + 1 };
    const next = { ...row, ...patch };
    const after = effectiveAccess(next, this.deps.env);
    const restoreAuth = this.deps.auth.snapshot();
    this.applyAuth(next, after);
    try {
      this.deps.store.save(patch);
    } catch (error) {
      restoreAuth();
      throw error;
    }
    this.signOutRemote('Access token rotated');
    return this.get();
  }

  /** Cuts every remote socket, the app's and the previews', that the sign-in rules just replaced had admitted. */
  private signOutRemote(reason: string): void {
    this.deps.mux.disconnectRemote(SIGNED_OUT, reason);
    this.deps.previewSockets.disconnectRemote();
  }

  private serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  testCertificates(input: string): ReturnType<typeof testCloudflareCerts> {
    return (this.deps.testCerts ?? testCloudflareCerts)(input);
  }

  /** Whether `https://preview-relay-check.<domain>/…` reaches this server, proved by a single-use challenge only this server can answer. */
  testPreviewRoute(domain: string): ReturnType<PreviewRouteProber['test']> {
    return this.deps.routeProber.test(domain);
  }

  /** `change` less the fields the environment fixes, so they are never stored; a changed one is refused. */
  private withoutManaged(change: AccessChange, now: Effective): AccessChange {
    const { env } = this.deps;
    const cloudflareKeys = ['authMode', 'cfTeamDomain', 'cfAudience', 'cfAllowedEmails'] as const;
    const locked: [string, Managed<unknown> | null][] = [
      ['port', env.port],
      ['listenMode', env.host ?? env.cloudflare],
      ['previewDomain', env.previewDomain],
      ...cloudflareKeys.map((key): [string, Managed<unknown> | null] => [key, env.cloudflare]),
    ];
    const rest: Record<string, unknown> = { ...change };
    for (const [key, managed] of locked) {
      if (managed === null || !(key in rest)) continue;
      // saving a form back with an unchanged locked field is not an edit of it
      if (rest[key] !== undefined && JSON.stringify(rest[key]) !== JSON.stringify(this.shownValue(key, now))) throw new CodedError('conflict', `Managed by environment: unset ${managed.name} to edit in UI`);
      delete rest[key];
    }
    return rest;
  }

  private shownValue(key: string, now: Effective): unknown {
    const cloudflare = now.cloudflare;
    const shown: Record<string, unknown> = {
      port: now.port,
      listenMode: now.listenMode,
      previewDomain: now.previewDomain,
      authMode: now.authMode,
      cfTeamDomain: cloudflare?.teamDomain ?? null,
      cfAudience: cloudflare?.audience ?? [],
      cfAllowedEmails: cloudflare?.allowedEmails ?? [],
    };
    return shown[key];
  }

  /** The stored columns `change` sets, with a token made when token sign-in is first chosen. */
  private patchOf(row: HostAccess, change: AccessChange): HostAccessPatch {
    const patch = columnsOf(change);
    if ((patch.authMode ?? row.authMode) === 'token' && row.tokenBlob === null) Object.assign(patch, this.sealedSecrets());
    return patch;
  }

  /** Fail closed: a listener beyond this machine needs a token or a complete Cloudflare Access setup, and values must be well formed. */
  private assertSafe(now: Effective): void {
    if (!Number.isInteger(now.port) || now.port < 1 || now.port > 65_535) throw new CodedError('invalid', 'The port must be a whole number from 1 to 65535');
    if (now.previewDomain !== null && !HOSTNAME.test(now.previewDomain)) throw new CodedError('invalid', 'The preview domain must be a hostname such as relay.example.com');
    // a bare public DNS name: the certs fetch and the token issuer are built from it, so a URL, IP literal or `.local`/`.internal` name is refused
    if (now.authMode === 'cloudflare' && (!now.cloudflare || normalizeHost(now.cloudflare.teamDomain) !== now.cloudflare.teamDomain)) {
      throw new CodedError('invalid', 'Cloudflare Access needs a team domain such as myteam.cloudflareaccess.com and at least one audience tag');
    }
    if (now.listenMode === 'network' && now.authMode === 'local') throw new CodedError('invalid', 'A network listener needs token or Cloudflare authentication');
  }

  private async apply(before: Effective, next: HostAccess, after: Effective, patch: HostAccessPatch): Promise<void> {
    const restoreAuth = this.deps.auth.snapshot();
    const address = this.deps.live.address();
    const moved = address === null || address.host !== after.bindHost || address.port !== after.port;
    const commit = (): void => void this.deps.store.save(patch);
    // a preview's proxy port on the port Relay is moving to is given up first, so the rebind cannot collide with it
    const vacated = moved && after.port !== before.port && await this.deps.previews.vacatePort(after.port);
    // the sign-in is in place before a wider listener opens, and put back if the bind or the save fails
    if (!sameAuth(before, after, patch)) this.applyAuth(next, after);
    try {
      if (moved) await this.deps.live.rebind(after.bindHost, after.port, commit);
      else commit();
    } catch (error) {
      restoreAuth();
      if (vacated) await this.deps.previews.setNetwork(this.networkOf(before));
      throw error;
    }
    await this.followChange(before, after, patch, vacated);
  }

  /** Once a change is in place: previews move to how they are now reached, and tabs the old rules admitted are dropped. */
  private async followChange(before: Effective, after: Effective, patch: HostAccessPatch, vacated: boolean): Promise<void> {
    if (vacated || reaches(before) !== reaches(after)) await this.deps.previews.setNetwork(this.networkOf(after));
    // any change to who is let in (mode, team domain, audience, allowed emails) drops tabs the old rules admitted
    if (!sameAuth(before, after, patch) || (before.listenMode === 'network' && after.listenMode === 'local')) {
      this.signOutRemote(after.listenMode === 'local' ? 'Server switched to local-only mode' : 'Sign-in method changed');
    }
  }

  /** Installs the sign-in `now` calls for; a token that cannot be opened (another host's key) leaves only this machine let in. */
  private applyAuth(row: HostAccess, now: Effective): void {
    const { auth } = this.deps;
    if (now.authMode === 'cloudflare' && now.cloudflare) return auth.set(cloudflareAccessProvider({ teamDomain: now.cloudflare.teamDomain, audience: now.cloudflare.audience, allowedEmails: now.cloudflare.allowedEmails }));
    const secrets = now.authMode === 'token' ? this.secretsOf(row) : null;
    if (now.authMode === 'token' && !secrets) console.error('relay-server: the access token could not be opened with this host\'s key; only this machine is let in');
    if (!secrets) return auth.set(localProvider());
    const gate = tokenProvider({ token: secrets.token, cookieSecret: secrets.cookieSecret, generation: row.tokenGeneration, ...this.deps.sessions });
    auth.set(gate, gate);
  }

  private secretsOf(row: HostAccess): Secrets | null {
    if (!row.tokenBlob || row.tokenKeyVersion === null || !row.cookieSecretBlob || row.cookieSecretKeyVersion === null) return null;
    const token = this.deps.box.open('token', row.tokenBlob, row.tokenKeyVersion);
    const cookie = this.deps.box.open('cookie', row.cookieSecretBlob, row.cookieSecretKeyVersion);
    return token === null || cookie === null ? null : { token, cookieSecret: Buffer.from(cookie, 'base64url') };
  }

  private sealedSecrets(): HostAccessPatch {
    const token = this.deps.box.seal('token', `rly_${randomBytes(24).toString('base64url')}`);
    const cookie = this.deps.box.seal('cookie', randomBytes(32).toString('base64url'));
    return { tokenBlob: token.blob, tokenKeyVersion: token.keyVersion, tokenHint: token.hint, cookieSecretBlob: cookie.blob, cookieSecretKeyVersion: cookie.keyVersion };
  }
}
