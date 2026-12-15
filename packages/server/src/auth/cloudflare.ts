// Cloudflare Access: every request through the tunnel carries a JWT signed by the team's Access keys. It is checked
// here with node:crypto alone (signature, issuer, audience, expiry), so a request that skips the tunnel is refused.
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { boundedFetch, guardedFetch, type Resolve } from '../mcp/bounded-fetch';
import type { AuthProvider, AuthRequest, Identity } from './provider';

interface CloudflareAccessOptions {
  /** The team's Access domain, e.g. `myteam.cloudflareaccess.com`: the issuer, and where its keys are published. */
  readonly teamDomain: string;
  /** The Access application's audience tag, or several when wildcard preview applications carry distinct `aud` tags. */
  readonly audience: string | readonly string[];
  /** When non-empty, only these emails (compared case-insensitively) are let in; a token without a listed `email` is refused. */
  readonly allowedEmails?: readonly string[];
  /** The team's signing keys; by default fetched from the team's `/cdn-cgi/access/certs`. */
  readonly loadKeys?: () => Promise<readonly JsonWebKey[]>;
  /** Epoch milliseconds. */
  readonly now?: () => number;
}

/**
 * A token naming a key the cache does not hold sends for the keys again at most this often, whether the last attempt
 * worked or not, so forged kids and a failing certs URL cannot flood it.
 */
const REFETCH_MS = 60_000;
/** A certs URL that has not answered by then fails the load, so a hanging one never pins requests open. */
const FETCH_TIMEOUT_MS = 10_000;
/** A team's key set is a few kilobytes; anything near this is not one, so a hostile host cannot stream memory away. */
const MAX_CERTS_BYTES = 256 * 1024;
/** Verified tokens kept, so a page's many requests verify one RS256 signature, not one each; the least recently used goes. */
const VERIFIED_CAPACITY = 64;

interface Claims {
  readonly iss?: unknown;
  readonly aud?: unknown;
  readonly exp?: unknown;
  readonly nbf?: unknown;
  readonly sub?: unknown;
  readonly email?: unknown;
}

export function cloudflareAccessProvider(options: CloudflareAccessOptions): AuthProvider {
  const issuer = `https://${options.teamDomain}`;
  const audiences = new Set([options.audience].flat().map((tag) => tag.trim()).filter((tag) => tag !== ''));
  if (audiences.size === 0) throw new Error('Cloudflare Access needs at least one audience tag');
  const allowedEmails = new Set((options.allowedEmails ?? []).map((email) => email.trim().toLowerCase()).filter((email) => email !== ''));
  const now = options.now ?? Date.now;
  const keys = new KeyCache(options.loadKeys ?? (() => fetchKeys(options.teamDomain)), now);
  const verified = new VerifiedTokens(VERIFIED_CAPACITY);
  return {
    async authenticate(request: AuthRequest): Promise<Identity | null> {
      const token = tokenOf(request);
      if (token === undefined) return null;
      const cached = verified.get(token, now() / 1000);
      if (cached) return cached;
      const parts = token.split('.');
      if (parts.length !== 3) return null;
      const [head, body, signature] = parts as [string, string, string];
      const header = decode(head) as { alg?: unknown; kid?: unknown } | null;
      if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return null;
      const key = await keys.get(header.kid);
      if (!key || !verify('sha256', Buffer.from(`${head}.${body}`), key, Buffer.from(signature, 'base64url'))) return null;
      const claims = decode(body) as Claims | null;
      if (!claims || !claimsValid(claims, { issuer, audiences, allowedEmails }, now() / 1000)) return null;
      const identity = identityOf(claims);
      verified.set(token, identity, claims.exp as number);
      return identity;
    },
  };
}

function tokenOf({ headers }: AuthRequest): string | undefined {
  const header = headers['cf-access-jwt-assertion'];
  if (typeof header === 'string' && header !== '') return header;
  return /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(headers.cookie ?? '')?.[1];
}

function decode(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return null; // not JSON: not a token, refused like any other malformed one
  }
}

interface Policy {
  readonly issuer: string;
  readonly audiences: ReadonlySet<string>;
  /** Lower-cased; empty admits any verified identity. */
  readonly allowedEmails: ReadonlySet<string>;
}

function claimsValid(claims: Claims, policy: Policy, nowSeconds: number): boolean {
  const tokenAudiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  return (
    claims.iss === policy.issuer &&
    tokenAudiences.some((tag) => typeof tag === 'string' && policy.audiences.has(tag)) &&
    emailAllowed(claims.email, policy.allowedEmails) &&
    typeof claims.exp === 'number' &&
    claims.exp > nowSeconds &&
    (claims.nbf === undefined || (typeof claims.nbf === 'number' && claims.nbf <= nowSeconds)) &&
    typeof claims.sub === 'string'
  );
}

const emailAllowed = (email: unknown, allowed: ReadonlySet<string>): boolean =>
  allowed.size === 0 || (typeof email === 'string' && allowed.has(email.toLowerCase()));

const identityOf = (claims: Claims): Identity => ({
  subject: claims.sub as string,
  ...(typeof claims.email === 'string' ? { email: claims.email } : {}),
});

async function fetchKeys(teamDomain: string): Promise<readonly JsonWebKey[]> {
  const host = normalizeHost(teamDomain);
  if (host === null) throw new Error('Cloudflare Access needs a public team domain such as myteam.cloudflareaccess.com');
  const url = certsUrl(host);
  const { status, body } = await fetchCerts(url);
  if (status !== 200) throw new Error(`Cloudflare Access keys at ${url} answered ${status}`);
  const { keys } = body as { keys?: JsonWebKey[] };
  return keys ?? [];
}

/**
 * The team's public keys by `kid`, loaded on first use and again when a token names one it does not hold. Callers
 * that arrive while a load is under way join it; only RSA keys are kept, as only RS256 tokens are accepted.
 */
class KeyCache {
  private byKid = new Map<string, KeyObject>();
  private triedAt: number | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    private readonly load: () => Promise<readonly JsonWebKey[]>,
    private readonly now: () => number,
  ) {}

  async get(kid: string): Promise<KeyObject | undefined> {
    if (!this.byKid.has(kid)) await (this.loading ?? this.reloadIfStale());
    return this.byKid.get(kid);
  }

  private reloadIfStale(): Promise<void> | undefined {
    if (this.triedAt !== null && this.now() - this.triedAt < REFETCH_MS) return undefined;
    this.triedAt = this.now();
    this.loading = this.reload().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async reload(): Promise<void> {
    const keys = await this.load();
    const rsa = keys.filter((jwk) => jwk.kty === 'RSA' && typeof jwk['kid'] === 'string');
    this.byKid = new Map(rsa.map((jwk) => [jwk['kid'] as string, createPublicKey({ key: jwk, format: 'jwk' })]));
  }
}

/** Tokens already verified, each until its own `exp` (epoch seconds), at most `capacity` of them. */
class VerifiedTokens {
  /** In use order: a hit moves to the end, so the first is the least recently used. */
  private readonly byToken = new Map<string, { readonly identity: Identity; readonly exp: number }>();

  constructor(private readonly capacity: number) {}

  get(token: string, nowSeconds: number): Identity | undefined {
    const entry = this.byToken.get(token);
    if (!entry) return undefined;
    this.byToken.delete(token);
    if (entry.exp <= nowSeconds) return undefined;
    this.byToken.set(token, entry);
    return entry.identity;
  }

  set(token: string, identity: Identity, exp: number): void {
    this.byToken.set(token, { identity, exp });
    if (this.byToken.size > this.capacity) this.byToken.delete(this.byToken.keys().next().value as string);
  }
}

interface CertTest {
  readonly ok: boolean;
  readonly url: string;
  readonly keyCount?: number;
  readonly error?: string;
}

/** Injectable for tests: resolves every address of a host, and fetches. */
interface CertTestDeps {
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  readonly fetchJson?: (url: string) => Promise<{ readonly status: number; readonly body: unknown }>;
}

const RESERVED_SUFFIXES = ['.localhost', '.local', '.internal'];

/** A bare DNS name with at least two labels, never a literal address or a name that is local by convention. */
export function normalizeHost(input: string): string | null {
  const host = input.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) || isIP(host) !== 0) return null;
  return host === 'localhost' || RESERVED_SUFFIXES.some((suffix) => host.endsWith(suffix)) ? null : host;
}

/** Whether an address is one the server must never be made to call: this host, its network, or a non-unicast one. */
export function isInternalAddress(address: string): boolean {
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  const mapped = hex ? hexPairToV4(hex[1] as string, hex[2] as string) : /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped ?? address.toLowerCase();
  if (isIP(ip) === 4) return isInternalV4(ip);
  // anything that is not a well-formed IPv6 literal is refused rather than trusted
  return isIP(ip) !== 6 || isInternalV6(ip);
}

/** `::ffff:7f00:1` carries the IPv4 address 127.0.0.1 in its last two groups. */
function hexPairToV4(high: string, low: string): string {
  const [h, l] = [parseInt(high, 16), parseInt(low, 16)];
  return `${h >> 8}.${h & 0xff}.${l >> 8}.${l & 0xff}`;
}

/** IPv4 ranges as `[first octet, second-octet low, second-octet high]`: unspecified, private, loopback, CGNAT, link-local. */
const INTERNAL_V4: readonly (readonly [number, number, number])[] = [
  [0, 0, 255], [10, 0, 255], [127, 0, 255], [100, 64, 127], [169, 254, 254], [172, 16, 31], [192, 168, 168],
];

function isInternalV4(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  // 224+ is multicast and reserved
  return a >= 224 || INTERNAL_V4.some(([first, low, high]) => a === first && b >= low && b <= high);
}

/** Unspecified, loopback, ULA (fc00::/7), link-local (fe80::/10) and multicast (ff00::/8). */
function isInternalV6(ip: string): boolean {
  if (ip === '::' || ip === '::1') return true;
  const first = parseInt(ip.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

const resolveAll = async (host: string): Promise<readonly string[]> => (await lookup(host, { all: true })).map((entry) => entry.address);

const certsUrl = (host: string): string => `https://${host}/cdn-cgi/access/certs`;

export const internalProblem = (ip: string): string | null => (isInternalAddress(ip) ? `${ip} is a private or local address` : null);

/** Injectable for tests: the resolver behind the connect-time check, or the whole fetch. */
interface CertsFetchDeps {
  readonly resolve?: Resolve;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Every address is checked at connect time against the same internal-address rule as the pre-check (so a rebinding
 * answer cannot slip in, and unlike the MCP policy no LAN address is admitted), a redirect is an error, and the body is capped.
 */
export async function fetchCerts(url: string, deps: CertsFetchDeps = {}): Promise<{ status: number; body: unknown }> {
  const fetchImpl = deps.fetchImpl ?? guardedFetch({ allowLoopback: false, ipProblem: internalProblem, ...(deps.resolve ? { resolve: deps.resolve } : {}) });
  const response = await boundedFetch(fetchImpl, url, {}, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_CERTS_BYTES });
  if (response.status !== 200) {
    response.close();
    return { status: response.status, body: null };
  }
  return { status: response.status, body: JSON.parse(await response.read()) as unknown };
}

function signingKeyCount(body: unknown): number {
  const keys: unknown = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return 0;
  return keys.filter((jwk: unknown) => jwk !== null && typeof jwk === 'object' && (jwk as JsonWebKey).kty === 'RSA' && typeof (jwk as { kid?: unknown }).kid === 'string').length;
}

/** Checks that a team's Access certs URL answers, without letting a typed hostname reach this host's own network. */
export async function testCloudflareCerts(input: string, deps: CertTestDeps = {}): Promise<CertTest> {
  const host = normalizeHost(input);
  if (host === null) return { ok: false, url: input.trim(), error: 'Enter a public team domain such as myteam.cloudflareaccess.com' };
  const url = certsUrl(host);
  try {
    const addresses = await (deps.resolve ?? resolveAll)(host);
    if (addresses.length === 0 || addresses.some(isInternalAddress)) return { ok: false, url, error: `${host} resolves to a private or local address` };
    const { status, body } = await (deps.fetchJson ?? fetchCerts)(url);
    if (status !== 200) return { ok: false, url, error: `The certs URL answered ${status}` };
    const keyCount = signingKeyCount(body);
    return keyCount > 0 ? { ok: true, url, keyCount } : { ok: false, url, error: 'The certs URL answered, but holds no signing keys' };
  } catch (error) {
    return { ok: false, url, error: error instanceof Error ? error.message : String(error) };
  }
}
