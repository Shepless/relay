import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { mcpIpProblem } from '@relay-v3/contract';

const DEFAULT_MAX_BYTES = 1_000_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const REDACTED = '••••';
const MAX_MESSAGE_CHARS = 300;

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response larger than ${maxBytes} bytes`);
  }
}

interface BoundedLimits {
  timeoutMs?: number;
  maxBytes?: number;
  /** An outer deadline shared by several requests; the per-request timeout still applies. */
  signal?: AbortSignal;
}

export interface BoundedResponse {
  status: number;
  headers: Headers;
  /** Everything received so far, reading on until `until(text)` holds or the body ends. Byte-capped across calls. */
  read(until?: (text: string) => boolean): Promise<string>;
  close(): void;
}

/** One request with a deadline, no redirects and a hard cap on body bytes; the body is read lazily so event streams work. */
export async function boundedFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  limits: BoundedLimits = {},
): Promise<BoundedResponse> {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeout = AbortSignal.timeout(limits.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = limits.signal ? AbortSignal.any([timeout, limits.signal]) : timeout;
  const response = await fetchImpl(url, { ...init, redirect: 'error', signal });
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new BodyTooLargeError(maxBytes);
  }
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let done = reader === undefined;
  return {
    status: response.status,
    headers: response.headers,
    async read(until) {
      while (reader && !done && !until?.(text)) {
        const chunk = await reader.read();
        if (chunk.done) {
          done = true;
          text += decoder.decode();
          break;
        }
        bytes += chunk.value.byteLength;
        if (bytes > maxBytes) {
          void reader.cancel().catch(() => undefined);
          throw new BodyTooLargeError(maxBytes);
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text;
    },
    close() {
      done = true;
      void reader?.cancel().catch(() => undefined);
    },
  };
}

/** Masks every given secret value and any `Bearer …` run, then cuts to a short message safe to store or show. */
export function redactSecrets(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of [...values].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(value).join(REDACTED);
  }
  out = out.replace(/Bearer\s+\S+/gi, REDACTED);
  return out.length > MAX_MESSAGE_CHARS ? out.slice(0, MAX_MESSAGE_CHARS) : out;
}

export type Resolve = (hostname: string) => Promise<readonly LookupAddress[]>;

interface GuardOptions {
  /** True only when the MCP server the requests are for is itself on loopback. */
  allowLoopback: boolean;
  /**
   * Replaces the MCP address policy (which admits LAN servers) for callers that must never reach this host's network;
   * returns why an address is refused, or null.
   */
  ipProblem?: (ip: string) => string | null;
  /** Replaces the system resolver; tests inject one so no DNS is touched. */
  resolve?: Resolve;
}

const problemOf = ({ allowLoopback, ipProblem }: GuardOptions) => ipProblem ?? ((ip: string) => mcpIpProblem(ip, { allowLoopback }));

const systemResolve: Resolve = (hostname) =>
  new Promise((resolve, reject) => dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses))));

/** A 3xx answer, never followed; a `TypeError` as `fetch` rejects a redirect it was told to refuse. */
export class RedirectError extends TypeError {
  constructor(
    readonly status: number,
    readonly location: string | null,
  ) {
    super('Unexpected redirect');
  }
}

class BlockedAddressError extends Error {
  constructor(problem: string) {
    super(`Connection refused: ${problem}`);
  }
}

/**
 * A `net` lookup that resolves, checks every returned address against the shared policy and hands only those back, so the
 * address that is connected to is the one that was checked: a DNS-rebinding answer cannot change between check and connect.
 */
function guardedLookup(options: GuardOptions): LookupFunction {
  const { resolve = systemResolve } = options;
  const ipProblem = problemOf(options);
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const problem = addresses.length === 0 ? 'the host did not resolve' : addresses.map((a) => ipProblem(a.address)).find((p) => p !== null);
        if (problem) return callback(new BlockedAddressError(problem), []);
        const [first] = addresses;
        return options.all || !first ? callback(null, [...addresses]) : callback(null, first.address, first.family);
      },
      (error: unknown) => callback(error instanceof Error ? error : new Error('lookup failed'), []),
    );
  };
}

function plainHeaders(init: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init).forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

function responseOf(incoming: IncomingMessage): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) headers.append(name, v);
  }
  const status = incoming.statusCode ?? 502;
  const bodyless = status === 204 || status === 205 || status === 304;
  // `Readable.toWeb` hands back the node:stream/web type; Response wants the DOM one — the same object at runtime.
  const body = bodyless ? null : (Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>);
  return new Response(body, { status, statusText: incoming.statusMessage ?? '', headers });
}

/**
 * A `fetch` for untrusted hosts: every connection is made to an address checked by `ipProblem` (default `mcpIpProblem`) at connect
 * time (literal IPs here, hostnames in the lookup). It never follows a redirect: a 3xx rejects, as `boundedFetch` asks for.
 */
export function guardedFetch(options: GuardOptions): typeof fetch {
  const lookup = guardedLookup(options);
  const ipProblem = problemOf(options);
  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const literal = url.hostname.replace(/^\[|\]$/g, '');
      const problem = isIP(literal) === 0 ? null : ipProblem(literal);
      if (problem !== null) return reject(new BlockedAddressError(problem));
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const request = send(url, { method: init.method ?? 'GET', headers: plainHeaders(init.headers), lookup, agent: false, ...(init.signal ? { signal: init.signal } : {}) }, (incoming) => {
        if ((incoming.statusCode ?? 0) >= 300 && (incoming.statusCode ?? 0) < 400) {
          incoming.destroy();
          const { location } = incoming.headers;
          return reject(new RedirectError(incoming.statusCode ?? 302, typeof location === 'string' ? location : null));
        }
        resolve(responseOf(incoming));
      });
      request.on('error', reject);
      request.end(typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : undefined);
    });
}
