// The preview reverse proxy: one request in, the same request to the preview's upstream, its answer streamed back; and
// the same for a WebSocket upgrade. Both strip Relay's own sign-in, and both only reach the upstream's own origin.
import { request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { json } from '../http/router';
import { BRIDGE_PATH, BRIDGE_SCRIPT, MAX_BRIDGE_HTML_BYTES, decodeBody, injectBridge, parentOriginOf, relaxCsp } from './dev-bridge';

/** Relay's own sign-in (`cf-access-jwt-assertion`, `cf-access-authenticated-user-email`, …), which a preview app must never be handed. */
const SIGN_IN_HEADER = /^cf-access-/i;
/** Cloudflare's session and Relay's own host-wide `HttpOnly` one: a preview app on Relay's origin (or its host, cookies ignoring ports) would otherwise be sent both, or set them. */
const SIGN_IN_COOKIE = /^(?:CF_Authorization|relay_session)=/i;
/** How long an upgrade waits for its upstream to answer. */
const UPGRADE_MS = 10_000;
/** How long a socket that has finished sending waits for its peer to close before both are destroyed. */
const HALF_CLOSE_MS = 5_000;
const REASONS: Readonly<Record<number, string>> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 502: 'Bad Gateway', 503: 'Service Unavailable' };
const ENCODINGS = new Set(['identity', 'gzip', 'br', 'deflate']);

interface ForwardOptions {
  /** Whether the preview opted into the Dev Bridge: its script is served and added to the pages the preview answers. */
  readonly devBridge: boolean;
  /** The path prefix the browser reaches the preview under: `''` on its own `preview-<id>` host, `/preview/<id>` on Relay's. */
  readonly mount: string;
  /** Relay's own origins, the only pages that may frame the preview or be its Dev Bridge's parent; none when Relay's origin is unknown. */
  readonly relayOrigins: readonly string[];
  /** Answers the request when the upstream cannot be reached, given why. */
  readonly unreachable: (error: string) => void;
}

/**
 * Forwards `req` to `path` on `upstream`; resolves once the answer is sent or the request has failed. A path that
 * would leave the upstream's own origin (`//host/…`, `http://host/…`) is refused, never followed.
 */
export function forward(req: IncomingMessage, res: ServerResponse, upstream: string, path: string, { devBridge, mount, relayOrigins, unreachable }: ForwardOptions): Promise<void> {
  const target = targetOf(upstream, path);
  if (target === null) {
    json(res, 400, { error: 'The path is not inside the preview' });
    return Promise.resolve();
  }
  const get = devBridge && req.method === 'GET';
  if (get && target.pathname === BRIDGE_PATH) {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(BRIDGE_SCRIPT) });
    res.end(BRIDGE_SCRIPT);
    return Promise.resolve();
  }
  const ancestors = ["'self'", ...relayOrigins];
  const page = get && (req.headers.accept ?? '').includes('text/html');
  const headers = forwardedHeaders(req.headers, target);
  if (page) {
    // a loopback dev server answers a page uncompressed, so the common case never needs decoding
    delete headers['accept-encoding'];
    // a 304 would send the browser its cached page, which has no bridge in it
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }
  return new Promise((resolve) => {
    const out = request(target, { method: req.method ?? 'GET', headers }, (answer) => {
      if (page && injectable(answer)) buffered(answer, res, shown(answer.headers, true, target, mount, ancestors), mount + BRIDGE_PATH, parentOriginOf(req.headers.referer, relayOrigins));
      else {
        res.writeHead(answer.statusCode ?? 502, shown(answer.headers, devBridge, target, mount, ancestors));
        answer.pipe(res);
      }
      answer.on('error', () => res.destroy());
    });
    // a client that leaves before the answer is done must not keep the upstream connection open
    res.on('close', () => {
      if (!res.writableFinished) out.destroy();
      resolve();
    });
    req.on('error', () => out.destroy());
    out.on('error', (error) => {
      if (res.headersSent) res.destroy();
      else if (!res.writableEnded) unreachable(`The preview did not answer: ${error.message}`);
    });
    req.pipe(out);
  });
}

/**
 * Forwards a WebSocket upgrade to `path` on `upstream` and joins the two sockets, so the browser's HMR, Fast Refresh
 * or the app's own socket talks to the preview as if direct. Either socket ending or failing ends both.
 */
export function forwardUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, upstream: string, path: string): void {
  const target = targetOf(upstream, path);
  if (target === null) return refuseUpgrade(socket, 400);
  const out = request(target, { method: req.method ?? 'GET', headers: forwardedHeaders(req.headers, target) });
  const end = (): void => {
    socket.destroy();
    out.destroy();
  };
  socket.on('error', end);
  socket.on('close', end);
  out.setTimeout(UPGRADE_MS, () => out.destroy(new Error('timed out')));
  out.on('error', () => (socket.writable && !socket.destroyed ? refuseUpgrade(socket, 502) : end()));
  out.on('upgrade', (answer, upSocket, upHead) => {
    let lingering: NodeJS.Timeout | undefined;
    const close = (): void => {
      clearTimeout(lingering);
      upSocket.destroy();
      socket.destroy();
    };
    // a side that has finished is passed on by the pipe; a peer that then never closes is cut off
    const linger = (): void => void (lingering ??= setTimeout(close, HALF_CLOSE_MS));
    upSocket.setTimeout(0);
    upSocket.on('error', close);
    upSocket.on('close', close);
    upSocket.on('end', linger);
    socket.on('close', close);
    socket.on('end', linger);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${rawHeaders(answer.rawHeaders)}\r\n`);
    if (upHead.length > 0) socket.write(upHead);
    if (head.length > 0) upSocket.write(head);
    socket.pipe(upSocket);
    upSocket.pipe(socket);
  });
  // an upstream that does not upgrade answers as an ordinary response: relayed as it is, the body delimited by the close
  out.on('response', (answer) => {
    socket.write(`HTTP/1.1 ${answer.statusCode ?? 502} ${answer.statusMessage ?? ''}\r\ncontent-type: ${answer.headers['content-type'] ?? 'text/plain'}\r\nconnection: close\r\n\r\n`);
    answer.on('error', end);
    answer.pipe(socket);
  });
  out.end();
}

/** Answers an upgrade that goes no further with a bare status and closes it. */
export function refuseUpgrade(socket: Duplex, status: number): void {
  socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\nConnection: close\r\n\r\n`);
}

/** `path` on `upstream`, or null when it is not an origin-relative path that stays on the upstream's own `http:` origin. */
function targetOf(upstream: string, path: string): URL | null {
  if (!path.startsWith('/') || path.startsWith('//')) return null;
  try {
    const base = new URL(upstream);
    const target = new URL(path, base);
    return target.protocol === 'http:' && target.origin === base.origin ? target : null;
  } catch {
    return null;
  }
}

/**
 * `value` as a URL when it is on the request's own host (case and a default port aside), else null: the page that sent
 * it is then the one being proxied, as opposed to another site's, whose header must reach the upstream's CSRF guard as it is.
 */
function ownUrl(value: string | undefined, host: string | undefined): URL | null {
  if (value === undefined || host === undefined || /[\s/?#@\\]/.test(host)) return null;
  try {
    const url = new URL(value);
    return new URL(`${url.protocol}//${host}`).host === url.host ? url : null;
  } catch {
    return null;
  }
}

/** The protocol the browser used: the first `X-Forwarded-Proto` when it is http(s) (behind an edge proxy), else the socket's. */
function protocolOf(req: IncomingMessage): 'http' | 'https' {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
  if (forwarded === 'http' || forwarded === 'https') return forwarded;
  return (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http';
}

/**
 * Relay's own page origin(s) as seen by this request: those of `relayHosts` (the hostnames Relay itself is served at,
 * beside the preview hosts under its domain) when the preview is on its own host, else the request's own host (path
 * mode); the request's protocol and port are kept. None when the host is missing or unusable.
 */
export function relayOriginsOf(req: IncomingMessage, relayHosts: Iterable<string> | null): string[] {
  const host = req.headers.host;
  if (host === undefined || host === '' || /[\s/?#@\\]/.test(host)) return [];
  let own: URL;
  try {
    own = new URL(`${protocolOf(req)}://${host}`);
  } catch {
    return [];
  }
  if (relayHosts === null) return [own.origin];
  const origins = new Set<string>();
  for (const hostname of relayHosts) {
    const relay = new URL(own.origin);
    relay.hostname = hostname;
    if (relay.hostname === hostname) origins.add(relay.origin);
  }
  return [...origins];
}

/** Whether `origin` (an `Origin` header) names `host` (a `Host` header): same host, case and the protocol's default port aside. */
export const isOwnOrigin = (origin: string, host: string | undefined): boolean => ownUrl(origin, host) !== null;

/**
 * The request's headers for the upstream: its own `Host`, the original kept as `X-Forwarded-Host`, Relay's sign-in
 * removed. A same-host `Origin` and `Referer` follow `Host` to the upstream, so an app that checks one against the
 * other (CSRF guards, WebSocket upgrades) sees a page of its own.
 */
function forwardedHeaders(headers: IncomingHttpHeaders, target: URL): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = { ...headers, host: target.host };
  if (headers.host !== undefined) out['x-forwarded-host'] = headers.host;
  if (ownUrl(headers.origin, headers.host) !== null) out.origin = target.origin;
  const referer = ownUrl(headers.referer, headers.host);
  if (referer !== null) out.referer = `${target.origin}${referer.pathname}${referer.search}`;
  for (const name of Object.keys(out)) if (SIGN_IN_HEADER.test(name)) delete out[name];
  const cookies = headers.cookie
    ?.split(';')
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie !== '' && !SIGN_IN_COOKIE.test(cookie));
  if (cookies?.length) out.cookie = cookies.join('; ');
  else delete out.cookie;
  return out;
}

/** A redirect as the browser can follow it: one to the loopback upstream is on the preview's own host, and a root-relative one stays under `mount`. */
function relocated(location: string, target: URL, mount: string): string {
  if (location.startsWith('/')) return mount === '' || location.startsWith('//') || location.startsWith(`${mount}/`) ? location : mount + location;
  try {
    const url = new URL(location);
    return url.origin === target.origin ? `${mount}${url.pathname}${url.search}${url.hash}` : location;
  } catch {
    return location;
  }
}

/** A preview's answer headers as Relay's iframe can show it: no `X-Frame-Options`, and a `Content-Security-Policy` that lets only `ancestors` frame it. */
function shown(headers: IncomingHttpHeaders, devBridge: boolean, target: URL, mount: string, ancestors: readonly string[]): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = { ...headers };
  delete out['x-frame-options'];
  if (headers.location !== undefined) out.location = relocated(headers.location, target, mount);
  if (headers['set-cookie'] !== undefined) {
    // a preview must never overwrite or clear Relay's own sign-in, which cookies share across ports of one host
    const cookies = headers['set-cookie'].filter((cookie) => !SIGN_IN_COOKIE.test(cookie.trim()));
    if (cookies.length > 0) out['set-cookie'] = cookies;
    else delete out['set-cookie'];
  }
  out['content-security-policy'] = relaxCsp([headers['content-security-policy'] ?? []].flat().join(', '), devBridge, ancestors);
  return out;
}

/** Whether the answer is an HTML page the bridge can be added to: UTF-8, in an encoding the proxy decodes, and not a download or a body too large. */
function injectable({ headers, statusCode = 502 }: IncomingMessage): boolean {
  const encoding = (headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  const attachment = /^attachment\b/i.test(headers['content-disposition'] ?? '');
  const hasBody = statusCode >= 200 && statusCode !== 204 && statusCode !== 304;
  return hasBody && isUtf8Html(headers['content-type']) && !attachment && ENCODINGS.has(encoding) && !(Number(headers['content-length'] ?? 0) > MAX_BRIDGE_HTML_BYTES);
}

const isUtf8Html = (type = ''): boolean => /^text\/html\b/i.test(type) && !/charset=(?!["']?utf-?8)/i.test(type);

/**
 * Sends an HTML answer with the bridge added, once it is read whole; at most `MAX_BRIDGE_HTML_BYTES` of it is held, and
 * a page past that (or one that will not decode) is sent as it came.
 */
function buffered(answer: IncomingMessage, res: ServerResponse, headers: OutgoingHttpHeaders, scriptPath: string, parentOrigin: string | null): void {
  const chunks: Buffer[] = [];
  let size = 0;
  const status = answer.statusCode ?? 502;
  const onData = (chunk: Buffer): void => {
    chunks.push(chunk);
    size += chunk.length;
    if (size <= MAX_BRIDGE_HTML_BYTES) return;
    answer.off('data', onData);
    answer.off('end', onEnd);
    answer.pause();
    answer.unshift(Buffer.concat(chunks));
    res.writeHead(status, headers);
    answer.pipe(res);
  };
  const onEnd = (): void => {
    const raw = Buffer.concat(chunks);
    const html = decodeBody(raw, answer.headers['content-encoding']);
    if (html === null) {
      res.writeHead(status, headers);
      res.end(raw);
      return;
    }
    const body = Buffer.from(injectBridge(html.toString('utf8'), scriptPath, parentOrigin));
    delete headers['content-encoding'];
    delete headers['transfer-encoding'];
    delete headers['etag'];
    delete headers['last-modified'];
    res.writeHead(status, { ...headers, 'content-length': body.length });
    res.end(body);
  };
  answer.on('data', onData);
  answer.on('end', onEnd);
}

/** Raw `name: value` header lines, as the upstream wrote them, bar a cookie that would overwrite or clear Relay's own sign-in (as `shown` does for a plain answer). */
function rawHeaders(raw: readonly string[]): string {
  let lines = '';
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (raw[i]?.toLowerCase() === 'set-cookie' && SIGN_IN_COOKIE.test(raw[i + 1]?.trim() ?? '')) continue;
    lines += `${raw[i]}: ${raw[i + 1]}\r\n`;
  }
  return lines;
}
