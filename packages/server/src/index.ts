import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { isLoopback, type AuthProvider } from './auth/provider';
import { json } from './http/router';

export { bearerProvider, localProvider, type AuthProvider } from './auth/provider';
export { cloudflareAccessProvider } from './auth/cloudflare';
export { LeaseArbiter } from './control/leases';
export { SubscriptionService } from './control/subscriptions';
export type { ProviderTools } from './providers/types';
export { globalHandlers } from './control/rpcs';
export type { ActiveEngines } from './control/engines';
export { EngineSupervisor } from './supervisor/supervisor';
export { PreviewManager } from './previews/manager';
export { WebComposeAdapter } from './previews/web-compose';
export { WebProcessAdapter } from './previews/web-process';
export type { EngineChild } from './supervisor/ipc-bridge';

interface Health {
  ok: boolean;
  foreignKeys: boolean;
}

/** Health of the server's open `global.db` connection. */
function health(db: DatabaseSync): Health {
  const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
  const foreignKeys = row?.foreign_keys === 1;
  return { ok: foreignKeys, foreignKeys };
}

// `GET /healthz` is retired: main.ts serves `guardedHandler` over HTTP_ROUTES, where `/api/health` is the one health
// route. This stays only while health.test.ts and auth.test.ts (outside M5/03's lanes) still call it.
export function handleRequest(db: DatabaseSync, req: IncomingMessage, res: ServerResponse): void {
  if (req.method === 'GET' && req.url === '/healthz') {
    const report = health(db);
    json(res, report.ok ? 200 : 503, report);
    return;
  }
  res.writeHead(404).end();
}

/** Whether the request's sign-in lets it in: the identity, or the status and error to refuse it with. */
async function admit(auth: AuthProvider, req: IncomingMessage): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const identity = await auth.authenticate({ headers: req.headers, remoteAddress: req.socket.remoteAddress });
    return identity ? { ok: true } : { ok: false, status: 401, error: 'Not signed in' };
  } catch (error) {
    return { ok: false, status: 503, error: `Sign-in could not be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type Serve = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/**
 * The server's front door: every request passes `auth` before it reaches `serve` (the HTTP routes), except
 * `GET /api/health` from this machine, so the container's own health probe needs no credential. A provider that
 * cannot decide answers 503. Health carries this process's `bootId` and is never cached, so a client polling it sees
 * a restart (or rollback) as a changed id rather than a stale answer.
 */
export function guardedHandler(options: { db: DatabaseSync; auth: AuthProvider; version: string; bootId?: string; serve?: Serve }) {
  const { db, auth, version } = options;
  const bootId = options.bootId ?? randomUUID();
  // TODO(tests): `serve` becomes required, and `handleRequest` goes, once auth.test.ts and health.test.ts stop calling `/healthz`
  const serve = options.serve ?? ((req: IncomingMessage, res: ServerResponse) => handleRequest(db, req, res));
  const answerHealth = (res: ServerResponse): void => {
    const { ok } = health(db);
    res.setHeader('cache-control', 'no-store');
    json(res, ok ? 200 : 503, { ok, version, bootId });
  };
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Pathname only: a cache-busting `?t=` must still reach health, not the (authenticated) routes
    const isHealth = req.method === 'GET' && (req.url ?? '').split('?', 1)[0] === '/api/health';
    if (isHealth && isLoopback(req.socket.remoteAddress)) return answerHealth(res);
    const admitted = await admit(auth, req);
    if (!admitted.ok) return json(res, admitted.status, { error: admitted.error });
    if (isHealth) return answerHealth(res);
    await serve(req, res);
  };
}

const REASONS: Readonly<Record<number, string>> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' };

/**
 * Whether a browser's upgrade comes from a page this server served. Browsers let any page open a WebSocket to any
 * host, sending its own `Origin`, so one whose host is not the request's own `Host` is another site's page reaching in.
 * A request with no `Origin` is not from a browser page.
 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** The `/ws` upgrade, behind the same sign-in as every request and from this server's own pages; any other upgrade path is refused. */
export function guardedUpgrade(auth: AuthProvider, accept: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) {
  return async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // Node has removed its own listeners by now: a reset while this is refused or signed in must not end the server
    socket.on('error', () => socket.destroy());
    const refuse = (status: number): void => void socket.end(`HTTP/1.1 ${status} ${REASONS[status]}\r\nConnection: close\r\n\r\n`);
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'http://relay').pathname;
    } catch {
      return refuse(400);
    }
    if (path !== '/ws') return refuse(404);
    if (!sameOrigin(req)) return refuse(403);
    const admitted = await admit(auth, req);
    if (socket.destroyed) return;
    if (!admitted.ok) return refuse(admitted.status);
    accept(req, socket, head);
  };
}
