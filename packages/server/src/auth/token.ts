// Token sign-in: a host-wide access token is traded once for a signed `relay_session` cookie. This machine's own
// browser (no proxy headers) is always let in, so a lost token never locks the owner out.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { isDirectLocal, type AuthProvider } from './provider';

interface TokenOptions {
  /** The plaintext access token the owner types into the unlock page. */
  readonly token: string;
  /** Signs session cookies; rotating it signs every browser out. */
  readonly cookieSecret: Buffer;
  /** Bumped on rotation; a cookie from an older generation is refused. */
  readonly generation: number;
  /** Epoch milliseconds. */
  readonly now?: () => number;
}

/** What `guardedHandler` needs of token mode: the check, and the two routes that start and end a session. */
export interface TokenGate extends AuthProvider {
  unlock(req: IncomingMessage, res: ServerResponse): Promise<void>;
  logout(req: IncomingMessage, res: ServerResponse): void;
  readonly activeSessionCount: () => number;
}

const SESSION_COOKIE = 'relay_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const MAX_SESSIONS = 256;
const MAX_REVOKED = 1024;
const MAX_RATE_IPS = 1024;
const RATE_LIMIT = 10;
const RATE_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 4096;

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
export const safeEqual = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

export function tokenProvider(options: TokenOptions): TokenGate {
  const now = options.now ?? Date.now;
  const expected = digest(options.token);
  const sessions = new Map<string, number>(); // sessionId -> expiry (epoch seconds), oldest first
  const revoked = new Map<string, number>(); // logged-out sessionId -> expiry (epoch seconds)
  let refusedThrough = 0; // cookies expiring at or before this are refused: their revocations may have been dropped
  const attempts = new Map<string, number[]>(); // ip -> attempt times, least recently used first
  const sign = (payload: string): string => createHmac('sha256', options.cookieSecret).update(payload).digest('base64url');

  const prune = (map: Map<string, number>): void => {
    const nowSec = now() / 1000;
    for (const [id, exp] of map) if (exp <= nowSec) map.delete(id);
  };

  const liveSessions = (): number => {
    prune(sessions);
    return sessions.size;
  };

  /** The session a cookie names, if this host signed it and it has not expired. */
  const parse = (cookie: string): { sessionId: string; exp: number } | null => {
    const parts = cookie.split('.');
    if (parts.length !== 6 || parts[0] !== 'v1') return null;
    const [, generation, sessionId, , exp, mac] = parts as [string, string, string, string, string, string];
    const payload = parts.slice(0, 5).join('.');
    if (!safeEqual(Buffer.from(mac), Buffer.from(sign(payload)))) return null;
    if (Number(generation) !== options.generation || !(Number(exp) > now() / 1000)) return null;
    return { sessionId, exp: Number(exp) };
  };

  const verify = (cookie: string): boolean => {
    const session = parse(cookie);
    if (!session || session.exp <= refusedThrough || revoked.has(session.sessionId)) return false;
    if (!sessions.has(session.sessionId)) remember(session.sessionId, session.exp);
    return true;
  };

  /** Keeps a logged-out cookie refused until it expires. Over the cap it fails closed: the soonest-expiring go, with every cookie as old. */
  const revoke = ({ sessionId, exp }: { sessionId: string; exp: number }): void => {
    sessions.delete(sessionId);
    prune(revoked);
    revoked.set(sessionId, exp);
    if (revoked.size <= MAX_REVOKED) return;
    const [oldestId, oldestExp] = [...revoked].reduce((oldest, entry) => (entry[1] < oldest[1] ? entry : oldest));
    revoked.delete(oldestId);
    refusedThrough = Math.max(refusedThrough, oldestExp);
  };

  function remember(sessionId: string, exp: number): void {
    sessions.delete(sessionId);
    sessions.set(sessionId, exp);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  }

  /** Records one attempt; false when the address has used its 10 in the last minute. */
  const allow = (ip: string): boolean => {
    const cutoff = now() - RATE_WINDOW_MS;
    const recent = (attempts.get(ip) ?? []).filter((at) => at > cutoff);
    attempts.delete(ip);
    if (recent.length >= RATE_LIMIT) {
      attempts.set(ip, recent);
      return false;
    }
    attempts.set(ip, [...recent, now()]);
    if (attempts.size > MAX_RATE_IPS) attempts.delete(attempts.keys().next().value as string);
    return true;
  };

  const cookieOf = (headers: IncomingHttpHeaders): string | undefined => /(?:^|;\s*)relay_session=([^;]+)/.exec(headers.cookie ?? '')?.[1];
  const secure = (req: IncomingMessage): string => {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
    return proto === 'https' || 'encrypted' in req.socket ? '; Secure' : '';
  };
  const attrs = (req: IncomingMessage, maxAge: number): string => `; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure(req)}`;

  return {
    async authenticate(request) {
      if (isDirectLocal(request)) return { subject: 'local' };
      const cookie = cookieOf(request.headers);
      return cookie !== undefined && verify(cookie) ? { subject: 'token' } : null;
    },
    activeSessionCount: liveSessions,
    async unlock(req, res) {
      if (!isJson(req)) return reply(res, 415, { error: 'The body must be sent as application/json' });
      const ip = req.socket.remoteAddress ?? 'unknown';
      if (!allow(ip)) return reply(res, 429, { error: 'Too many attempts. Try again in a minute.' }, { 'retry-after': String(RATE_WINDOW_MS / 1000) });
      const submitted = await readToken(req);
      if (res.writableEnded || res.destroyed) return;
      if (submitted === undefined || !safeEqual(digest(submitted), expected)) return reply(res, 401, { error: "That token isn't valid. It may have been rotated." });
      const sessionId = randomBytes(16).toString('base64url');
      const iat = Math.floor(now() / 1000);
      const exp = iat + SESSION_TTL_SEC;
      const payload = `v1.${options.generation}.${sessionId}.${iat}.${exp}`;
      remember(sessionId, exp);
      reply(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=${payload}.${sign(payload)}${attrs(req, SESSION_TTL_SEC)}` });
    },
    logout(req, res) {
      if (!isJson(req)) return reply(res, 415, { error: 'The body must be sent as application/json' });
      const cookie = cookieOf(req.headers);
      const session = cookie === undefined ? null : parse(cookie); // only a cookie signed here may take up room
      if (session) revoke(session);
      reply(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=${attrs(req, 0)}` });
    },
  };
}

const isJson = (req: IncomingMessage): boolean => req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json';

function reply(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

/** Undefined for a bad, oversized or aborted body: a client that resets mid-upload rejects the stream and must not crash the server. */
async function readToken(req: IncomingMessage): Promise<string | undefined> {
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return undefined;
      chunks.push(chunk);
    }
    const { token } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { token?: unknown };
    return typeof token === 'string' ? token : undefined;
  } catch {
    return undefined;
  }
}
