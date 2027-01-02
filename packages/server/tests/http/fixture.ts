// Test-only: never imported by a program. Serves route handlers on a loopback port, and makes scratch folders.
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { json, router, type RouteHandlers } from '../../src/http/router';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A fresh folder, removed after the test. */
export function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-http-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The handlers behind the router on 127.0.0.1; answers the base URL. The server closes after the test. */
export async function serve(handlers: RouteHandlers): Promise<string> {
  const server = createServer(router(handlers, (_req, res) => json(res, 404, { error: 'Not found' })));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
