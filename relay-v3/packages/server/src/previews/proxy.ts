// The preview reverse proxy: one request in, the same request to the preview's upstream, its answer streamed back.
import { request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { json } from '../http/router';

/** Relay's own sign-in, which a preview app must never be handed. */
const SIGN_IN_HEADER = 'cf-access-jwt-assertion';
const SIGN_IN_COOKIE = /^CF_Authorization=/;

/**
 * Forwards `req` to `path` on `upstream`; resolves once the answer is sent or the request has failed. A path that
 * would leave the upstream's own origin (`//host/…`, `http://host/…`) is refused, never followed.
 */
export function forward(req: IncomingMessage, res: ServerResponse, upstream: string, path: string): Promise<void> {
  const target = targetOf(upstream, path);
  if (target === null) {
    json(res, 400, { error: 'The path is not inside the preview' });
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const out = request(target, { method: req.method ?? 'GET', headers: forwardedHeaders(req.headers, target.host) }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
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
      else if (!res.writableEnded) json(res, 502, { error: `The preview did not answer: ${error.message}` });
    });
    req.pipe(out);
  });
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

/** The request's headers for the upstream: its own `Host`, the original kept as `X-Forwarded-Host`, Relay's sign-in removed. */
function forwardedHeaders(headers: IncomingHttpHeaders, host: string): IncomingHttpHeaders {
  const out: IncomingHttpHeaders = { ...headers, host };
  if (headers.host !== undefined) out['x-forwarded-host'] = headers.host;
  delete out[SIGN_IN_HEADER];
  const cookies = headers.cookie
    ?.split(';')
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie !== '' && !SIGN_IN_COOKIE.test(cookie));
  if (cookies?.length) out.cookie = cookies.join('; ');
  else delete out.cookie;
  return out;
}
