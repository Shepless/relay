import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { localProvider, type AuthProvider } from '../auth/provider';
import { guardedUpgrade } from '../index';
import { json, router } from '../http/router';
import { IDLE_MS, previewHost } from './fixture';

let host: Awaited<ReturnType<typeof previewHost>>;
const opened: Server[] = [];
/** What the stand-in app saw of each upgrade, and the sockets it holds. */
const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
const held: Duplex[] = [];
let app: string;

const listen = async (server: Server): Promise<string> => {
  opened.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

/** The preview app: an upgrade to `/socket` becomes a raw echo that greets what it is sent; one to `/drop` is closed at once, as a crashed app would. */
beforeEach(async () => {
  seen.length = 0;
  held.length = 0;
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, headers: req.headers });
    held.push(socket);
    if (req.url?.startsWith('/drop')) return socket.destroy();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n');
    socket.on('data', (chunk: Buffer) => socket.write(`hello ${chunk.toString('utf8')}`));
    socket.on('end', () => socket.end());
    socket.on('error', () => socket.destroy());
  });
  app = await listen(server);
  host = await previewHost();
  host.sidecar.upstreams.set('p-a', app);
  host.sidecar.upstreams.set('p-b', app);
});
afterEach(async () => {
  for (const socket of held) socket.destroy();
  await Promise.all(opened.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  await host.close();
});

/** The Relay server as `main.ts` builds it: previews in front, `/ws` and refusals behind `guardedUpgrade`. */
async function relay(auth: AuthProvider = localProvider()): Promise<number> {
  const routes = router({ '/preview/:id/*': host.manager.pathRoute }, (_req, res) => json(res, 404, { error: 'Not found' }));
  const server = createServer(host.manager.serve(routes));
  const upgrade = guardedUpgrade(auth, (_req, socket) => socket.destroy(), host.manager.upgrades);
  server.on('upgrade', (req, socket, head) => void upgrade(req, socket, head));
  return Number(new URL(await listen(server)).port);
}

type Upgraded = { status: number; socket: Duplex | null };
/** An upgrade request to `path` as `headers.host`: its status, and the open socket when the answer was 101. */
function upgrade(port: number, path: string, headers: Record<string, string>): Promise<Upgraded> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers } });
    req.on('upgrade', (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, socket: null });
    });
    req.on('error', reject);
    req.end();
  });
}

const received = (socket: Duplex, length: number): Promise<string> =>
  new Promise((resolve) => {
    let text = '';
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      if (text.length >= length) resolve(text);
    });
  });

const closed = (socket: Duplex): Promise<void> => new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', () => resolve())));

test('a signed-in upgrade to a preview host or path is proxied both ways, without Relay’s sign-in, and counts as a visit', async () => {
  const port = await relay();
  await host.manager.control('p-a', { action: 'start' });
  await host.manager.control('p-b', { action: 'start' });
  host.clock.now += IDLE_MS - 1;
  const signIn = { 'cf-access-jwt-assertion': 'jwt', 'cf-access-authenticated-user-email': 'me@example.test', cookie: 'CF_Authorization=secret; theme=dark' };

  const byHost = await upgrade(port, '/hmr?token=1', { host: 'PREVIEW-P-A.example.test:443', ...signIn });
  expect(byHost.status).toBe(101);
  const socket = byHost.socket as Duplex;
  const echo = received(socket, 'hello ping'.length);
  socket.write('ping');
  expect(await echo).toBe('hello ping');

  expect(seen[0]).toMatchObject({ url: '/hmr?token=1', headers: { cookie: 'theme=dark', 'x-forwarded-host': 'PREVIEW-P-A.example.test:443', upgrade: 'websocket' } });
  expect(Object.keys(seen[0]?.headers ?? {}).filter((name) => name.startsWith('cf-access-'))).toEqual([]);

  const byPath = await upgrade(port, '/preview/p-b/socket?x=1', { host: 'relay.example.test', ...signIn });
  expect(byPath.status).toBe(101);
  expect(seen[1]).toMatchObject({ url: '/socket?x=1' });
  byPath.socket?.destroy();

  // the upgrade was the visit that kept p-a running
  host.clock.now += IDLE_MS - 1;
  expect(await host.manager.stopIdle()).toEqual([]);
  socket.destroy();
});

test('an upgrade needs the sign-in and this server’s own page, and only previews take paths other than /ws', async () => {
  const deny: AuthProvider = { authenticate: async () => null };
  const denied = await relay(deny);
  await host.manager.control('p-a', { action: 'start' });
  expect((await upgrade(denied, '/hmr', { host: 'preview-p-a.example.test' })).status).toBe(401);
  expect((await upgrade(denied, '/preview/p-a/hmr', { host: 'relay.example.test' })).status).toBe(401);

  const port = await relay();
  expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test', origin: 'https://evil.example' })).status).toBe(403);
  expect((await upgrade(port, '/hmr', { host: 'preview-p-a.example.test', origin: 'https://preview-p-a.example.test' })).status).toBe(101);
  expect((await upgrade(port, '/hmr', { host: 'relay.example.test' })).status).toBe(404);
  expect((await upgrade(port, '/preview//hmr', { host: 'relay.example.test' })).status).toBe(404);
  // a `/` in the query is not the end of the project's name
  expect((await upgrade(port, '/preview/p-a?x=a/b', { host: 'relay.example.test' })).status).toBe(404);
  // a preview that is not running is refused, never sent to another project's app
  expect((await upgrade(port, '/hmr', { host: 'preview-p-b.example.test' })).status).toBe(503);
  // a path that names another host is refused
  expect((await upgrade(port, '/preview/p-a//evil.example/hmr', { host: 'relay.example.test' })).status).toBe(400);
  expect(seen).toHaveLength(1);
  // a project's name slug is its host too, upgrades included
  expect((await upgrade(port, '/hmr', { host: 'preview-a.example.test', origin: 'https://preview-a.example.test' })).status).toBe(101);
});

test('an upstream that drops, or a client that leaves, ends both sockets', async () => {
  const port = await relay();
  await host.manager.control('p-a', { action: 'start' });

  expect((await upgrade(port, '/drop', { host: 'preview-p-a.example.test' })).status).toBe(502);

  const { socket } = await upgrade(port, '/socket', { host: 'preview-p-a.example.test' });
  (socket as Duplex).write('x');
  await received(socket as Duplex, 'hello x'.length);
  held[held.length - 1]?.destroy();
  await closed(socket as Duplex);

  const again = (await upgrade(port, '/socket', { host: 'preview-p-a.example.test' })).socket as Duplex;
  const upstream = held[held.length - 1] as Duplex;
  again.destroy();
  await closed(upstream);
  expect(upstream.destroyed).toBe(true);
});
