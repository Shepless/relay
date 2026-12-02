import { createPublicKey, verify as cryptoVerify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/**
 * Verifies Cloudflare Zero Trust Access JWTs (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie)
 * using Node's built-in `node:crypto` RS256 verification and cached JWKS certs. Zero npm dependencies.
 */

export interface CfAccessConfig {
  /** Cloudflare Zero Trust team domain, e.g. `myteam.cloudflareaccess.com` (or full `https://...` URL). */
  teamDomain: string;
  /** Cloudflare Access Application Audience (AUD) tag. */
  audience: string;
  /** Optional lower-cased email allowlist (extra defense-in-depth beyond Cloudflare Access policy). */
  allowedEmails?: string[];
  /** Override JWKS fetcher for unit tests. */
  fetchJwks?: (url: string) => Promise<{ keys: (JsonWebKey & { kid?: string })[] }>;
  /** Override clock for unit tests (seconds since epoch). */
  nowSec?: () => number;
}

export type AccessResult =
  | { ok: true; email: string | null; subject: string | null }
  | { ok: false; status: 401 | 403; reason: string };

export interface AccessVerifier {
  verifyRequest(req: IncomingMessage): Promise<AccessResult>;
  verifyToken(token: string): Promise<AccessResult>;
}

const JWKS_TTL_MS = 60 * 60_000; // 1 hour

function normalizeOrigin(teamDomain: string): string {
  const trimmed = teamDomain.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function decodeBase64Url(segment: string): Buffer {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (segment.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

/** Extracts `Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie from an HTTP/WS request. */
export function extractAccessToken(req: IncomingMessage): string | null {
  const header = req.headers['cf-access-jwt-assertion'];
  if (typeof header === 'string' && header.trim()) {
    return header.trim();
  }
  if (Array.isArray(header) && header[0]?.trim()) {
    return header[0].trim();
  }
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === 'string') {
    for (const part of cookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) {
        continue;
      }
      const name = part.slice(0, eq).trim();
      if (name === 'CF_Authorization') {
        const value = part.slice(eq + 1).trim();
        if (value) {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        }
      }
    }
  }
  return null;
}

/** True when `host` is a loopback bind address (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** Creates a Cloudflare Access JWT verifier with JWKS caching and automatic rotation refresh. */
export function createCfAccessVerifier(config: CfAccessConfig): AccessVerifier {
  const origin = normalizeOrigin(config.teamDomain);
  const certsUrl = `${origin}/cdn-cgi/access/certs`;
  const allowed = config.allowedEmails?.length ? new Set(config.allowedEmails.map((e) => e.trim().toLowerCase())) : null;
  const nowSec = config.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const fetcher =
    config.fetchJwks ??
    (async (url: string) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        throw new Error(`JWKS fetch failed (${response.status})`);
      }
      return (await response.json()) as { keys: (JsonWebKey & { kid?: string })[] };
    });

  let cachedKeys = new Map<string, KeyObject>();
  let fetchedAt = 0;
  let lastForceFetchAt = 0;
  let inFlight: Promise<Map<string, KeyObject>> | null = null;
  const FORCE_REFETCH_COOLDOWN_MS = 30_000;

  const loadKeys = async (force: boolean): Promise<Map<string, KeyObject>> => {
    const now = Date.now();
    if (!force && cachedKeys.size > 0 && now - fetchedAt < JWKS_TTL_MS) {
      return cachedKeys;
    }
    if (force && cachedKeys.size > 0 && now - lastForceFetchAt < FORCE_REFETCH_COOLDOWN_MS) {
      return cachedKeys;
    }
    if (inFlight) {
      return inFlight;
    }
    if (force) {
      lastForceFetchAt = now;
    }
    inFlight = (async () => {
      const body = await fetcher(certsUrl);
      const next = new Map<string, KeyObject>();
      for (const jwk of body.keys ?? []) {
        if (!jwk || typeof jwk !== 'object') {
          continue;
        }
        try {
          const keyObj = createPublicKey({ key: jwk, format: 'jwk' });
          next.set(jwk.kid ?? '*', keyObj);
        } catch {
          // (skip unparseable JWK entries)
        }
      }
      cachedKeys = next;
      fetchedAt = Date.now();
      return next;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  const verifyToken = async (token: string): Promise<AccessResult> => {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, status: 401, reason: 'Malformed Cloudflare Access token.' };
    }
    let header: { alg?: string; kid?: string };
    let payload: { iss?: string; aud?: string | string[]; exp?: number; nbf?: number; email?: string; sub?: string };
    let signature: Buffer;
    try {
      header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8')) as { alg?: string; kid?: string };
      payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8')) as typeof payload;
      signature = decodeBase64Url(parts[2]);
    } catch {
      return { ok: false, status: 401, reason: 'Invalid Cloudflare Access token encoding.' };
    }
    if (header.alg !== 'RS256') {
      return { ok: false, status: 401, reason: `Unsupported JWT algorithm: ${String(header.alg ?? 'none')}.` };
    }

    let keys: Map<string, KeyObject>;
    try {
      keys = await loadKeys(false);
      if (header.kid && !keys.has(header.kid)) {
        keys = await loadKeys(true);
      }
    } catch {
      return { ok: false, status: 401, reason: 'Could not load Cloudflare Access signing keys.' };
    }

    const key = (header.kid ? keys.get(header.kid) : undefined) ?? keys.get('*');
    if (!key) {
      return { ok: false, status: 401, reason: 'Unknown Cloudflare Access signing key.' };
    }

    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const validSig = cryptoVerify('RSA-SHA256', signingInput, key, signature);
    if (!validSig) {
      return { ok: false, status: 401, reason: 'Invalid Cloudflare Access token signature.' };
    }

    const now = nowSec();
    if (typeof payload.exp !== 'number' || payload.exp <= now) {
      return { ok: false, status: 401, reason: 'Cloudflare Access session expired.' };
    }
    if (typeof payload.nbf === 'number' && payload.nbf > now + 60) {
      return { ok: false, status: 401, reason: 'Cloudflare Access token is not yet valid.' };
    }
    if ((payload.iss ?? '').replace(/\/+$/, '') !== origin) {
      return { ok: false, status: 403, reason: 'Cloudflare Access issuer mismatch.' };
    }
    const aud = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === 'string' ? [payload.aud] : [];
    if (!aud.includes(config.audience)) {
      return { ok: false, status: 403, reason: 'Cloudflare Access audience mismatch.' };
    }
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null;
    if (allowed && (!email || !allowed.has(email))) {
      return { ok: false, status: 403, reason: 'Email is not allowed.' };
    }
    return { ok: true, email, subject: typeof payload.sub === 'string' ? payload.sub : null };
  };

  return {
    verifyToken,
    async verifyRequest(req: IncomingMessage): Promise<AccessResult> {
      const token = extractAccessToken(req);
      if (!token) {
        return { ok: false, status: 401, reason: 'Missing Cloudflare Access token.' };
      }
      return verifyToken(token);
    },
  };
}

/** Development-only pass-through verifier (strictly for loopback `127.0.0.1` testing). */
export function createNoAuthVerifier(): AccessVerifier {
  return {
    verifyRequest: async () => ({ ok: true, email: null, subject: 'local-dev' }),
    verifyToken: async () => ({ ok: true, email: null, subject: 'local-dev' }),
  };
}
