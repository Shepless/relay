// Proves that `https://preview-relay-check.<domain>/__relay_preview_ping` reaches THIS Relay server. The probe sends a
// single-use challenge and only this server, while the test runs, answers it with a second secret: a foreign server,
// a captive page or a proxy that answers 200 on its own cannot know the proof.
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { internalProblem, isInternalAddress, normalizeHost } from '../auth/cloudflare';
import { safeEqual } from '../auth/token';
import { BodyTooLargeError, boundedFetch, guardedFetch, RedirectError, type Resolve } from '../mcp/bounded-fetch';
import { messageOf } from '../providers/json';

const PROBE_SUBDOMAIN = 'preview-relay-check';
const PROBE_PATH = '/__relay_preview_ping';
const PROBE_HEADER = 'x-relay-preview-probe';
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_MAX_BYTES = 4_096;
const MAX_INFLIGHT_PROBES = 4;
const CHALLENGE_TTL_MS = 10_000;
const MAX_HOSTNAME_CHARS = 253;
const CLOUDFLARE_ACCESS_SUFFIX = '.cloudflareaccess.com';

export interface PreviewRouteTestResult {
  readonly ok: boolean;
  readonly url: string;
  readonly status?: number;
  readonly error?: string;
}

interface Challenge {
  readonly token: Buffer;
  readonly expectedHost: string;
  readonly proof: string;
  expiresAt: number;
}

interface RouteProberDeps {
  /** Replaces the system resolver for the pre-check and the connect-time check; tests inject one so no DNS is touched. */
  readonly resolve?: Resolve;
  /** Replaces the guarded fetch; tests route it to a loopback server. */
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
}

const systemResolve: Resolve = (host) => lookup(host, { all: true, verbatim: true });
const secret = (): string => randomBytes(24).toString('base64url');
const isMissingName = (error: unknown): boolean => ['ENOTFOUND', 'EAI_NONAME'].includes((error as NodeJS.ErrnoException).code ?? '');

function isCloudflareAccess(location: string | null): boolean {
  try {
    return location !== null && new URL(location).hostname.endsWith(CLOUDFLARE_ACCESS_SUFFIX);
  } catch {
    return false;
  }
}

/** The proof a probe answer carries, or null when the answer is not JSON of the expected shape (a foreign server's page). */
async function proofOf(response: Awaited<ReturnType<typeof boundedFetch>>): Promise<string | null> {
  try {
    const body = JSON.parse(await response.read()) as { ok?: unknown; proof?: unknown } | null;
    return body?.ok === true && typeof body.proof === 'string' ? body.proof : null;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof BodyTooLargeError) return null;
    throw error;
  }
}

function failureOf(error: unknown, url: string): PreviewRouteTestResult {
  if (!(error instanceof RedirectError)) return { ok: false, url, error: messageOf(error) };
  const { status } = error;
  const reason = isCloudflareAccess(error.location)
    ? `Cloudflare Access intercepted the probe (HTTP ${status}). Wildcard DNS and HTTPS are active, but Access requires sign-in before requests reach Relay.`
    : `Wildcard route redirected (HTTP ${status}); previews must route directly to Relay without redirects.`;
  return { ok: false, url, status, error: reason };
}

export class PreviewRouteProber {
  private readonly active = new Set<Challenge>();
  private readonly resolve: Resolve;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(deps: RouteProberDeps = {}) {
    this.resolve = deps.resolve ?? systemResolve;
    this.fetchImpl = deps.fetchImpl ?? guardedFetch({ allowLoopback: false, ipProblem: internalProblem, resolve: this.resolve });
    this.now = deps.now ?? Date.now;
  }

  /** Asks the wildcard route of `domain` for this server's proof; never throws, and a failure says what to fix. */
  async test(domain: string): Promise<PreviewRouteTestResult> {
    const host = normalizeHost(domain);
    if (host === null) return { ok: false, url: domain.trim(), error: 'Enter a public domain such as example.com' };
    const probeHost = `${PROBE_SUBDOMAIN}.${host}`;
    const url = `https://${probeHost}${PROBE_PATH}`;
    if (probeHost.length > MAX_HOSTNAME_CHARS) return { ok: false, url, error: 'The preview domain is too long for a wildcard subdomain' };
    this.prune();
    if (this.active.size >= MAX_INFLIGHT_PROBES) return { ok: false, url, error: 'Too many route checks are already running; try again shortly.' };
    // taken before the first await so concurrent tests cannot all pass the bound above
    const challenge = secret();
    const entry: Challenge = { token: Buffer.from(challenge), expectedHost: probeHost, proof: secret(), expiresAt: this.now() + CHALLENGE_TTL_MS };
    this.active.add(entry);
    try {
      const problem = await this.dnsProblem(probeHost, host);
      if (problem !== null) return { ok: false, url, error: problem };
      entry.expiresAt = this.now() + CHALLENGE_TTL_MS;
      return await this.ask(url, challenge, entry, host);
    } catch (error) {
      return failureOf(error, url);
    } finally {
      this.active.delete(entry);
    }
  }

  private async dnsProblem(probeHost: string, host: string): Promise<string | null> {
    const addresses = await this.resolve(probeHost).catch((error: unknown) => {
      if (isMissingName(error)) return null;
      throw error;
    });
    if (addresses === null) return `No DNS record for ${probeHost}. Add a wildcard DNS record (*.${host}).`;
    return addresses.length === 0 || addresses.some((entry) => isInternalAddress(entry.address)) ? `${probeHost} resolves to a private or local address` : null;
  }

  private async ask(url: string, challenge: string, entry: Challenge, host: string): Promise<PreviewRouteTestResult> {
    const response = await boundedFetch(this.fetchImpl, url, { method: 'GET', headers: { [PROBE_HEADER]: challenge, accept: 'application/json' } }, { timeoutMs: PROBE_TIMEOUT_MS, maxBytes: PROBE_MAX_BYTES });
    if (response.status !== 200) {
      response.close();
      return { ok: false, url, status: response.status, error: `Wildcard route answered HTTP ${response.status}. Check that *.${host} routes to Relay.` };
    }
    const proof = await proofOf(response);
    response.close();
    if (proof !== null && safeEqual(Buffer.from(proof), Buffer.from(entry.proof))) return { ok: true, url, status: 200 };
    return { ok: false, url, status: 200, error: `Another service answered at ${entry.expectedHost} instead of this Relay server.` };
  }

  /**
   * Answers a probe that arrives while a test is running, ahead of sign-in (the probe comes from the internet): true when
   * it answered. Anything else — no test running, a wrong or used challenge, another `Host` — returns false and is
   * handled as any unauthenticated request, so the route reveals nothing.
   */
  answer(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.active.size === 0 || req.method !== 'GET' || (req.url ?? '').split('?', 1)[0] !== PROBE_PATH) return false;
    const token = req.headers[PROBE_HEADER];
    if (typeof token !== 'string' || token === '') return false;
    this.prune();
    const given = Buffer.from(token);
    const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    // every entry is compared (no early exit on the first mismatch)
    const matched = [...this.active].filter((entry) => safeEqual(given, entry.token) && entry.expectedHost === host);
    const [entry] = matched;
    if (entry === undefined) return false;
    this.active.delete(entry);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, proof: entry.proof }));
    return true;
  }

  private prune(): void {
    const now = this.now();
    for (const entry of this.active) if (entry.expiresAt <= now) this.active.delete(entry);
  }
}
