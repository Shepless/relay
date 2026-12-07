import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isLoopback, type AuthProvider } from './auth/provider';

export { bearerProvider, localProvider, type AuthProvider } from './auth/provider';
export { cloudflareAccessProvider } from './auth/cloudflare';
export { LeaseArbiter } from './control/leases';
export { QuotaPoller, type QuotaSource } from './control/quota';
export { globalHandlers } from './control/rpcs';
export type { ActiveEngines } from './control/engines';
export { EngineSupervisor } from './supervisor/supervisor';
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

// `GET /healthz` is retired by M5/03, which wires main.ts to `guardedHandler` and serves routes from HTTP_ROUTES;
// `/api/health` is the one health route. Remove this function, health.test.ts and the /healthz cases then.
export function handleRequest(db: DatabaseSync, req: IncomingMessage, res: ServerResponse): void {
  if (req.method === 'GET' && req.url === '/healthz') {
    const report = health(db);
    res.writeHead(report.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(report));
    return;
  }
  res.writeHead(404).end();
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/**
 * The server's front door: every request passes `auth` before it reaches a route, except `GET /api/health` from this
 * machine, so the container's own health probe needs no credential. A provider that cannot decide answers 503.
 */
export function guardedHandler(options: { db: DatabaseSync; auth: AuthProvider; version: string }) {
  const { db, auth, version } = options;
  const answerHealth = (res: ServerResponse): void => {
    const { ok } = health(db);
    json(res, ok ? 200 : 503, { ok, version });
  };
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const isHealth = req.method === 'GET' && req.url === '/api/health';
    const remoteAddress = req.socket.remoteAddress;
    if (isHealth && isLoopback(remoteAddress)) return answerHealth(res);
    let identity;
    try {
      identity = await auth.authenticate({ headers: req.headers, remoteAddress });
    } catch (error) {
      return json(res, 503, { error: `Sign-in could not be checked: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (!identity) return json(res, 401, { error: 'Not signed in' });
    if (isHealth) return answerHealth(res);
    handleRequest(db, req, res);
  };
}
