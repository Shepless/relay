import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface Health {
  ok: boolean;
  foreignKeys: boolean;
}

/** Health of the server's open `global.db` connection. */
export function health(db: DatabaseSync): Health {
  const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
  const foreignKeys = row?.foreign_keys === 1;
  return { ok: foreignKeys, foreignKeys };
}

export function handleRequest(db: DatabaseSync, req: IncomingMessage, res: ServerResponse): void {
  if (req.method === 'GET' && req.url === '/healthz') {
    const report = health(db);
    res.writeHead(report.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(report));
    return;
  }
  res.writeHead(404).end();
}
